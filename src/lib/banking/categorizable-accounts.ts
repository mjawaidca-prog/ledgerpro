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
  active?: boolean;
}

const BANK_DETAIL_RE = /\b(bank|cash|chequing|checking|savings|credit\s*card|undeposited)\b/i;

export function filterCategorizableAccounts<T extends CategorizableChartAccount>(
  accounts: T[],
  financialAccountGlCodes: Iterable<string> = [],
): T[] {
  const parentCodes = new Set<string>();
  for (const a of accounts) {
    if (a.parentCode) parentCodes.add(a.parentCode);
  }
  const bankGlSet = new Set<string>();
  for (const code of financialAccountGlCodes) {
    if (code) bankGlSet.add(code);
  }

  return accounts.filter((a) => {
    if (a.active === false) return false;
    // Exclude parent/header rollup accounts
    if (parentCodes.has(a.code)) return false;
    // Exclude equity accounts from routine bank categorization
    if (a.type === 'equity') return false;
    // Exclude linked bank/card GL accounts and bank/cash detail types
    if (bankGlSet.has(a.code)) return false;
    if (a.type === 'asset' && a.detailType && BANK_DETAIL_RE.test(a.detailType)) return false;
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
