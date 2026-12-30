/**
 * Accountant Multi-Client Practice Control & CRA Deadline Risk Scorer
 * (Phase 5D / SR&ED RND-2026-011).
 *
 * Pure, zero-network engine that computes Canadian CRA statutory filing
 * deadlines (GST/HST monthly/quarterly/annual + T2 corporate 6-month due
 * date), evaluates a deterministic 0–100 audit-readiness score per client
 * company, and ranks an accounting firm's client portfolio by urgency.
 */

export type GstFilingFrequency = 'monthly' | 'quarterly' | 'annual';
export type CraDeadlineStatus = 'overdue' | 'due_soon' | 'upcoming' | 'not_registered';
export type ClientUrgencyTier = 'critical' | 'action_needed' | 'on_track';

export interface ClientPortfolioInput {
  companyId: string;
  companyName: string;
  province: string | null;
  role: string;
  planName: string;
  subscriptionStatus: string;
  memberCount: number;
  lastActivity: string | null;
  fiscalYearEnd: string | null; // YYYY-MM-DD (or anchor month/day)
  gstFilingFrequency: GstFilingFrequency | null;
  /** End date (YYYY-MM-DD) of the most recent FILED GST/HST return, or null. */
  lastFiledGstPeriodEnd: string | null;
  /** Earliest open period end (YYYY-MM-DD) when unfiled GST exists, optional. */
  nextUnfiledGstPeriodEnd?: string | null;
  booksHealthNeedsAttention: number;
  booksHealthWorthALook: number;
  booksHealthHealthy: number;
  craTaxComplianceFlags: number;
  unreconciledCount: number;
  overdueInvoices: number;
}

export interface CraDeadlineInfo {
  periodEnd: string | null;
  dueDate: string | null;
  daysUntilDue: number | null;
  status: CraDeadlineStatus;
  label: string;
}

export interface RankedClientSummary {
  companyId: string;
  companyName: string;
  province: string | null;
  role: string;
  planName: string;
  subscriptionStatus: string;
  memberCount: number;
  lastActivity: string | null;
  readinessScore: number; // 0..100
  urgencyTier: ClientUrgencyTier;
  gstDeadline: CraDeadlineInfo;
  t2DueDate: string | null;
  booksHealth: {
    needsAttention: number;
    worthALook: number;
    healthy: number;
    craTaxFlags: number;
  };
  unreconciledCount: number;
  overdueInvoices: number;
  topAction: string;
}

export interface FirmPortfolioOverview {
  asOf: string;
  totals: {
    clientCount: number;
    criticalCount: number;
    actionNeededCount: number;
    onTrackCount: number;
    totalHealthAlerts: number;
    totalUnreconciled: number;
    totalOverdueInvoices: number;
    averageReadinessScore: number;
  };
  clients: RankedClientSummary[];
}

function addMonthsEndOfMonth(ymd: string, months: number): string {
  const [y, m] = ymd.slice(0, 10).split('-').map(Number);
  // Target last day of (m + months)
  const dt = new Date(Date.UTC(y, m - 1 + months + 1, 0));
  return dt.toISOString().slice(0, 10);
}

function daysBetween(fromYmd: string, toYmd: string): number {
  const a = new Date(`${fromYmd.slice(0, 10)}T00:00:00Z`).getTime();
  const b = new Date(`${toYmd.slice(0, 10)}T00:00:00Z`).getTime();
  return Math.round((b - a) / 86400000);
}

/**
 * Compute the next Canadian CRA GST/HST return due date under ETA s. 238:
 *  - Monthly / Quarterly filers: 1 month after the reporting period end.
 *  - Annual corporate filers: 3 months after the fiscal year end.
 */
export function computeNextCraGstDeadline(input: {
  asOfYmd: string;
  frequency: GstFilingFrequency | null;
  lastFiledPeriodEnd: string | null;
  nextUnfiledPeriodEnd?: string | null;
  fiscalYearEnd?: string | null;
}): CraDeadlineInfo {
  if (!input.frequency) {
    return {
      periodEnd: null,
      dueDate: null,
      daysUntilDue: null,
      status: 'not_registered',
      label: 'No active GST/HST registration',
    };
  }

  let periodEnd = input.nextUnfiledPeriodEnd ?? null;

  if (!periodEnd) {
    if (input.lastFiledPeriodEnd) {
      const stepMonths =
        input.frequency === 'monthly' ? 1 : input.frequency === 'quarterly' ? 3 : 12;
      periodEnd = addMonthsEndOfMonth(input.lastFiledPeriodEnd, stepMonths);
    } else if (input.frequency === 'annual' && input.fiscalYearEnd) {
      periodEnd = input.fiscalYearEnd.slice(0, 10);
    } else {
      // Default to current calendar month/quarter/year end containing asOfYmd
      const [y, m] = input.asOfYmd.slice(0, 10).split('-').map(Number);
      if (input.frequency === 'monthly') {
        periodEnd = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
      } else if (input.frequency === 'quarterly') {
        const qEndMonth = Math.ceil(m / 3) * 3;
        periodEnd = new Date(Date.UTC(y, qEndMonth, 0)).toISOString().slice(0, 10);
      } else {
        periodEnd = `${y}-12-31`;
      }
    }
  }

  const graceMonths = input.frequency === 'annual' ? 3 : 1;
  const dueDate = addMonthsEndOfMonth(periodEnd, graceMonths);
  const daysUntilDue = daysBetween(input.asOfYmd, dueDate);

  let status: CraDeadlineStatus;
  let label: string;
  if (daysUntilDue < 0) {
    status = 'overdue';
    label = `GST/HST overdue by ${Math.abs(daysUntilDue)} day${Math.abs(daysUntilDue) === 1 ? '' : 's'} (due ${dueDate})`;
  } else if (daysUntilDue <= 14) {
    status = 'due_soon';
    label =
      daysUntilDue === 0
        ? `GST/HST due today (${dueDate})`
        : `GST/HST due in ${daysUntilDue} day${daysUntilDue === 1 ? '' : 's'} (${dueDate})`;
  } else {
    status = 'upcoming';
    label = `GST/HST due ${dueDate} (${daysUntilDue}d)`;
  }

  return { periodEnd, dueDate, daysUntilDue, status, label };
}

/**
 * CRA T2 corporate income tax return is due 6 months after fiscal year end
 * (ITA s. 150(1)(a)).
 */
export function computeT2FilingDueDate(fiscalYearEnd: string | null): string | null {
  if (!fiscalYearEnd || !/^\d{4}-\d{2}-\d{2}/.test(fiscalYearEnd)) return null;
  return addMonthsEndOfMonth(fiscalYearEnd.slice(0, 10), 6);
}

/**
 * Evaluate readiness score (0..100), urgency tier, and top CPA action for one client.
 */
export function scoreClientReadiness(
  client: ClientPortfolioInput,
  asOfYmd: string,
): RankedClientSummary {
  const gstDeadline = computeNextCraGstDeadline({
    asOfYmd,
    frequency: client.gstFilingFrequency,
    lastFiledPeriodEnd: client.lastFiledGstPeriodEnd,
    nextUnfiledPeriodEnd: client.nextUnfiledGstPeriodEnd,
    fiscalYearEnd: client.fiscalYearEnd,
  });
  const t2DueDate = computeT2FilingDueDate(client.fiscalYearEnd);

  let penalty = 0;

  // CRA filing deadline penalties (heaviest weight)
  if (gstDeadline.status === 'overdue') penalty += 35;
  else if (gstDeadline.status === 'due_soon') {
    penalty += (gstDeadline.daysUntilDue ?? 14) <= 3 ? 25 : 15;
  }

  // CRA Tax Compliance Radar flags (high audit exposure)
  penalty += Math.min(25, client.craTaxComplianceFlags * 10);

  // General Books Health needs-attention & worth-a-look flags
  const nonTaxNeeds = Math.max(0, client.booksHealthNeedsAttention - client.craTaxComplianceFlags);
  penalty += Math.min(20, nonTaxNeeds * 4);
  penalty += Math.min(10, client.booksHealthWorthALook * 2);

  // Bank reconciliation backlog & overdue AR
  if (client.unreconciledCount > 0) {
    penalty += Math.min(15, Math.ceil(client.unreconciledCount / 10) * 3);
  }
  if (client.overdueInvoices > 0) {
    penalty += Math.min(10, client.overdueInvoices * 2);
  }

  const readinessScore = Math.max(0, Math.min(100, 100 - penalty));

  let urgencyTier: ClientUrgencyTier;
  if (
    gstDeadline.status === 'overdue' ||
    (gstDeadline.status === 'due_soon' && (gstDeadline.daysUntilDue ?? 14) <= 3) ||
    client.craTaxComplianceFlags > 0 ||
    readinessScore < 60
  ) {
    urgencyTier = 'critical';
  } else if (
    gstDeadline.status === 'due_soon' ||
    client.booksHealthNeedsAttention > 0 ||
    client.unreconciledCount >= 10 ||
    readinessScore < 85
  ) {
    urgencyTier = 'action_needed';
  } else {
    urgencyTier = 'on_track';
  }

  let topAction = 'Books are clean and ready for period close.';
  if (gstDeadline.status === 'overdue') {
    topAction = `File overdue GST/HST return immediately (${gstDeadline.label}).`;
  } else if (gstDeadline.status === 'due_soon') {
    topAction = `Complete GST/HST review — ${gstDeadline.label}.`;
  } else if (client.craTaxComplianceFlags > 0) {
    topAction = `Resolve ${client.craTaxComplianceFlags} CRA tax compliance flag${client.craTaxComplianceFlags === 1 ? '' : 's'} in Books Health.`;
  } else if (client.booksHealthNeedsAttention > 0) {
    topAction = `Clear ${client.booksHealthNeedsAttention} Books Health item${client.booksHealthNeedsAttention === 1 ? '' : 's'} needing attention.`;
  } else if (client.unreconciledCount > 0) {
    topAction = `Reconcile ${client.unreconciledCount} open bank transaction${client.unreconciledCount === 1 ? '' : 's'}.`;
  } else if (client.overdueInvoices > 0) {
    topAction = `Follow up on ${client.overdueInvoices} overdue invoice${client.overdueInvoices === 1 ? '' : 's'}.`;
  }

  return {
    companyId: client.companyId,
    companyName: client.companyName,
    province: client.province,
    role: client.role,
    planName: client.planName,
    subscriptionStatus: client.subscriptionStatus,
    memberCount: client.memberCount,
    lastActivity: client.lastActivity,
    readinessScore,
    urgencyTier,
    gstDeadline,
    t2DueDate,
    booksHealth: {
      needsAttention: client.booksHealthNeedsAttention,
      worthALook: client.booksHealthWorthALook,
      healthy: client.booksHealthHealthy,
      craTaxFlags: client.craTaxComplianceFlags,
    },
    unreconciledCount: client.unreconciledCount,
    overdueInvoices: client.overdueInvoices,
    topAction,
  };
}

const TIER_RANK: Record<ClientUrgencyTier, number> = {
  critical: 0,
  action_needed: 1,
  on_track: 2,
};

/**
 * Rank a firm's multi-client portfolio deterministically by urgency,
 * CRA filing proximity, and lowest readiness score.
 */
export function rankClientPortfolio(
  clients: ClientPortfolioInput[],
  asOfYmd: string,
): FirmPortfolioOverview {
  const scored = clients.map((c) => scoreClientReadiness(c, asOfYmd));

  scored.sort((a, b) => {
    if (TIER_RANK[a.urgencyTier] !== TIER_RANK[b.urgencyTier]) {
      return TIER_RANK[a.urgencyTier] - TIER_RANK[b.urgencyTier];
    }
    const aDays = a.gstDeadline.daysUntilDue ?? 9999;
    const bDays = b.gstDeadline.daysUntilDue ?? 9999;
    if (aDays !== bDays) return aDays - bDays;
    if (a.readinessScore !== b.readinessScore) return a.readinessScore - b.readinessScore;
    return a.companyName.localeCompare(b.companyName);
  });

  const criticalCount = scored.filter((c) => c.urgencyTier === 'critical').length;
  const actionNeededCount = scored.filter((c) => c.urgencyTier === 'action_needed').length;
  const onTrackCount = scored.filter((c) => c.urgencyTier === 'on_track').length;
  const totalHealthAlerts = scored.reduce((s, c) => s + c.booksHealth.needsAttention, 0);
  const totalUnreconciled = scored.reduce((s, c) => s + c.unreconciledCount, 0);
  const totalOverdueInvoices = scored.reduce((s, c) => s + c.overdueInvoices, 0);
  const averageReadinessScore =
    scored.length > 0
      ? Math.round(scored.reduce((s, c) => s + c.readinessScore, 0) / scored.length)
      : 100;

  return {
    asOf: asOfYmd,
    totals: {
      clientCount: scored.length,
      criticalCount,
      actionNeededCount,
      onTrackCount,
      totalHealthAlerts,
      totalUnreconciled,
      totalOverdueInvoices,
      averageReadinessScore,
    },
    clients: scored,
  };
}
