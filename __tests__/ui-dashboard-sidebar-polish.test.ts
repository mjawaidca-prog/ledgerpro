import fs from 'node:fs';
import path from 'node:path';
import { isNavItemActive } from '@/lib/nav-active';
import {
  buildMonthlyIncomeExpenseSeries,
  computePercentDelta,
  formatMonthLabelUtc,
  summarizeUnpostedTransactions,
} from '@/lib/dashboard-metrics';
import { moneySigned } from '@/lib/money';

describe('Sidebar active-link matching (no double highlights)', () => {
  const navHrefs = [
    '/dashboard',
    '/reports/books-health',
    '/reports/ask-books',
    '/invoices',
    '/expenses',
    '/receipts',
    '/recurring',
    '/contacts',
    '/banking',
    '/banking/feeds',
    '/journal',
    '/chart-of-accounts',
    '/reports',
    '/reports/gst-hst-return',
    '/loans',
    '/fixed-assets',
    '/budgets',
    '/payroll',
    '/intercompany',
    '/reports/consolidated',
    '/settings',
    '/settings/tax',
    '/settings/categorization',
    '/help',
  ];

  const activeFor = (pathname: string) =>
    navHrefs.filter((href) => isNavItemActive(pathname, href, navHrefs));

  test('/banking/feeds highlights only Bank Feeds, never Banking', () => {
    expect(activeFor('/banking/feeds')).toEqual(['/banking/feeds']);
  });

  test('/banking subroutes without a dedicated nav item highlight Banking', () => {
    expect(activeFor('/banking/acct-123/reconcile')).toEqual(['/banking']);
    expect(activeFor('/banking/acct-123/import')).toEqual(['/banking']);
  });

  test('/reports child nav pages highlight only themselves, never Reports', () => {
    expect(activeFor('/reports/books-health')).toEqual(['/reports/books-health']);
    expect(activeFor('/reports/ask-books')).toEqual(['/reports/ask-books']);
    expect(activeFor('/reports/gst-hst-return')).toEqual(['/reports/gst-hst-return']);
    expect(activeFor('/reports/consolidated')).toEqual(['/reports/consolidated']);
  });

  test('/reports/profit-loss (no dedicated sidebar entry) highlights Reports', () => {
    expect(activeFor('/reports/profit-loss')).toEqual(['/reports']);
  });

  test('/settings/tax highlights only Tax Setup, never Company Settings', () => {
    expect(activeFor('/settings/tax')).toEqual(['/settings/tax']);
    expect(activeFor('/settings')).toEqual(['/settings']);
  });
});

describe('Dashboard metrics consistency & UTC month formatting', () => {
  test('formatMonthLabelUtc produces exact calendar month names independent of local timezone', () => {
    expect(formatMonthLabelUtc('2026-01')).toBe('Jan');
    expect(formatMonthLabelUtc('2026-06')).toBe('Jun');
    expect(formatMonthLabelUtc('2026-12')).toBe('Dec');
  });

  test('buildMonthlyIncomeExpenseSeries includes posted GL journal expenses and unposted bank rows', () => {
    const series = buildMonthlyIncomeExpenseSeries(
      2026,
      [
        // Journal / bill expense in March ($18,395 debit to expense account)
        { entryDate: '2026-03-15T00:00:00.000Z', accountType: 'expense', debit: 18395, credit: 0 },
        // Invoice revenue in March ($226 credit to income account)
        { entryDate: '2026-03-20T00:00:00.000Z', accountType: 'income', debit: 0, credit: 226 },
      ],
      [
        // Unposted bank expense in April
        { date: '2026-04-02T00:00:00.000Z', amount: -450.25, categoryType: 'expense' },
      ],
    );

    expect(series).toHaveLength(12);
    expect(series[0].month).toBe('Jan');
    expect(series[2]).toEqual({ month: 'Mar', income: 226, expenses: 18395 });
    expect(series[3]).toEqual({ month: 'Apr', income: 0, expenses: 450.25 });
  });

  test('summarizeUnpostedTransactions partitions by category type with sign fallback', () => {
    const summary = summarizeUnpostedTransactions([
      { amount: 1200, categoryType: 'income' },
      { amount: -350, categoryType: 'expense' },
      { amount: 500, categoryType: null },
      { amount: -125.5, categoryType: null },
    ]);
    expect(summary).toEqual({ revenue: 1700, expenses: 475.5 });
  });

  test('computePercentDelta handles zero and negative prior baselines cleanly', () => {
    expect(computePercentDelta(100, 0)).toBeNull();
    expect(computePercentDelta(150, 100)).toBe(50);
    expect(computePercentDelta(-100, -200)).toBe(50);
  });

  test('moneySigned preserves negative sign for net losses', () => {
    expect(moneySigned(-18169)).toBe('−$18,169.00');
    expect(moneySigned(18169)).toBe('$18,169.00');
  });
});

describe('UI design-system & copy regressions (PR 3D)', () => {
  const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

  test('Alert and Badge info variants use --info semantic tokens instead of crimson --primary-soft', () => {
    const alertSrc = read('src/components/ui/Alert.tsx');
    const badgeSrc = read('src/components/ui/Badge.tsx');
    expect(alertSrc).toContain('bg-[var(--info-soft)]');
    expect(alertSrc).not.toContain("variant === 'info'    && 'bg-[var(--primary-soft)]");
    expect(badgeSrc).toContain('bg-[var(--info-soft)]');
  });

  test('Dashboard renders Net Income with moneySigned', () => {
    const dashSrc = read('src/app/dashboard/page.tsx');
    expect(dashSrc).toContain('moneySigned(d.kpis.netIncome)');
  });

  test('Banking page no longer claims there is no live Canadian bank feed and renders Reconciled green', () => {
    const bankingSrc = read('src/app/banking/page.tsx');
    expect(bankingSrc).not.toContain('There is no live feed from Canadian banks');
    expect(bankingSrc).toContain('<Badge variant="paid">Reconciled</Badge>');
  });
});
