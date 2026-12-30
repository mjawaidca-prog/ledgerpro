/**
 * Deterministic 13-Week Cash-Flow & CRA Remittance Scenario Simulator
 * (Phase 5E / SR&ED RND-2026-012).
 *
 * Pure, zero-network integer-cent stress-testing engine built on top of
 * LedgerPro's 13-week `CashflowOutlook` facts. Answers real-world liquidity
 * questions ("Can we cover CRA GST/HST + payroll if customers pay 14 days
 * late, or if we make a $15,000 equipment purchase?") with exact ledger math
 * and zero LLM estimation.
 */

import {
  addDays,
  diffDays,
  type CashflowItem,
  type CashflowOutlook,
  type CashflowWeek,
} from './engine';

export interface CashflowScenarioInput {
  name: string;
  /** Shift open AR invoice inflows forward by N calendar days (0..90). */
  arSlipDays?: number;
  /** Percentage of open AR invoices expected to collect (0..100). */
  arCollectionPct?: number;
  /** Shift open AP bill outflows forward by N calendar days (0..60). */
  apDeferDays?: number;
  /** Minimum operating cash safety floor in cents (default 0). */
  safetyFloorCents?: number;
  /** Optional one-time planned purchase / tax reserve outflow in cents. */
  extraOutflowCents?: number;
  /** Optional YYYY-MM-DD date for the one-time outflow (defaults to week 2 start). */
  extraOutflowDate?: string | null;
  /** Label for the one-time planned outflow. */
  extraOutflowLabel?: string | null;
}

export interface CraObligationEvent {
  date: string;
  weekIndex: number;
  kind: 'gst' | 'remittance';
  label: string;
  amountCents: number;
  balanceAfterCents: number;
  covered: boolean;
}

export type CraCoverageVerdict = 'covered' | 'tight' | 'shortfall';

export interface CashflowScenarioResult {
  name: string;
  assumptions: {
    arSlipDays: number;
    arCollectionPct: number;
    apDeferDays: number;
    safetyFloorCents: number;
    extraOutflowCents: number;
    extraOutflowDate: string | null;
    extraOutflowLabel: string | null;
  };
  openingCents: number;
  endingCents: number;
  totalInflowCents: number;
  totalOutflowCents: number;
  deferredBeyondWindowCents: number;
  weeks: CashflowWeek[];
  lowestBalance: { weekIndex: number; date: string; closingCents: number };
  firstNegative: { weekIndex: number; date: string; closingCents: number } | null;
  firstBelowSafetyFloor: { weekIndex: number; date: string; closingCents: number } | null;
  cashNeededForFloorCents: number;
  craReserve: {
    gstTotalCents: number;
    payrollRemittanceTotalCents: number;
    totalCraObligationsCents: number;
    payrollTotalCents: number;
    freeCashAfterCraCents: number;
    events: CraObligationEvent[];
    allCraEventsCovered: boolean;
  };
  verdict: CraCoverageVerdict;
  verdictSummary: string;
}

export interface CashflowStressMatrix {
  safetyFloorCents: number;
  base: CashflowScenarioResult;
  conservative: CashflowScenarioResult;
  severe: CashflowScenarioResult;
}

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function fmtDollars(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  return `${sign}$${(Math.abs(cents) / 100).toLocaleString('en-CA', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * Simulate one deterministic 13-week scenario over an existing `CashflowOutlook`.
 * Preserves exact integer-cent arithmetic across every weekly bucket and
 * explicitly audits CRA GST/HST + payroll source-deduction coverage.
 */
export function simulateCashflowScenario(
  outlook: CashflowOutlook,
  rawScenario: CashflowScenarioInput,
): CashflowScenarioResult {
  const arSlipDays = Math.round(clamp(rawScenario.arSlipDays ?? 0, 0, 90));
  const arCollectionPct = Math.round(clamp(rawScenario.arCollectionPct ?? 100, 0, 100));
  const apDeferDays = Math.round(clamp(rawScenario.apDeferDays ?? 0, 0, 60));
  const safetyFloorCents = Math.round(Math.max(0, rawScenario.safetyFloorCents ?? 0));
  const extraOutflowCents = Math.round(Math.max(0, rawScenario.extraOutflowCents ?? 0));
  const defaultExtraDate = outlook.weeks[1]?.start ?? outlook.windowStart;
  const extraOutflowDate =
    extraOutflowCents > 0
      ? (rawScenario.extraOutflowDate && /^\d{4}-\d{2}-\d{2}$/.test(rawScenario.extraOutflowDate)
          ? rawScenario.extraOutflowDate
          : defaultExtraDate)
      : null;
  const extraOutflowLabel =
    extraOutflowCents > 0
      ? (rawScenario.extraOutflowLabel?.trim() || 'Planned purchase / tax reserve')
      : null;

  const weekBuckets: CashflowItem[][] = outlook.weeks.map(() => []);
  let deferredBeyondWindowCents = 0;

  // Flatten baseline items and apply scenario transforms deterministically
  const baseItems: CashflowItem[] = outlook.weeks.flatMap((w) => w.items);

  for (const orig of baseItems) {
    let date = orig.date;
    let amountCents = orig.amountCents;
    let detail = orig.detail;

    if (orig.kind === 'invoice' && orig.direction === 'in') {
      if (arCollectionPct === 0) continue;
      if (arCollectionPct < 100) {
        amountCents = Math.round((amountCents * arCollectionPct) / 100);
        if (amountCents <= 0) continue;
      }
      if (arSlipDays > 0) {
        const anchor = orig.pastDue ? outlook.windowStart : orig.date;
        date = addDays(anchor, arSlipDays);
        detail = detail
          ? `${detail} · +${arSlipDays}d slip`
          : `+${arSlipDays}d AR slip (${arCollectionPct}% collect)`;
      }
    } else if (orig.kind === 'bill' && orig.direction === 'out' && apDeferDays > 0) {
      const anchor = orig.pastDue ? outlook.windowStart : orig.date;
      date = addDays(anchor, apDeferDays);
      detail = detail ? `${detail} · +${apDeferDays}d deferred` : `+${apDeferDays}d AP defer`;
    }

    if (date > outlook.windowEnd) {
      if (orig.direction === 'in') deferredBeyondWindowCents += amountCents;
      continue;
    }

    const offsetDays = diffDays(outlook.windowStart, date);
    const weekIdx = offsetDays < 0 ? 0 : Math.min(outlook.weeks.length - 1, Math.floor(offsetDays / 7));
    weekBuckets[weekIdx].push({
      ...orig,
      date: offsetDays < 0 ? orig.date : date,
      amountCents,
      detail,
      pastDue: offsetDays < 0,
    });
  }

  // Inject optional one-time planned outflow
  if (extraOutflowCents > 0 && extraOutflowDate && extraOutflowDate <= outlook.windowEnd) {
    const offsetDays = diffDays(outlook.windowStart, extraOutflowDate);
    const weekIdx = offsetDays < 0 ? 0 : Math.min(outlook.weeks.length - 1, Math.floor(offsetDays / 7));
    weekBuckets[weekIdx].push({
      date: extraOutflowDate,
      kind: 'bill',
      direction: 'out',
      amountCents: extraOutflowCents,
      label: extraOutflowLabel!,
      detail: 'Scenario what-if outflow',
      pastDue: false,
      projected: true,
    });
  }

  // Walk chronologically day-by-day within each week to compute exact running troughs & CRA coverage
  let runningCents = outlook.openingCents;
  let totalInflowCents = 0;
  let totalOutflowCents = 0;
  let gstTotalCents = 0;
  let payrollRemittanceTotalCents = 0;
  let payrollTotalCents = 0;

  let lowestBalance = {
    weekIndex: 0,
    date: outlook.windowStart,
    closingCents: outlook.openingCents,
  };
  let firstNegative: { weekIndex: number; date: string; closingCents: number } | null =
    outlook.openingCents < 0
      ? { weekIndex: 0, date: outlook.windowStart, closingCents: outlook.openingCents }
      : null;
  let firstBelowSafetyFloor: { weekIndex: number; date: string; closingCents: number } | null =
    safetyFloorCents > 0 && outlook.openingCents < safetyFloorCents
      ? { weekIndex: 0, date: outlook.windowStart, closingCents: outlook.openingCents }
      : null;

  const craEvents: CraObligationEvent[] = [];
  const weeks: CashflowWeek[] = [];

  for (let i = 0; i < outlook.weeks.length; i++) {
    const baseW = outlook.weeks[i];
    // Deterministic ordering within a week: date ascending, inflows before outflows on same day,
    // then CRA obligations explicitly ordered after inflows on the same day.
    const items = [...weekBuckets[i]].sort((a, b) => {
      const da = a.pastDue ? baseW.start : a.date;
      const db = b.pastDue ? baseW.start : b.date;
      if (da !== db) return da.localeCompare(db);
      if (a.direction !== b.direction) return a.direction === 'in' ? -1 : 1;
      return a.label.localeCompare(b.label);
    });

    let inflowCents = 0;
    let outflowCents = 0;

    for (const item of items) {
      const effectiveDate = item.pastDue ? baseW.start : item.date;
      if (item.direction === 'in') {
        inflowCents += item.amountCents;
        runningCents += item.amountCents;
      } else {
        outflowCents += item.amountCents;
        runningCents -= item.amountCents;
      }

      if (item.kind === 'gst' && item.direction === 'out') {
        gstTotalCents += item.amountCents;
        craEvents.push({
          date: effectiveDate,
          weekIndex: i,
          kind: 'gst',
          label: item.label,
          amountCents: item.amountCents,
          balanceAfterCents: runningCents,
          covered: runningCents >= 0,
        });
      } else if (item.kind === 'remittance' && item.direction === 'out') {
        payrollRemittanceTotalCents += item.amountCents;
        craEvents.push({
          date: effectiveDate,
          weekIndex: i,
          kind: 'remittance',
          label: item.label,
          amountCents: item.amountCents,
          balanceAfterCents: runningCents,
          covered: runningCents >= 0,
        });
      } else if (item.kind === 'payroll' && item.direction === 'out') {
        payrollTotalCents += item.amountCents;
      }

      if (runningCents < lowestBalance.closingCents) {
        lowestBalance = { weekIndex: i, date: effectiveDate, closingCents: runningCents };
      }
      if (!firstNegative && runningCents < 0) {
        firstNegative = { weekIndex: i, date: effectiveDate, closingCents: runningCents };
      }
      if (!firstBelowSafetyFloor && safetyFloorCents > 0 && runningCents < safetyFloorCents) {
        firstBelowSafetyFloor = { weekIndex: i, date: effectiveDate, closingCents: runningCents };
      }
    }

    totalInflowCents += inflowCents;
    totalOutflowCents += outflowCents;
    weeks.push({
      index: i,
      start: baseW.start,
      end: baseW.end,
      inflowCents,
      outflowCents,
      netCents: inflowCents - outflowCents,
      closingCents: runningCents,
      items,
    });
  }

  const totalCraObligationsCents = gstTotalCents + payrollRemittanceTotalCents;
  const freeCashAfterCraCents = outlook.openingCents - totalCraObligationsCents;
  const allCraEventsCovered = craEvents.every((e) => e.covered);
  const cashNeededForFloorCents = Math.max(0, safetyFloorCents - lowestBalance.closingCents);

  let verdict: CraCoverageVerdict;
  let verdictSummary: string;
  if (firstNegative || !allCraEventsCovered) {
    verdict = 'shortfall';
    verdictSummary = `Cash shortfall in Week ${(firstNegative?.weekIndex ?? lowestBalance.weekIndex) + 1} (${lowestBalance.date}): trough hits ${fmtDollars(lowestBalance.closingCents)}. Needs ${fmtDollars(Math.abs(lowestBalance.closingCents))} to stay positive${safetyFloorCents > 0 ? ` (${fmtDollars(cashNeededForFloorCents)} to keep your ${fmtDollars(safetyFloorCents)} buffer)` : ''}.`;
  } else if (firstBelowSafetyFloor) {
    verdict = 'tight';
    verdictSummary = `All CRA remittances and bills remain positive, but cash dips below your ${fmtDollars(safetyFloorCents)} safety floor to ${fmtDollars(lowestBalance.closingCents)} in Week ${lowestBalance.weekIndex + 1} (${lowestBalance.date}).`;
  } else {
    verdict = 'covered';
    verdictSummary = `Covered across all 13 weeks: ${fmtDollars(totalCraObligationsCents)} in CRA obligations + ${fmtDollars(payrollTotalCents)} payroll stay above your ${fmtDollars(safetyFloorCents)} buffer (lowest point ${fmtDollars(lowestBalance.closingCents)}).`;
  }

  return {
    name: rawScenario.name,
    assumptions: {
      arSlipDays,
      arCollectionPct,
      apDeferDays,
      safetyFloorCents,
      extraOutflowCents,
      extraOutflowDate,
      extraOutflowLabel,
    },
    openingCents: outlook.openingCents,
    endingCents: runningCents,
    totalInflowCents,
    totalOutflowCents,
    deferredBeyondWindowCents,
    weeks,
    lowestBalance,
    firstNegative,
    firstBelowSafetyFloor,
    cashNeededForFloorCents,
    craReserve: {
      gstTotalCents,
      payrollRemittanceTotalCents,
      totalCraObligationsCents,
      payrollTotalCents,
      freeCashAfterCraCents,
      events: craEvents,
      allCraEventsCovered,
    },
    verdict,
    verdictSummary,
  };
}

/**
 * Run the canonical 3-tier liquidity stress matrix (Base, Conservative, Severe)
 * over a company's 13-week cash-flow outlook.
 */
export function runCashflowStressMatrix(
  outlook: CashflowOutlook,
  safetyFloorCents = 500_000, // default $5,000 operating floor
): CashflowStressMatrix {
  return {
    safetyFloorCents,
    base: simulateCashflowScenario(outlook, {
      name: 'Base Case',
      arSlipDays: 0,
      arCollectionPct: 100,
      safetyFloorCents,
    }),
    conservative: simulateCashflowScenario(outlook, {
      name: 'Conservative (+14d AR, 85%)',
      arSlipDays: 14,
      arCollectionPct: 85,
      safetyFloorCents,
    }),
    severe: simulateCashflowScenario(outlook, {
      name: 'Severe Stress (+30d AR, 70%)',
      arSlipDays: 30,
      arCollectionPct: 70,
      safetyFloorCents,
    }),
  };
}
