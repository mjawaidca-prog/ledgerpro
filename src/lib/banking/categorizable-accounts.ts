/**
 * Pure filtering & grouping for Banking categorization dropdowns (P1-2).
 *
 * Prevents bookkeepers from accidentally categorizing bank transactions into:
 *   1. Parent/header rollup accounts (any code referenced as another account's `parentCode`)
 *   2. Bank / Cash / Credit Card financial-account GL codes (use Transfers instead)
 *   3. Equity accounts (owner draws/contributions/retained earnings belong in explicit equity JEs)
 */

export interface CategorizableChartAccount {
  id: string;
  code: string;
  name: string;
  type: string;
  detailType?: string | null;
  parentCode?: string | null;
  isControlAccount?: boolean;
  active?: boolean;
}

const BANK_OR_CARD_DETAIL_RE = /\b(bank|cash|chequing|checking|savings|credit\s*card|undeposited)\b/i;
const CONTROL_DETAIL_RE = /\b(accounts?\s+receivable|accounts?\s+payable|sales\s+tax\s+payable|tax\s+recoverable)\b/i;

export function filterCategorizableAccounts<T extends CategorizableChartAccount>(
  accounts: T[],
  financialAccountGlCodes: Iterable<string> = [],
): T[] {
  const activeAccounts = accounts.filter((a) => a.active !== false);

  const parentCodes = new Set<string>();
  for (const a of activeAccounts) {
    if (a.parentCode) parentCodes.add(a.parentCode);
  }

  // Detect implicit balance-sheet umbrella rollup headers (e.g. 2400 Payroll Liabilities
  // when 2410 CPP Payable, 2420 EI Payable, 2430 Income Tax Payable, 2440 Wages Payable exist):
  // any 4-digit XX00 asset/liability account with 2+ active same-type accounts in XX01..XX99.
  const implicitUmbrellaCodes = new Set<string>();
  for (const a of activeAccounts) {
    if ((a.type === 'asset' || a.type === 'liability') && /^\d{2}00$/.test(a.code)) {
      const prefix = a.code.slice(0, 2);
      let childCount = 0;
      for (const other of activeAccounts) {
        if (
          other.code !== a.code &&
          other.type === a.type &&
          /^\d{4}$/.test(other.code) &&
          other.code.startsWith(prefix)
        ) {
          childCount += 1;
        }
      }
      if (childCount >= 2) implicitUmbrellaCodes.add(a.code);
    }
  }

  const bankGlSet = new Set<string>();
  for (const code of financialAccountGlCodes) {
    if (code) bankGlSet.add(code);
  }

  return activeAccounts.filter((a) => {
    // Exclude explicit parent/header rollup accounts and implicit balance-sheet umbrella headers
    if (parentCodes.has(a.code) || implicitUmbrellaCodes.has(a.code)) return false;
    // Exclude inter-company and subledger control accounts
    if (a.isControlAccount) return false;
    if (a.detailType && CONTROL_DETAIL_RE.test(a.detailType)) return false;
    // Exclude equity accounts from routine bank categorization
    if (a.type === 'equity') return false;
    // Exclude linked bank/card GL accounts and bank/cash/credit-card detail types
    if (bankGlSet.has(a.code)) return false;
    if ((a.type === 'asset' || a.type === 'liability') && a.detailType && BANK_OR_CARD_DETAIL_RE.test(a.detailType)) {
      return false;
    }
    return true;
  });
}

export interface GroupedCategorizableAccounts<T extends CategorizableChartAccount> {
  expenses: T[];
  income: T[];
  other: T[];
}

export function groupCategorizableAccounts<T extends CategorizableChartAccount>(
  accounts: T[],
): GroupedCategorizableAccounts<T> {
  const expenses: T[] = [];
  const income: T[] = [];
  const other: T[] = [];
  for (const a of accounts) {
    if (a.type === 'expense') expenses.push(a);
    else if (a.type === 'income') income.push(a);
    else other.push(a);
  }
  return { expenses, income, other };
}

export interface ClampedPagination {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  start: number;
  end: number;
}

/**
 * Clamp pagination state so `page <= totalPages` and `start <= end` ALWAYS hold,
 * eliminating transient "Showing 101–22 of 22 · Page 2 of 1" glitches on tab/filter switches.
 */
export function clampPagination(page: number, limit: number, total: number): ClampedPagination {
  const safeLimit = Math.max(1, Math.floor(limit || 100));
  const safeTotal = Math.max(0, Math.floor(total || 0));
  const totalPages = Math.max(1, Math.ceil(safeTotal / safeLimit));
  const safePage = Math.min(Math.max(1, Math.floor(page || 1)), totalPages);
  const start = safeTotal === 0 ? 0 : (safePage - 1) * safeLimit + 1;
  const end = safeTotal === 0 ? 0 : Math.min(safePage * safeLimit, safeTotal);
  return { page: safePage, limit: safeLimit, total: safeTotal, totalPages, start, end };
}

