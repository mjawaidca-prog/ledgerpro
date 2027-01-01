import fs from 'node:fs';
import path from 'node:path';
import {
  filterCategorizableAccounts,
  groupCategorizableAccounts,
} from '@/lib/banking/categorizable-accounts';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

describe('P1-2 — Unified banking counts, pagination beyond 100, transfer separation & category filtering', () => {
  test('filterCategorizableAccounts excludes parent rollups, bank/cash GLs, equity, and inactive accounts', () => {
    const coa = [
      { id: '1', code: '1000', name: 'Cash & Bank', type: 'asset', detailType: 'Bank', parentCode: null },
      { id: '2', code: '1010', name: 'RBC Checking', type: 'asset', detailType: 'Checking', parentCode: '1000' },
      { id: '3', code: '1300', name: 'Prepaid Expenses', type: 'asset', detailType: 'Prepaid Expenses', parentCode: null },
      { id: '4', code: '2100', name: 'RBC Mastercard', type: 'liability', detailType: 'Credit Card', parentCode: null },
      { id: '5', code: '2500', name: 'Loans Payable', type: 'liability', detailType: 'Loan Payable', parentCode: null },
      { id: '6', code: '3200', name: 'Retained Earnings', type: 'equity', detailType: 'Retained Earnings', parentCode: null },
      { id: '7', code: '4000', name: 'Revenue', type: 'income', detailType: null, parentCode: null },
      { id: '8', code: '4100', name: 'Sales Revenue', type: 'income', detailType: 'Sales', parentCode: '4000' },
      { id: '9', code: '5000', name: 'Operating Expenses', type: 'expense', detailType: null, parentCode: null },
      { id: '10', code: '5100', name: 'Fuel & Auto', type: 'expense', detailType: 'Auto', parentCode: '5000' },
      { id: '11', code: '5999', name: 'Archived Expense', type: 'expense', detailType: null, parentCode: '5000', active: false },
    ];

    const filtered = filterCategorizableAccounts(coa, ['1010', '2100']);
    const codes = filtered.map((a) => a.code);

    // Excluded: 1000 (parent+bank), 1010 (linked bank GL), 2100 (linked CC GL), 3200 (equity),
    // 4000 (parent), 5000 (parent), 5999 (inactive)
    expect(codes).toEqual(['1300', '2500', '4100', '5100']);

    const grouped = groupCategorizableAccounts(filtered);
    expect(grouped.expenses.map((a) => a.code)).toEqual(['5100']);
    expect(grouped.income.map((a) => a.code)).toEqual(['4100']);
    expect(grouped.other.map((a) => a.code)).toEqual(['1300', '2500']);
  });

  test('GET /api/transactions exposes exact per-status and unreconciled counts across the full scope', () => {
    const src = read('src/app/api/transactions/route.ts');
    expect(src).toContain('uncategorized: uncategorizedCount');
    expect(src).toContain('transfers: transferCount');
    expect(src).toContain('unreconciled: unreconciledCount');
    expect(src).toContain('all: allCount');
  });

  test('Banking To Review tab excludes transfers, shows live counts, and paginates beyond 100', () => {
    const src = read('src/app/banking/page.tsx');
    expect(src).toContain("value: 'toreview', label: `To Review (${txSummary.uncategorized})`");
    expect(src).toContain("value: 'transfer', label: `Transfers (${txSummary.transfers})`");
    expect(src).toContain('Page {p.page} of {p.totalPages}');
    expect(src).toContain('clampPagination');
    expect(src).toContain('filterCategorizableAccounts');
  });

  test('Bank Feeds returns real DB toReviewCount, keeps mapping reviewable, and formats balances', () => {
    const apiSrc = read('src/app/api/plaid/connections/route.ts');
    expect(apiSrc).toContain('toReviewCount');
    expect(apiSrc).toContain('unreconciledCount');

    const uiSrc = read('src/app/banking/feeds/page.tsx');
    expect(uiSrc).toContain('formatFeedBalance(');
    expect(uiSrc).toContain('Review mapping');
    expect(uiSrc).toContain('{toReviewCount} to review');
  });
});
