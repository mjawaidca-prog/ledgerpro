/**
 * Pure CRA GST/HST statutory filing deadlines & ITC audit controls (Tax-3).
 */

export interface GstFilingDeadline {
  dueDate: string; // YYYY-MM-DD
  daysRemaining: number;
  overdue: boolean;
  ruleNote: string;
}

/**
 * CRA statutory GST/HST filing & payment deadline (Excise Tax Act s. 238):
 * - Monthly / quarterly filers: 1 month after the end of the reporting period.
 * - Annual corporate filers: 3 months after the fiscal year-end.
 */
export function computeGstFilingDeadline(
  periodEndYmd: string,
  filingFrequency?: string | null,
  todayYmd: string = new Date().toISOString().slice(0, 10),
): GstFilingDeadline {
  const [y, m, d] = periodEndYmd.slice(0, 10).split('-').map(Number);
  const monthsToAdd = filingFrequency === 'annual' ? 3 : 1;
  // Target month last day clamp: e.g. Jan 31 + 1 month -> Feb 28/29; Nov 30 + 1 month -> Dec 31.
  const targetYear = y + Math.floor((m - 1 + monthsToAdd) / 12);
  const targetMonth = ((m - 1 + monthsToAdd) % 12) + 1;
  const maxDayInTarget = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  const endOfPeriodMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const targetDay = d === endOfPeriodMonth ? maxDayInTarget : Math.min(d, maxDayInTarget);

  const dueDate = `${targetYear}-${String(targetMonth).padStart(2, '0')}-${String(targetDay).padStart(2, '0')}`;
  const dueMs = Date.parse(`${dueDate}T00:00:00Z`);
  const todayMs = Date.parse(`${todayYmd.slice(0, 10)}T00:00:00Z`);
  const daysRemaining = Math.round((dueMs - todayMs) / 86400000);

  return {
    dueDate,
    daysRemaining,
    overdue: daysRemaining < 0,
    ruleNote:
      filingFrequency === 'annual'
        ? 'Annual corporate GST/HST return due 3 months after fiscal year-end (CRA ETA s. 238).'
        : 'Monthly/quarterly GST/HST return due 1 month after reporting period end (CRA ETA s. 238).',
  };
}

export interface ItcControlFinding {
  kind: 'four_year_expired' | 'duplicate_itc' | 'exempt_itc';
  severity: 'warn' | 'fail';
  date: string;
  amount: number;
  description: string;
  reason: string;
}

/**
 * Evaluate CRA ITC eligibility controls on period purchase/ITC items:
 * 1. 4-year claim deadline (Excise Tax Act s. 225(4))
 * 2. Potential duplicate ITCs (same date + exact positive tax amount)
 * 3. Non-zero ITC claimed on EXEMPT / OUT_OF_SCOPE / NO_TAX item
 */
export function evaluateItcControls(
  items: { date: string; amount: number; description: string; taxCode?: string | null }[],
  periodEndYmd: string,
): ItcControlFinding[] {
  const findings: ItcControlFinding[] = [];
  const [ey, em, ed] = periodEndYmd.slice(0, 10).split('-').map(Number);
  const fourYearsAgo = `${ey - 4}-${String(em).padStart(2, '0')}-${String(ed).padStart(2, '0')}`;

  const seenByDateAmt = new Map<string, number>();

  for (const item of items) {
    const amt = Number(item.amount) || 0;
    if (amt <= 0) continue;

    if (item.date && item.date < fourYearsAgo) {
      findings.push({
        kind: 'four_year_expired',
        severity: 'fail',
        date: item.date,
        amount: amt,
        description: item.description,
        reason: `Item dated ${item.date} is older than 4 years (cutoff ${fourYearsAgo}) — CRA 4-year ITC claim window may have expired (ETA s. 225(4)).`,
      });
    }

    const code = (item.taxCode || '').toUpperCase();
    if (code === 'EXEMPT' || code === 'OUT_OF_SCOPE' || code === 'NO_TAX') {
      findings.push({
        kind: 'exempt_itc',
        severity: 'fail',
        date: item.date,
        amount: amt,
        description: item.description,
        reason: `ITC of $${amt.toFixed(2)} claimed on ${code} item — exempt/out-of-scope supplies are not eligible for ITCs.`,
      });
    }

    const key = `${item.date}|${amt.toFixed(2)}`;
    const prevCount = seenByDateAmt.get(key) ?? 0;
    if (prevCount >= 1) {
      findings.push({
        kind: 'duplicate_itc',
        severity: 'warn',
        date: item.date,
        amount: amt,
        description: item.description,
        reason: `Possible duplicate ITC: multiple claims of $${amt.toFixed(2)} on ${item.date}. Verify supporting vendor invoice/receipt.`,
      });
    }
    seenByDateAmt.set(key, prevCount + 1);
  }

  return findings;
}
