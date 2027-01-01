import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

describe('P1-5 — COA counts & equity label, Journal search/export/void, AppShell flicker guard & Settings warnings', () => {
  test('COA summary cards count all accounts (including sub-accounts) and label Equity as incl. current earnings', () => {
    const src = read('src/app/chart-of-accounts/page.tsx');
    expect(src).toContain('allInType.length');
    expect(src).toContain('(incl. current earnings)');
    expect(src).not.toContain('grouped[type]?.filter(a => !a.parentCode).length');
  });

  test('Journal API & UI support search, sourceType, from/to dates, CSV export, UTC dates, and in-app Void modal', () => {
    const apiSrc = read('src/app/api/journal/route.ts');
    expect(apiSrc).toContain("searchParams.get('search')");
    expect(apiSrc).toContain("searchParams.get('sourceType')");
    expect(apiSrc).toContain("searchParams.get('from')");
    expect(apiSrc).toContain("searchParams.get('to')");

    const uiSrc = read('src/app/journal/page.tsx');
    expect(uiSrc).toContain('Export CSV');
    expect(uiSrc).toContain('formatUtcDate');
    expect(uiSrc).toContain('journal-void-modal-title');
    expect(uiSrc).toContain('journal-delete-all-title');
    expect(uiSrc).not.toContain('window.confirm(');
    expect(uiSrc).not.toContain('window.prompt(');
  });

  test('AppShell reads active company cookie on initial mount to avoid wrong-company flicker', () => {
    const src = read('src/components/shell/AppShell.tsx');
    expect(src).toContain("const cookieId = getCookie('lp-active-company-id');");
    expect(src).toContain("const cookieName = getCookie('lp-active-company-name');");
  });

  test('Company Settings warns when CRA BN, GST/HST RT number, or Fiscal Year Start is missing', () => {
    const src = read('src/app/settings/page.tsx');
    expect(src).toContain('Tax &amp; CRA setup incomplete:');
    expect(src).toContain('/settings/tax');
  });
});
