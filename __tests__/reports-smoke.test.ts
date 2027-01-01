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

  test('NO use-client file anywhere in src/ transitively imports src/lib/db.ts at runtime', () => {
    const srcDir = path.join(root, 'src');
    const allFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name)) allFiles.push(full);
      }
    };
    walk(srcDir);

    const rel = (p: string) => path.relative(root, p).replace(/\\/g, '/');
    const clientFiles = new Set<string>();
    const runtimeImports = new Map<string, string[]>();

    for (const file of allFiles) {
      const text = fs.readFileSync(file, 'utf8');
      const r = rel(file);
      if (/^\s*['"]use client['"]/.test(text)) clientFiles.add(r);
      const deps: string[] = [];
      for (const line of text.split('\n')) {
        if (/^\s*import\s+type\b/.test(line)) continue;
        const m = /from\s+['"]([^'"]+)['"]/.exec(line);
        if (!m) continue;
        const spec = m[1];
        let base: string | null = null;
        if (spec.startsWith('@/')) base = path.join(srcDir, spec.slice(2));
        else if (spec.startsWith('.')) base = path.resolve(path.dirname(file), spec);
        if (!base) continue;
        for (const cand of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]) {
          if (fs.existsSync(cand)) {
            deps.push(rel(cand));
            break;
          }
        }
      }
      runtimeImports.set(r, deps);
    }

    const leaks: string[] = [];
    for (const cf of Array.from(clientFiles).sort()) {
      const queue: Array<[string, string[]]> = [[cf, [cf]]];
      const seen = new Set<string>([cf]);
      while (queue.length > 0) {
        const [cur, chain] = queue.shift()!;
        if (cur === 'src/lib/db.ts') {
          leaks.push(chain.join(' -> '));
          break;
        }
        for (const nxt of runtimeImports.get(cur) ?? []) {
          if (!seen.has(nxt)) {
            seen.add(nxt);
            queue.push([nxt, [...chain, nxt]]);
          }
        }
      }
    }

    expect(leaks).toEqual([]);
  });

  test('src/app/global-error.tsx exists and report-format.ts has zero imports', () => {
    const globalErr = fs.readFileSync(path.join(root, 'src/app/global-error.tsx'), 'utf8');
    expect(globalErr).toContain('Try again');
    const reportFormat = fs.readFileSync(path.join(root, 'src/lib/report-format.ts'), 'utf8');
    expect(reportFormat).not.toMatch(/^\s*import\s+/m);
  });
});
