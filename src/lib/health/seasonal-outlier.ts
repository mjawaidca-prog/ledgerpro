/**
 * Seasonal-Aware Robust Outlier Detector for Sparse SMB Ledgers
 * (SR&ED RND-2026-006).
 *
 * Replaces naïve flat 3×-median / Gaussian z-score thresholding with a
 * hybrid estimator designed specifically for small-business bookkeeping:
 *
 *   1. Hard floor & ratio gate: `amount >= 3× median` and `amount >= $500`
 *      with at least 5 payments to the payee (preserves existing baseline
 *      expectations and avoids noise on small purchases).
 *   2. Recurring seasonal / multi-modal cadence suppression: if the payee
 *      has >= 2 distinct payments in the same high tier (within ±25% of
 *      the candidate, separated by >= 25 days — e.g. winter utility peaks,
 *      quarterly tax/insurance instalments, semi-annual renewals), suppress
 *      alert fatigue because the spike is an established recurring pattern.
 *   3. Iglewicz–Hoaglin Modified Z-Score (MAD) dispersion guard: for
 *      naturally high-variance suppliers (e.g. ad-hoc contractors or
 *      variable inventory vendors where MAD / median >= 0.40), require
 *      Modified Z-Score M_i >= 3.5 so normal upper-tail invoices do not
 *      trigger false alarms while genuine shocks still flag.
 *
 * Pure functions — zero DB, zero I/O, deterministic.
 */

export interface OutlierPaymentCandidate {
  id: string;
  date: string; // YYYY-MM-DD
  payee: string;
  description: string;
  amountCents: number;
  accountName: string;
}

export interface RobustOutlierHit {
  payment: OutlierPaymentCandidate;
  medianCents: number;
  madCents: number;
  modifiedZ: number | null;
  multiple: number;
  groupSize: number;
}

export interface RobustOutlierOptions {
  minPayments?: number;
  minMultiple?: number;
  minAmountCents?: number;
  /** Minimum Modified Z-Score required when payee has wide natural dispersion. */
  minModifiedZ?: number;
  /** Relative MAD/median threshold above which a payee is treated as high-dispersion. */
  highDispersionRatio?: number;
  /** Minimum days apart for two upper-tier payments to count as a recurring seasonal cadence. */
  seasonalMinGapDays?: number;
  /** Relative band (±25%) for grouping recurring seasonal peaks of similar size. */
  seasonalBandRatio?: number;
}

function medianOf(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function daysApart(a: string, b: string): number {
  const ms = Math.abs(Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`));
  return Math.round(ms / 86_400_000);
}

/**
 * Iglewicz–Hoaglin Modified Z-Score using Median Absolute Deviation (MAD):
 *   M_i = 0.6745 * (x_i - median) / MAD
 * Returns null when MAD === 0 (constant baseline — any non-zero jump has
 * unbounded standardized deviation and is judged by ratio/floor + seasonality).
 */
export function computeModifiedZScore(
  value: number,
  med: number,
  mad: number,
): number | null {
  if (mad <= 0) return null;
  return (0.6745 * (value - med)) / mad;
}

/**
 * Returns true if `candidate` belongs to a recurring upper-tier cadence
 * (at least one other payment to the same payee within ±25% of candidate's
 * amount and separated by >= 25 days, e.g. winter utility bills or quarterly
 * instalments).
 */
export function hasRecurringPeakCadence(
  candidate: OutlierPaymentCandidate,
  group: readonly OutlierPaymentCandidate[],
  seasonalBandRatio = 0.25,
  seasonalMinGapDays = 25,
): boolean {
  const low = candidate.amountCents * (1 - seasonalBandRatio);
  const high = candidate.amountCents * (1 + seasonalBandRatio);
  for (const other of group) {
    if (other.id === candidate.id) continue;
    if (other.amountCents < low || other.amountCents > high) continue;
    if (daysApart(candidate.date, other.date) >= seasonalMinGapDays) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluate one payee's payment history and return genuine non-seasonal outliers.
 */
export function detectRobustPayeeOutliers(
  group: readonly OutlierPaymentCandidate[],
  opts: RobustOutlierOptions = {},
): RobustOutlierHit[] {
  const minPayments = opts.minPayments ?? 5;
  const minMultiple = opts.minMultiple ?? 3;
  const minAmountCents = opts.minAmountCents ?? 50_000;
  const minModifiedZ = opts.minModifiedZ ?? 3.5;
  const highDispersionRatio = opts.highDispersionRatio ?? 0.4;
  const seasonalMinGapDays = opts.seasonalMinGapDays ?? 25;
  const seasonalBandRatio = opts.seasonalBandRatio ?? 0.25;

  if (group.length < minPayments) return [];

  const amounts = group.map((p) => p.amountCents);
  const med = medianOf(amounts);
  if (med <= 0) return [];

  const absDevs = amounts.map((a) => Math.abs(a - med));
  const mad = medianOf(absDevs);
  const isHighDispersion = mad / med >= highDispersionRatio;

  const hits: RobustOutlierHit[] = [];
  for (const p of group) {
    if (p.amountCents < minMultiple * med || p.amountCents < minAmountCents) continue;

    // Suppress established recurring seasonal / multi-modal peaks (e.g. winter heating, quarterly renewals)
    if (hasRecurringPeakCadence(p, group, seasonalBandRatio, seasonalMinGapDays)) continue;

    const modZ = computeModifiedZScore(p.amountCents, med, mad);
    // For naturally wide-dispersion vendors, require Modified Z-Score >= 3.5
    if (isHighDispersion && modZ !== null && modZ < minModifiedZ) continue;

    hits.push({
      payment: p,
      medianCents: med,
      madCents: mad,
      modifiedZ: modZ !== null ? Number(modZ.toFixed(2)) : null,
      multiple: p.amountCents / med,
      groupSize: group.length,
    });
  }

  return hits;
}
