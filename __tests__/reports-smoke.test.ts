import fs from 'fs';
import path from 'path';
import { readReportDateParam, syncReportDateParams } from '@/lib/report-date';

describe('P0-1 — Report error boundaries, URL safety & route smoke guards', () => {
  const root = path.resolve(__dirname, '..');

  test('report-date URL helpers never throw in non-browser or restricted history environments', () => {
    expect(() => readReportDateParam('asOf')).not.toThrow();
    expect(() => syncReportDateParams({ asOf: '2026-12-31' })).not.toThrow();
    expect(readReportDateParam('asOf')).toBeNull();
  });

  test('report-date URL helpers swallow history.replaceState SecurityError without crashing', () => {
    const originalWindow = (globalThis as any).window;
    try {
      (globalThis as any).window = {
        location: { href: 'https://ledgerpro.nexvarlab.com/reports/trial-balance', search: '?asOf=2026-12-31' },
        history: {
          state: null,
          replaceState: () => {
            throw new Error('SecurityError: replaceState blocked');
          },
        },
      };
      expect(readReportDateParam('asOf')).toBe('2026-12-31');
      expect(() => syncReportDateParams({ asOf: '2026-11-30' })).not.toThrow();
    } finally {
      (globalThis as any).window = originalWindow;
    }
  });

  test('segment error boundaries exist for /reports and root app', () => {
    const reportsError = fs.readFileSync(path.join(root, 'src/app/reports/error.tsx'), 'utf8');
    const rootError = fs.readFileSync(path.join(root, 'src/app/error.tsx'), 'utf8');
    expect(reportsError).toContain('AppShell');
    expect(reportsError).toContain('Try again');
    expect(reportsError).toContain('/reports');
    expect(rootError).toContain('Try again');
    expect(rootError).toContain('/dashboard');
  });

  test('Trial Balance, Profit & Loss, and Balance Sheet validate API sections and guard date formatting', () => {
    const tb = fs.readFileSync(path.join(root, 'src/app/reports/trial-balance/page.tsx'), 'utf8');
    const pl = fs.readFileSync(path.join(root, 'src/app/reports/profit-loss/page.tsx'), 'utf8');
    const bs = fs.readFileSync(path.join(root, 'src/app/reports/balance-sheet/page.tsx'), 'utf8');

    expect(tb).toContain('json?.data?.sections');
    expect(tb).toContain('Number.isNaN(genAtDate.getTime())');

    expect(pl).toContain('json?.data?.sections?.income');
    expect(pl).toContain('Number.isNaN(genAtDate.getTime())');
    expect(pl).toContain('Number.isFinite(data.sections.grossProfit.marginPct)');
    expect(pl).toContain('Number.isFinite(data.sections.netIncome.marginPct)');

    expect(bs).toContain('json?.data?.sections?.assets');
    expect(bs).toContain('Number.isNaN(genAtDate.getTime())');
  });
});
