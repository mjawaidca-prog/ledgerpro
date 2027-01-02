/**
 * Pure aggregation helpers for the Dashboard API.
 *
 * Keeps period-scoped KPIs (Revenue, Expenses, Net Income, Top Expenses) and
 * the monthly Income vs Expenses chart aligned with the General Ledger plus
 * unposted bank transactions — with zero double-counting and UTC-safe month
 * labels.
 */

export interface UnpostedTxMetricRow {
  amount: number;
  date?: Date | string;
  categoryType?: string | null;
}

export interface MonthlyGlMetricRow {
  entryDate: Date | string;
  accountType: 'income' | 'expense';
  debit: number;
  credit: number;
}

export interface MonthlyCashFlowPoint {
  month: string;
  income: number;
  expenses: number;
}

/** Format a YYYY-MM key as a short English month label in UTC (avoids -1 month shift in negative UTC offsets). */
export function formatMonthLabelUtc(yearMonth: string): string {
  const [yStr, mStr] = yearMonth.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  if (!Number.isFinite(y) || !Number.isFinite(m) || m < 1 || m > 12) return yearMonth;
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', {
    month: 'short',
    timeZone: 'UTC',
  });
}

/** Partition unposted bank transactions into revenue vs expense totals without touching posted rows. */
export function summarizeUnpostedTransactions(rows: UnpostedTxMetricRow[]): {
  revenue: number;
  expenses: number;
} {
  let revenue = 0;
  let expenses = 0;
  for (const tx of rows) {
    const amt = Number(tx.amount);
    if (!Number.isFinite(amt) || amt === 0) continue;
    if (tx.categoryType === 'income') {
      revenue += amt;
    } else if (tx.categoryType === 'expense') {
      expenses += Math.abs(amt);
    } else if (amt > 0) {
      revenue += amt;
    } else {
      expenses += Math.abs(amt);
    }
  }
  return { revenue, expenses };
}

/**
 * Build a 12-month Income vs Expenses series for `year` from posted GL
 * income/expense journal lines plus unposted bank transactions.
 */
export function buildMonthlyIncomeExpenseSeries(
  year: number,
  glLines: MonthlyGlMetricRow[],
  unpostedTxs: UnpostedTxMetricRow[],
  fiscalStartYmd?: string,
  fiscalEndYmd?: string,
): MonthlyCashFlowPoint[] {
  const monthlyMap: Record<string, { income: number; expenses: number }> = {};
  if (fiscalStartYmd && /^\d{4}-\d{2}/.test(fiscalStartYmd)) {
    const startYear = Number(fiscalStartYmd.slice(0, 4));
    const startMonth0 = Number(fiscalStartYmd.slice(5, 7)) - 1;
    let monthCount = 12;
    if (fiscalEndYmd && /^\d{4}-\d{2}/.test(fiscalEndYmd)) {
      const endYear = Number(fiscalEndYmd.slice(0, 4));
      const endMonth0 = Number(fiscalEndYmd.slice(5, 7)) - 1;
      const diff = (endYear - startYear) * 12 + (endMonth0 - startMonth0) + 1;
      if (diff >= 1 && diff <= 18) monthCount = diff;
    }
    for (let i = 0; i < monthCount; i++) {
      const d = new Date(Date.UTC(startYear, startMonth0 + i, 1));
      const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      monthlyMap[key] = { income: 0, expenses: 0 };
    }
  } else {
    for (let m = 0; m < 12; m++) {
      const key = `${year}-${String(m + 1).padStart(2, '0')}`;
      monthlyMap[key] = { income: 0, expenses: 0 };
    }
  }

  for (const line of glLines) {
    const key = new Date(line.entryDate).toISOString().slice(0, 7);
    if (!monthlyMap[key]) monthlyMap[key] = { income: 0, expenses: 0 };
    if (line.accountType === 'income') {
      monthlyMap[key].income += Number(line.credit) - Number(line.debit);
    } else {
      monthlyMap[key].expenses += Number(line.debit) - Number(line.credit);
    }
  }

  for (const tx of unpostedTxs) {
    if (!tx.date) continue;
    const key = new Date(tx.date).toISOString().slice(0, 7);
    if (!monthlyMap[key]) monthlyMap[key] = { income: 0, expenses: 0 };
    const amt = Number(tx.amount);
    if (!Number.isFinite(amt) || amt === 0) continue;
    if (tx.categoryType === 'income') {
      monthlyMap[key].income += amt;
    } else if (tx.categoryType === 'expense') {
      monthlyMap[key].expenses += Math.abs(amt);
    } else if (amt > 0) {
      monthlyMap[key].income += amt;
    } else {
      monthlyMap[key].expenses += Math.abs(amt);
    }
  }

  return Object.entries(monthlyMap)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, d]) => ({
      month: formatMonthLabelUtc(month),
      income: Math.round(d.income * 100) / 100,
      expenses: Math.round(d.expenses * 100) / 100,
    }));
}

export function computePercentDelta(current: number, prior: number): number | null {
  if (prior === 0) return null;
  return Math.round(((current - prior) / Math.abs(prior)) * 100);
}
