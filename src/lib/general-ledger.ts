/**
 * General-ledger period math.
 *
 * Totals, closing balance, and every row's running balance must be computed
 * over the FULL selected period in chronological order — never over the
 * paginated slice being displayed. (Dec 23, 2026 bug: a 152-entry account
 * showed page-1-only totals/closing, so the ledger disagreed with the
 * trial balance, and the running balance reset/accumulated newest-first
 * on each page.)
 */

export interface GeneralLedgerPeriodLine {
  id: string;
  debit: number | string;
  credit: number | string;
  /** Entry date (Date or ISO string) for chronological ordering. */
  date: Date | string;
}

export interface GeneralLedgerPeriodMath {
  /** Running balance after each line, keyed by line id, chronological. */
  balanceByLineId: Map<string, number>;
  /** Full-period totals, independent of pagination. */
  totalDebits: number;
  totalCredits: number;
  /** Opening + full-period net effect. */
  closingBalance: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function computeGeneralLedgerPeriod(
  periodLines: GeneralLedgerPeriodLine[],
  openingBalance: number,
  accountType: string | null | undefined,
): GeneralLedgerPeriodMath {
  const debitNormal = accountType === 'asset' || accountType === 'expense';

  // Chronological, stable on same-date lines by id so balances are
  // deterministic regardless of the order rows were fetched/displayed.
  const chronological = [...periodLines].sort((a, b) => {
    const byDate = new Date(a.date).getTime() - new Date(b.date).getTime();
    return byDate !== 0 ? byDate : a.id.localeCompare(b.id);
  });

  const balanceByLineId = new Map<string, number>();
  let running = openingBalance;
  let totalDebits = 0;
  let totalCredits = 0;

  for (const line of chronological) {
    const debit = Number(line.debit);
    const credit = Number(line.credit);
    totalDebits += debit;
    totalCredits += credit;
    running += debitNormal ? debit - credit : credit - debit;
    balanceByLineId.set(line.id, round2(running));
  }

  return {
    balanceByLineId,
    totalDebits: round2(totalDebits),
    totalCredits: round2(totalCredits),
    closingBalance: round2(running),
  };
}
