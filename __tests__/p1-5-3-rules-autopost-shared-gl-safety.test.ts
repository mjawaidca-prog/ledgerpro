/**
 * P1.5-3 regression tests:
 * 1. Shared GL detection & unique-GL balance summing for 2 accounts and 3+ accounts
 *    (prevents duplicate Cash totals on Dashboard and surfaces Shared GL warnings).
 * 2. Sequential dedicated-GL code allocation for 2 and 3+ accounts sharing a GL.
 * 3. Contract checks: auto-post warning banner + review modal on /banking/rules,
 *    Shared GL badge on Dashboard, and explicit confirmation checkbox in Separate GL modal.
 */
import fs from 'node:fs';
import path from 'node:path';
import { countAccountsByGlCode, sumUniqueGlBalances } from '@/lib/accounts';
import { nextDedicatedGlCode } from '@/lib/banking/dedicated-gl';

describe('P1.5-3: Shared GL balance clarity (2 and 3+ accounts)', () => {
  it('detects shared GL across 2 bank accounts and sums Cash once without duplicating', () => {
    const accounts = [
      { id: 'a1', glAccountCode: '1010' },
      { id: 'a2', glAccountCode: '1010' },
    ];
    const balances = { a1: 20721.38, a2: 20721.38 };
    const counts = countAccountsByGlCode(accounts);
    expect(counts['1010']).toBe(2);
    expect(sumUniqueGlBalances(accounts, balances)).toBe(20721.38);
  });

  it('detects shared GL across 3+ accounts and allocates sequential child codes 1011, 1012', () => {
    const accounts = [
      { id: 'a1', glAccountCode: '1010' },
      { id: 'a2', glAccountCode: '1010' },
      { id: 'a3', glAccountCode: '1010' },
    ];
    const balances = { a1: -7808.17, a2: -7808.17, a3: -7808.17 };
    expect(countAccountsByGlCode(accounts)['1010']).toBe(3);
    expect(sumUniqueGlBalances(accounts, balances)).toBe(-7808.17);

    const existing = ['1010', '1200', '2000'];
    const first = nextDedicatedGlCode('1010', existing);
    expect(first).toBe('1011');
    const second = nextDedicatedGlCode('1010', [...existing, first]);
    expect(second).toBe('1012');
  });
});

describe('P1.5-3: UI safety contracts (auto-post banner, Dashboard Shared GL, Separate GL confirmation)', () => {
  const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

  it('shows auto-post safety banner and review/disable modal on /banking/rules', () => {
    const src = read('src/app/banking/rules/page.tsx');
    expect(src).toContain('Auto-post safety review');
    expect(src).toContain('confirmDisableAllAutoPost');
    expect(src).toContain('disable-autopost-modal-title');
    expect(src).toContain('autoPost: false');
  });

  it('exposes sharedGlCount on Dashboard API and renders Shared GL warning badge on Dashboard cards', () => {
    const api = read('src/app/api/dashboard/route.ts');
    const ui = read('src/app/dashboard/page.tsx');
    expect(api).toContain('countAccountsByGlCode');
    expect(api).toContain('sharedGlCount');
    expect(ui).toContain('Shared GL');
  });

  it('requires explicit scope confirmation checkbox before Separate GL execution and returns audit/undo guidance', () => {
    const ui = read('src/app/banking/page.tsx');
    const api = read('src/app/api/accounts/[id]/assign-dedicated-gl/route.ts');
    expect(ui).toContain('separate-gl-confirm-checkbox');
    expect(ui).toContain('!separateGlModal.confirmed');
    expect(api).toContain('auditAction');
    expect(api).toContain('undoGuidance');
  });
});
