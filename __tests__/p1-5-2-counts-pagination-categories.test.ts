/**
 * P1.5-2 regression tests:
 * 1. Universal category exclusion: excludes parent rollup headers (explicit parentCode AND
 *    implicit XX00 balance-sheet umbrella headers like 2400 Payroll Liabilities), control
 *    accounts (AR/AP/Tax/isControlAccount), bank/cash/credit card GLs, and equity accounts.
 * 2. Clamped pagination: mathematically prevents "Showing 101–22 of 22 · Page 2 of 1"
 *    glitches when switching tabs, accounts, or filters.
 * 3. Account-card pendingReviewCount excludes transfers (matching To Review tab & Feeds).
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  clampPagination,
  filterCategorizableAccounts,
  type CategorizableChartAccount,
} from '@/lib/banking/categorizable-accounts';

describe('P1.5-2: Universal category exclusion (parent headers, control accounts, bank/card, equity)', () => {
  const sampleCoa: CategorizableChartAccount[] = [
    { id: '1', code: '1010', name: 'Business Chequing', type: 'asset', detailType: 'Bank' },
    { id: '2', code: '1200', name: 'Accounts Receivable', type: 'asset', detailType: 'Accounts receivable' },
    { id: '3', code: '2000', name: 'Accounts Payable', type: 'liability', detailType: 'Accounts payable' },
    { id: '4', code: '2100', name: 'Corporate Visa', type: 'liability', detailType: 'Credit card' },
    { id: '5', code: '2300', name: 'GST/HST Payable', type: 'liability', detailType: 'Sales tax payable' },
    { id: '6', code: '2310', name: 'GST/HST Recoverable — ITC', type: 'asset', detailType: 'Tax recoverable' },
    // Implicit umbrella header 2400 with 4 sibling children 2410..2440 (no explicit parentCode)
    { id: '7', code: '2400', name: 'Payroll Liabilities', type: 'liability', detailType: 'Payroll liabilities' },
    { id: '8', code: '2410', name: 'CPP Payable', type: 'liability', detailType: 'Payroll liabilities' },
    { id: '9', code: '2420', name: 'EI Payable', type: 'liability', detailType: 'Payroll liabilities' },
    { id: '10', code: '2430', name: 'Income Tax Payable', type: 'liability', detailType: 'Payroll liabilities' },
    { id: '11', code: '2440', name: 'Wages Payable', type: 'liability', detailType: 'Payroll liabilities' },
    // Explicit parentCode header
    { id: '12', code: '6000', name: 'Operating Expenses', type: 'expense', detailType: 'Header' },
    { id: '13', code: '6100', name: 'Software & Subscriptions', type: 'expense', detailType: 'Dues & subscriptions', parentCode: '6000' },
    // Inter-company control account
    { id: '14', code: '1900', name: 'Due from Related Co', type: 'asset', isControlAccount: true },
    // Equity
    { id: '15', code: '3000', name: "Owner's Capital", type: 'equity', detailType: "Owner's equity" },
    // Normal selectable accounts
    { id: '16', code: '4000', name: 'Product Sales', type: 'income', detailType: 'Product sales' },
    { id: '17', code: '6200', name: 'Professional Fees', type: 'expense', detailType: 'Professional fees' },
    { id: '18', code: '2500', name: 'Loans Payable', type: 'liability', detailType: 'Loans payable' },
  ];

  it('excludes 2400 Payroll Liabilities umbrella, explicit parents, AR/AP/tax/intercompany controls, bank/card, and equity', () => {
    const allowed = filterCategorizableAccounts(sampleCoa, ['1010', '2100']);
    const codes = allowed.map((a) => a.code);

    // Must be EXCLUDED
    expect(codes).not.toContain('1010'); // Bank
    expect(codes).not.toContain('1200'); // AR control
    expect(codes).not.toContain('2000'); // AP control
    expect(codes).not.toContain('2100'); // Credit Card
    expect(codes).not.toContain('2300'); // GST Payable control
    expect(codes).not.toContain('2310'); // GST ITC control
    expect(codes).not.toContain('2400'); // Implicit umbrella parent Payroll Liabilities
    expect(codes).not.toContain('6000'); // Explicit parentCode rollup
    expect(codes).not.toContain('1900'); // Inter-company control account
    expect(codes).not.toContain('3000'); // Equity

    // Must remain SELECTABLE (leaf accounts)
    expect(codes).toContain('2410');
    expect(codes).toContain('2440');
    expect(codes).toContain('2500');
    expect(codes).toContain('4000');
    expect(codes).toContain('6100');
    expect(codes).toContain('6200');
  });
});

describe('P1.5-2: Clamped pagination invariants', () => {
  it('clamps stale page 2 when switching to a 22-row Transfers tab (never 101–22 of 22)', () => {
    const p = clampPagination(2, 100, 22);
    expect(p).toEqual({
      page: 1,
      limit: 100,
      total: 22,
      totalPages: 1,
      start: 1,
      end: 22,
    });
    expect(p.start).toBeLessThanOrEqual(p.end);
    expect(p.page).toBeLessThanOrEqual(p.totalPages);
  });

  it('handles empty result sets cleanly (0 rows, page 1 of 1)', () => {
    const p = clampPagination(3, 50, 0);
    expect(p).toEqual({
      page: 1,
      limit: 50,
      total: 0,
      totalPages: 1,
      start: 0,
      end: 0,
    });
  });

  it('preserves valid multi-page windows beyond 100 rows', () => {
    const p = clampPagination(4, 100, 329);
    expect(p).toEqual({
      page: 4,
      limit: 100,
      total: 329,
      totalPages: 4,
      start: 301,
      end: 329,
    });
  });
});

describe('P1.5-2: Single source of truth for To Review vs Transfers counts', () => {
  it('GET /api/accounts separates pendingReviewCount (toreview) from transferCount (transfer)', () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), 'src/app/api/accounts/route.ts'),
      'utf8',
    );
    expect(src).toContain("t.status === 'toreview'");
    expect(src).toContain("t.status === 'transfer'");
    expect(src).toContain('transferCount');
  });

  it('GET /api/transactions sets summary.toReview strictly to uncategorizedCount', () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), 'src/app/api/transactions/route.ts'),
      'utf8',
    );
    expect(src).toContain('toReview: uncategorizedCount');
  });
});
