import fs from 'node:fs';
import path from 'node:path';
import { normalizePayeeName } from '@/lib/ai/payee-normalize';
import { computeCalibrationMetrics } from '@/lib/ai/calibration';
import { findExactSubsets } from '@/lib/recon/subset-solver';
import { proposeMatches, pairingKeyFor } from '@/lib/recon/engine';
import type { OpenDocument } from '@/lib/banking/matching';

describe('RND-2026-003: Payee descriptor-noise normalization & calibration', () => {
  test('strips trailing reference marker + numeric/alphanumeric identifier pairs', () => {
    expect(normalizePayeeName('ADOBE *CREATIVE CLOUD INV 200')).toBe('ADOBE CREATIVE CLOUD');
    expect(normalizePayeeName('ADOBE *CREATIVE CLOUD #200')).toBe('ADOBE CREATIVE CLOUD');
    expect(normalizePayeeName('STRIPE PAYOUT REF A9283')).toBe('STRIPE PAYOUT');
    expect(normalizePayeeName('AMAZON ORDER 114-9283')).toBe('AMAZON');
    expect(normalizePayeeName('UBER *TRIP 8K29L4')).toBe('UBER TRIP');
  });

  test('does NOT strip legitimate merchant words when not followed by a reference code', () => {
    expect(normalizePayeeName('FIRST ORDER BAKERY')).toBe('FIRST ORDER BAKERY');
    expect(normalizePayeeName('INVOICE NINJA')).toBe('INVOICE NINJA');
    expect(normalizePayeeName('ACME INC')).toBe('ACME');
  });

  test('computeCalibrationMetrics returns exact Brier score and ECE', () => {
    const perfect = computeCalibrationMetrics([
      { confidence: 1, correct: true },
      { confidence: 0, correct: false },
    ]);
    expect(perfect.brierScore).toBe(0);
    expect(perfect.expectedCalibrationError).toBe(0);

    const mixed = computeCalibrationMetrics([
      { confidence: 0.9, correct: true },
      { confidence: 0.9, correct: false },
    ]);
    // Brier = ((0.9-1)^2 + (0.9-0)^2) / 2 = (0.01 + 0.81)/2 = 0.41
    expect(mixed.brierScore).toBe(0.41);
    // Single bin [0.9, 1.0]: avgConf = 0.9, acc = 0.5 → gap = 0.4
    expect(mixed.expectedCalibrationError).toBe(0.4);
  });
});

describe('RND-2026-004: Bounded 2–4 document subset-sum reconciliation solver', () => {
  test('finds 4-way exact split to the cent and rejects off-by-one-cent targets', () => {
    const items = [
      { item: 'A', cents: 84050 },
      { item: 'B', cents: 41025 },
      { item: 'C', cents: 31575 },
      { item: 'D', cents: 64500 },
      { item: 'E', cents: 99900 },
    ];
    const hit = findExactSubsets(items, 221150, { minSize: 2, maxSize: 4 });
    expect(hit.matches).toHaveLength(1);
    expect(hit.matches[0].sort()).toEqual(['A', 'B', 'C', 'D']);

    const offByOneCent = findExactSubsets(items, 221151, { minSize: 2, maxSize: 4 });
    expect(offByOneCent.matches).toHaveLength(0);
  });

  test('terminates cleanly within maxNodes budget on adversarial identical-amount pool', () => {
    const adversarial = Array.from({ length: 60 }, (_, i) => ({ item: `doc-${i}`, cents: 1000 }));
    const res = findExactSubsets(adversarial, 4000, {
      minSize: 2,
      maxSize: 4,
      maxMatches: 10,
      maxNodes: 2_000,
    });
    expect(res.matches).toHaveLength(10);
    expect(res.nodesVisited).toBeLessThanOrEqual(2_001);
  });

  test('proposeMatches resolves 3-way split on 45-invoice ledger and suppresses rejected singles', () => {
    const docs: OpenDocument[] = [
      ...Array.from({ length: 42 }, (_, idx) => ({
        type: 'invoice' as const,
        id: `bg-${idx}`,
        ref: `INV-BG-${idx}`,
        contactId: 'c-other',
        contactName: 'Other Co',
        total: 100 + idx * 17.13,
        outstanding: Math.round((100 + idx * 17.13) * 100) / 100,
        dueDate: `2026-04-${String((idx % 28) + 1).padStart(2, '0')}`,
      })),
      { type: 'invoice', id: 'lg-1', ref: 'INV-LG1', contactId: 'c-acme', contactName: 'Acme Logistics', total: 711.23, outstanding: 711.23, dueDate: '2026-06-27' },
      { type: 'invoice', id: 'lg-2', ref: 'INV-LG2', contactId: 'c-acme', contactName: 'Acme Logistics', total: 689.19, outstanding: 689.19, dueDate: '2026-06-28' },
      { type: 'invoice', id: 'lg-3', ref: 'INV-LG3', contactId: 'c-acme', contactName: 'Acme Logistics', total: 533.35, outstanding: 533.35, dueDate: '2026-06-29' },
    ];

    const proposals = proposeMatches({
      row: {
        id: 'tx-lg',
        date: '2026-06-29',
        description: 'EFT ACME LOGISTICS',
        amount: 1933.77,
        payeeGuess: 'Acme Logistics',
        reference: null,
      },
      docs,
      entries: [],
      contacts: [{ id: 'c-acme', name: 'Acme Logistics', companyName: 'Acme Logistics' }],
      payeeKey: 'ACME LOGISTICS',
      payeeDisplay: 'Acme Logistics',
      memory: new Map(),
      rejectedSingles: new Set(),
      rejectedSplits: new Set(),
    });

    expect(proposals[0]?.kind).toBe('split');
    expect(proposals[0]?.targets.map((t) => t.id).sort()).toEqual(['lg-1', 'lg-2', 'lg-3']);

    // Rejecting lg-1 suppresses the split cleanly
    const afterReject = proposeMatches({
      row: {
        id: 'tx-lg',
        date: '2026-06-29',
        description: 'EFT ACME LOGISTICS',
        amount: 1933.77,
        payeeGuess: 'Acme Logistics',
        reference: null,
      },
      docs,
      entries: [],
      contacts: [{ id: 'c-acme', name: 'Acme Logistics', companyName: 'Acme Logistics' }],
      payeeKey: 'ACME LOGISTICS',
      payeeDisplay: 'Acme Logistics',
      memory: new Map(),
      rejectedSingles: new Set([pairingKeyFor('invoice', 'lg-1')]),
      rejectedSplits: new Set(),
    });
    expect(afterReject.some((p) => p.targets.some((t) => t.id === 'lg-1'))).toBe(false);
  });
});

describe('Sidebar heading prominence regression', () => {
  test('rail-section-label uses larger --text-base size and bright --side-heading token', () => {
    const css = fs.readFileSync(path.join(process.cwd(), 'src/styles/globals.css'), 'utf8');
    const tokens = fs.readFileSync(path.join(process.cwd(), 'src/styles/tokens.css'), 'utf8');
    expect(css).toContain('font-size: var(--text-base); font-weight: 700;');
    expect(css).toContain('color: var(--side-heading);');
    expect(tokens).toContain('--side-heading:');
  });
});
