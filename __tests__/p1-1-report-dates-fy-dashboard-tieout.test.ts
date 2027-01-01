import fs from 'node:fs';
import path from 'node:path';
import {
  formatFiscalYearBadge,
  localTodayYmd,
  priorFiscalYearRange,
} from '@/lib/report-format';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

describe('P1-1 — Report dates, FY badge consistency, and Dashboard–GL tie-out', () => {
  test('localTodayYmd formats local calendar date without UTC rollover', () => {
    const d = new Date(2026, 11, 31, 22, 54, 0); // Dec 31, 2026 22:54 local
    expect(localTodayYmd(d)).toBe('2026-12-31');
  });

  test('formatFiscalYearBadge distinguishes calendar year vs split fiscal year unambiguously', () => {
    expect(formatFiscalYearBadge('2026-01-01', '2026-12-31', '2026')).toBe('FY 2026');
    expect(formatFiscalYearBadge('2025-10-02', '2026-09-30', '2025')).toBe('FY 2025–26');
    expect(formatFiscalYearBadge('2026-10-01', '2027-09-30', '2026')).toBe('FY 2026–27');
  });

  test('priorFiscalYearRange shifts start and end back by 1 year without UTC shift', () => {
    expect(priorFiscalYearRange('2026-01-01', '2026-12-31')).toEqual({
      start: '2025-01-01',
      end: '2025-12-31',
    });
    expect(priorFiscalYearRange('2026-10-01', '2027-09-30')).toEqual({
      start: '2025-10-01',
      end: '2026-09-30',
    });
  });

  test('Balance Sheet, Trial Balance, P&L, GL, Cash Flow, Expense Breakdown, and Management Package gate fetch on fyApplied and use localTodayYmd', () => {
    const pages = [
      'src/app/reports/balance-sheet/page.tsx',
      'src/app/reports/trial-balance/page.tsx',
      'src/app/reports/profit-loss/page.tsx',
      'src/app/reports/general-ledger/page.tsx',
      'src/app/reports/cash-flow/page.tsx',
      'src/app/reports/expense-breakdown/page.tsx',
      'src/app/reports/management-package/page.tsx',
    ];
    for (const rel of pages) {
      const src = read(rel);
      expect(src).toContain('localTodayYmd(');
      expect(src).not.toContain('now.toISOString().slice(0, 10)');
      expect(src).toContain('fyApplied');
      expect(src).toContain('if (!fyApplied && !hadInitialUrlDate.current) return;');
      // Regression guard for the stale `activePreset === fyLabel` bug that left GL/Cash Flow stuck on single-day Jan 1 2027
      expect(src).not.toContain('activePreset === fyLabel');
    }
  });

  test('Dashboard API computes KPIs strictly from Posted GL (never adding unreviewed/transfer rows into Revenue) and exposes period + basis + unpostedSummary', () => {
    const apiSrc = read('src/app/api/dashboard/route.ts');
    expect(apiSrc).toContain('chooseDefaultFiscalYear');
    expect(apiSrc).toContain("basis: 'Accrual (Posted GL)'");
    expect(apiSrc).toContain('const currentRevenue = postedRevenue;');
    expect(apiSrc).toContain('const currentExpenses = postedExpenses;');
    expect(apiSrc).toContain('unpostedSummary:');
    // Unposted summary must exclude inter-account transfer rows
    expect(apiSrc).not.toContain("status: { in: ['categorized', 'toreview', 'transfer'] }");

    const uiSrc = read('src/app/dashboard/page.tsx');
    expect(uiSrc).toContain('Accrual (Posted GL)');
    expect(uiSrc).toContain('d.unpostedSummary');
    expect(uiSrc).toContain('/reports/gst-hst-return');
  });
});
