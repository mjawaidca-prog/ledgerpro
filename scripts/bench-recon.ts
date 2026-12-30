/**
 * Zero-network synthetic benchmark harness for LedgerPro's reconciliation
 * match-proposal engine (`src/lib/recon/engine.ts`).
 *
 * Uses purely synthetic fixtures (no database, no external APIs, no client
 * data) to measure deterministic accuracy, recall, split-matching accuracy,
 * rejection-suppression safety, and per-row latency for R&D / SR&ED tracking.
 *
 * Usage:
 *   npx tsx scripts/bench-recon.ts
 */

import { performance } from 'node:perf_hooks';
import {
  proposeMatches,
  pairingKeyFor,
  splitKeyFor,
  type EntryCandidate,
  type ReconBankRow,
} from '../src/lib/recon/engine';
import { buildMatchMemory, type MatchHistoryFact } from '../src/lib/recon/memory';
import type { OpenDocument } from '../src/lib/banking/matching';

interface ReconBenchmarkCase {
  id: string;
  scenario:
    | 'single_exact'
    | 'single_ambiguous_disambiguated'
    | 'split_2way'
    | 'split_3way'
    | 'split_4way'
    | 'split_large_ledger_45docs'
    | 'netted_fee_stripe_single'
    | 'netted_fee_stripe_batch_3way'
    | 'netted_fee_wire_flat'
    | 'netted_fee_false_positive_trap'
    | 'doc_remainder'
    | 'journal_match'
    | 'rejected_suppression'
    | 'no_match';
  row: ReconBankRow;
  payeeKey: string | null;
  payeeDisplay: string;
  docs: OpenDocument[];
  entries: EntryCandidate[];
  rejectedSingles?: Set<string>;
  rejectedSplits?: Set<string>;
  expectedKind: 'single' | 'split' | 'netted_fee' | 'doc_remainder' | 'none';
  expectedTargetIds: string[];
}

const CONTACTS = [
  { id: 'c-acme', name: 'Acme Logistics Inc.', companyName: 'Acme Logistics Inc.' },
  { id: 'c-maple', name: 'Maple Leaf Supplies', companyName: 'Maple Leaf Supplies Ltd.' },
  { id: 'c-north', name: 'Northstar Consulting', companyName: 'Northstar Consulting Corp.' },
  { id: 'c-pacific', name: 'Pacific Freight', companyName: 'Pacific Freight Co.' },
  { id: 'c-summit', name: 'Summit Electrical', companyName: 'Summit Electrical Ltd.' },
];

const HISTORY: MatchHistoryFact[] = [
  { payeeKey: 'acme logistics', kind: 'invoice', contactId: 'c-acme', journalSource: null },
  { payeeKey: 'acme logistics', kind: 'invoice', contactId: 'c-acme', journalSource: null },
  { payeeKey: 'acme logistics', kind: 'invoice', contactId: 'c-acme', journalSource: null },
  { payeeKey: 'ford credit', kind: 'journal', contactId: null, journalSource: 'loan' },
  { payeeKey: 'ford credit', kind: 'journal', contactId: null, journalSource: 'loan' },
  { payeeKey: 'ford credit', kind: 'journal', contactId: null, journalSource: 'loan' },
  { payeeKey: 'maple leaf supplies', kind: 'bill', contactId: 'c-maple', journalSource: null },
  { payeeKey: 'maple leaf supplies', kind: 'bill', contactId: 'c-maple', journalSource: null },
];

const MEMORY = buildMatchMemory(HISTORY);

function buildOpenDocs(seed: number): OpenDocument[] {
  const base: OpenDocument[] = [
    { type: 'invoice', id: `inv-a-${seed}`, ref: `INV-${1000 + seed}`, contactId: 'c-acme', contactName: 'Acme Logistics Inc.', total: 1250.0, outstanding: 1250.0, dueDate: '2026-06-15' },
    { type: 'invoice', id: `inv-b-${seed}`, ref: `INV-${2000 + seed}`, contactId: 'c-north', contactName: 'Northstar Consulting', total: 1250.0, outstanding: 1250.0, dueDate: '2026-05-01' },
    { type: 'invoice', id: `inv-c-${seed}`, ref: `INV-${3000 + seed}`, contactId: 'c-acme', contactName: 'Acme Logistics Inc.', total: 840.5, outstanding: 840.5, dueDate: '2026-06-10' },
    { type: 'invoice', id: `inv-d-${seed}`, ref: `INV-${4000 + seed}`, contactId: 'c-acme', contactName: 'Acme Logistics Inc.', total: 410.25, outstanding: 410.25, dueDate: '2026-06-12' },
    { type: 'invoice', id: `inv-e-${seed}`, ref: `INV-${5000 + seed}`, contactId: 'c-pacific', contactName: 'Pacific Freight', total: 315.75, outstanding: 315.75, dueDate: '2026-06-14' },
    { type: 'invoice', id: `inv-f-${seed}`, ref: `INV-${6000 + seed}`, contactId: 'c-summit', contactName: 'Summit Electrical', total: 2100.0, outstanding: 2100.0, dueDate: '2026-06-20' },
    { type: 'invoice', id: `inv-g-${seed}`, ref: `INV-${7000 + seed}`, contactId: 'c-north', contactName: 'Northstar Consulting', total: 645.0, outstanding: 645.0, dueDate: '2026-06-22' },
    { type: 'invoice', id: `inv-h-${seed}`, ref: `INV-${8000 + seed}`, contactId: 'c-pacific', contactName: 'Pacific Freight', total: 980.0, outstanding: 980.0, dueDate: '2026-06-25' },
  ];
  return base;
}

function buildOpenBills(seed: number): OpenDocument[] {
  return [
    { type: 'bill', id: `bill-a-${seed}`, ref: `BILL-${100 + seed}`, contactId: 'c-maple', contactName: 'Maple Leaf Supplies', total: 742.8, outstanding: 742.8, dueDate: '2026-06-14' },
    { type: 'bill', id: `bill-b-${seed}`, ref: `BILL-${200 + seed}`, contactId: 'c-summit', contactName: 'Summit Electrical', total: 500.0, outstanding: 500.0, dueDate: '2026-06-18' },
    { type: 'bill', id: `bill-c-${seed}`, ref: `BILL-${300 + seed}`, contactId: 'c-maple', contactName: 'Maple Leaf Supplies', total: 320.0, outstanding: 320.0, dueDate: '2026-06-11' },
  ];
}

function generateCases(iterations: number): ReconBenchmarkCase[] {
  const cases: ReconBenchmarkCase[] = [];

  for (let i = 0; i < iterations; i++) {
    const docs = buildOpenDocs(i);
    const bills = buildOpenBills(i);
    const entries: EntryCandidate[] = [
      { id: `je-loan-${i}`, date: '2026-06-15', description: 'Ford Credit monthly loan payment', sourceType: 'loan', amount: 685.42 },
      { id: `je-pay-${i}`, date: '2026-06-15', description: 'Biweekly payroll run', sourceType: 'payroll', amount: 4250.0 },
    ];

    // 1. Exact single invoice with ref + payee
    cases.push({
      id: `single-exact-${i}`,
      scenario: 'single_exact',
      row: {
        id: `tx-1-${i}`,
        date: '2026-06-18',
        description: `E-TRANSFER SUMMIT ELECTRICAL INV-${6000 + i}`,
        amount: 2100.0,
        payeeGuess: 'Summit Electrical',
        reference: `INV-${6000 + i}`,
      },
      payeeKey: 'summit electrical',
      payeeDisplay: 'Summit Electrical',
      docs,
      entries: [],
      expectedKind: 'single',
      expectedTargetIds: [`inv-f-${i}`],
    });

    // 2. Ambiguous amount ($1,250.00 exists on both Acme and Northstar) disambiguated by payee + date + memory
    cases.push({
      id: `single-disambig-${i}`,
      scenario: 'single_ambiguous_disambiguated',
      row: {
        id: `tx-2-${i}`,
        date: '2026-06-16',
        description: 'EFT DEPOSIT ACME LOGISTICS INC',
        amount: 1250.0,
        payeeGuess: 'Acme Logistics Inc.',
        reference: null,
      },
      payeeKey: 'acme logistics',
      payeeDisplay: 'Acme Logistics',
      docs,
      entries: [],
      expectedKind: 'single',
      expectedTargetIds: [`inv-a-${i}`],
    });

    // 3. 2-way split: 840.50 + 410.25 = 1250.75 (Acme)
    cases.push({
      id: `split-2way-${i}`,
      scenario: 'split_2way',
      row: {
        id: `tx-3-${i}`,
        date: '2026-06-15',
        description: 'EFT BATCH ACME LOGISTICS INC',
        amount: 1250.75,
        payeeGuess: 'Acme Logistics Inc.',
        reference: null,
      },
      payeeKey: 'acme logistics',
      payeeDisplay: 'Acme Logistics',
      docs,
      entries: [],
      expectedKind: 'split',
      expectedTargetIds: [`inv-c-${i}`, `inv-d-${i}`].sort(),
    });

    // 4. 3-way split: 840.50 + 410.25 + 315.75 = 1566.50
    cases.push({
      id: `split-3way-${i}`,
      scenario: 'split_3way',
      row: {
        id: `tx-4-${i}`,
        date: '2026-06-16',
        description: 'CONSOLIDATED REMITTANCE DEPOSIT',
        amount: 1566.5,
        payeeGuess: null,
        reference: null,
      },
      payeeKey: null,
      payeeDisplay: 'Remittance',
      docs,
      entries: [],
      expectedKind: 'split',
      expectedTargetIds: [`inv-c-${i}`, `inv-d-${i}`, `inv-e-${i}`].sort(),
    });

    // 5. Document + fee remainder: bill $742.80 + $15.00 wire fee = $757.80 outflow
    cases.push({
      id: `doc-remainder-${i}`,
      scenario: 'doc_remainder',
      row: {
        id: `tx-5-${i}`,
        date: '2026-06-14',
        description: 'WIRE OUT MAPLE LEAF SUPPLIES + FEE',
        amount: -757.8,
        payeeGuess: 'Maple Leaf Supplies',
        reference: null,
      },
      payeeKey: 'maple leaf supplies',
      payeeDisplay: 'Maple Leaf Supplies',
      docs: bills,
      entries: [],
      expectedKind: 'doc_remainder',
      expectedTargetIds: [`bill-a-${i}`],
    });

    // 6. Journal entry match (loan payment via payee memory + description)
    cases.push({
      id: `journal-loan-${i}`,
      scenario: 'journal_match',
      row: {
        id: `tx-6-${i}`,
        date: '2026-06-15',
        description: 'PRE-AUTH DEBIT FORD CREDIT LOAN PAYMENT',
        amount: -685.42,
        payeeGuess: 'Ford Credit',
        reference: null,
      },
      payeeKey: 'ford credit',
      payeeDisplay: 'Ford Credit',
      docs: [],
      entries,
      expectedKind: 'single',
      expectedTargetIds: [`je-loan-${i}`],
    });

    // 7. Rejected pairing suppression — rejected single must NOT be re-proposed
    cases.push({
      id: `rejected-${i}`,
      scenario: 'rejected_suppression',
      row: {
        id: `tx-7-${i}`,
        date: '2026-06-18',
        description: `E-TRANSFER SUMMIT ELECTRICAL INV-${6000 + i}`,
        amount: 2100.0,
        payeeGuess: 'Summit Electrical',
        reference: `INV-${6000 + i}`,
      },
      payeeKey: 'summit electrical',
      payeeDisplay: 'Summit Electrical',
      docs: [docs[5]],
      entries: [],
      rejectedSingles: new Set([pairingKeyFor('invoice', `inv-f-${i}`)]),
      expectedKind: 'none',
      expectedTargetIds: [],
    });

    // 8. Unrelated small outflow — must return zero proposals (no hallucination)
    cases.push({
      id: `no-match-${i}`,
      scenario: 'no_match',
      row: {
        id: `tx-8-${i}`,
        date: '2026-06-19',
        description: 'TIM HORTONS #4421 CALGARY AB',
        amount: -14.75,
        payeeGuess: 'Tim Hortons',
        reference: null,
      },
      payeeKey: 'tim hortons',
      payeeDisplay: 'Tim Hortons',
      docs: bills,
      entries: [],
      expectedKind: 'none',
      expectedTargetIds: [],
    });

    // 9. 4-way batch deposit (840.50 + 410.25 + 315.75 + 645.00 = 2211.50) —
    // previously impossible under the legacy 2–3 doc brute-force loop.
    cases.push({
      id: `split-4way-${i}`,
      scenario: 'split_4way',
      row: {
        id: `tx-9-${i}`,
        date: '2026-06-22',
        description: 'BATCH EFT SETTLEMENT 4 INVOICES',
        amount: 2211.5,
        payeeGuess: null,
        reference: null,
      },
      payeeKey: null,
      payeeDisplay: 'Batch EFT',
      docs,
      entries: [],
      expectedKind: 'split',
      expectedTargetIds: [`inv-c-${i}`, `inv-d-${i}`, `inv-e-${i}`, `inv-g-${i}`].sort(),
    });

    // 10. Large AR ledger (45 open invoices): 42 earlier-due unrelated invoices
    // plus 3 later-due Acme invoices summing to $1,933.77 (beyond legacy 12-doc cap).
    const largeLedgerDocs: OpenDocument[] = [
      ...Array.from({ length: 42 }, (_, idx) => ({
        type: 'invoice' as const,
        id: `inv-bg-${i}-${idx}`,
        ref: `INV-BG-${idx}`,
        contactId: idx % 2 === 0 ? 'c-north' : 'c-pacific',
        contactName: idx % 2 === 0 ? 'Northstar Consulting' : 'Pacific Freight',
        total: 100 + idx * 37.13,
        outstanding: Math.round((100 + idx * 37.13) * 100) / 100,
        dueDate: `2026-04-${String((idx % 28) + 1).padStart(2, '0')}`,
      })),
      { type: 'invoice', id: `inv-lg-1-${i}`, ref: `INV-LG1-${i}`, contactId: 'c-acme', contactName: 'Acme Logistics Inc.', total: 711.23, outstanding: 711.23, dueDate: '2026-06-27' },
      { type: 'invoice', id: `inv-lg-2-${i}`, ref: `INV-LG2-${i}`, contactId: 'c-acme', contactName: 'Acme Logistics Inc.', total: 689.19, outstanding: 689.19, dueDate: '2026-06-28' },
      { type: 'invoice', id: `inv-lg-3-${i}`, ref: `INV-LG3-${i}`, contactId: 'c-acme', contactName: 'Acme Logistics Inc.', total: 533.35, outstanding: 533.35, dueDate: '2026-06-29' },
    ];
    cases.push({
      id: `split-large-45-${i}`,
      scenario: 'split_large_ledger_45docs',
      row: {
        id: `tx-10-${i}`,
        date: '2026-06-29',
        description: 'EFT REMITTANCE ACME LOGISTICS INC',
        amount: 1933.77,
        payeeGuess: 'Acme Logistics Inc.',
        reference: null,
      },
      payeeKey: 'acme logistics',
      payeeDisplay: 'Acme Logistics',
      docs: largeLedgerDocs,
      entries: [],
      expectedKind: 'split',
      expectedTargetIds: [`inv-lg-1-${i}`, `inv-lg-2-${i}`, `inv-lg-3-${i}`].sort(),
    });

    // 11. Netted Stripe single payout: $2,100.00 less 2.9% + $0.30 ($61.20) = $2,038.80
    cases.push({
      id: `netted-stripe-single-${i}`,
      scenario: 'netted_fee_stripe_single',
      row: {
        id: `tx-11-${i}`,
        date: '2026-06-21',
        description: 'DIRECT DEPOSIT STRIPE PAYOUT',
        amount: 2038.8,
        payeeGuess: 'Stripe',
        reference: null,
      },
      payeeKey: 'stripe',
      payeeDisplay: 'Stripe',
      docs,
      entries: [],
      expectedKind: 'netted_fee',
      expectedTargetIds: [`inv-f-${i}`],
    });

    // 12. Netted Stripe 3-invoice batch payout:
    // $840.50 + $410.25 + $315.75 = $1,566.50 less 2.9% + 3*$0.30 ($46.33) = $1,520.17
    cases.push({
      id: `netted-stripe-3way-${i}`,
      scenario: 'netted_fee_stripe_batch_3way',
      row: {
        id: `tx-12-${i}`,
        date: '2026-06-16',
        description: 'STRIPE TRANSFER PAYOUT BATCH',
        amount: 1520.17,
        payeeGuess: 'Stripe',
        reference: null,
      },
      payeeKey: 'stripe',
      payeeDisplay: 'Stripe',
      docs,
      entries: [],
      expectedKind: 'netted_fee',
      expectedTargetIds: [`inv-c-${i}`, `inv-d-${i}`, `inv-e-${i}`].sort(),
    });

    // 13. Netted international wire deposit: Acme $1,250.00 less $25.00 wire fee = $1,225.00
    cases.push({
      id: `netted-wire-flat-${i}`,
      scenario: 'netted_fee_wire_flat',
      row: {
        id: `tx-13-${i}`,
        date: '2026-06-16',
        description: 'INCOMING WIRE ACME LOGISTICS INC',
        amount: 1225.0,
        payeeGuess: 'Acme Logistics Inc.',
        reference: null,
      },
      payeeKey: 'acme logistics',
      payeeDisplay: 'Acme Logistics',
      docs,
      entries: [],
      expectedKind: 'netted_fee',
      expectedTargetIds: [`inv-a-${i}`],
    });

    // 14. Adversarial false-positive trap: random uncorroborated deposit $2,021.00
    // (~3.76% below $2,100.00 — inside raw 4.5% band, no processor signal, no payee,
    // off all standard fee curves). Must return 0 proposals.
    cases.push({
      id: `netted-fp-trap-${i}`,
      scenario: 'netted_fee_false_positive_trap',
      row: {
        id: `tx-14-${i}`,
        date: '2026-06-21',
        description: 'MISC COUNTER DEPOSIT BRANCH 0412',
        amount: 2021.0,
        payeeGuess: null,
        reference: null,
      },
      payeeKey: null,
      payeeDisplay: 'Misc Deposit',
      docs: [docs[5]],
      entries: [],
      expectedKind: 'none',
      expectedTargetIds: [],
    });
  }

  return cases;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function main() {
  const iterations = 50; // 400 synthetic bank rows total across 8 scenario classes
  const cases = generateCases(iterations);

  const latenciesMs: number[] = [];
  let top1Correct = 0;
  let recall3Correct = 0;
  let splitTotal = 0;
  let splitTop1 = 0;
  let suppressionChecks = 0;
  let suppressionPassed = 0;

  const scenarioStats: Record<string, { total: number; top1: number }> = {};

  const tStart = performance.now();
  for (const c of cases) {
    if (!scenarioStats[c.scenario]) scenarioStats[c.scenario] = { total: 0, top1: 0 };
    scenarioStats[c.scenario].total += 1;

    const t0 = performance.now();
    const proposals = proposeMatches({
      row: c.row,
      docs: c.docs,
      entries: c.entries,
      contacts: CONTACTS,
      payeeKey: c.payeeKey,
      payeeDisplay: c.payeeDisplay,
      memory: MEMORY,
      rejectedSingles: c.rejectedSingles ?? new Set(),
      rejectedSplits: c.rejectedSplits ?? new Set(),
      maxProposals: 5,
    });
    latenciesMs.push(performance.now() - t0);

    const matchesExpected = (p: (typeof proposals)[number] | undefined) => {
      if (c.expectedKind === 'none') return p === undefined;
      if (!p || p.kind !== c.expectedKind) return false;
      const gotIds = p.targets.map((t) => t.id).sort();
      return gotIds.length === c.expectedTargetIds.length && gotIds.every((id, idx) => id === c.expectedTargetIds[idx]);
    };

    const hitTop1 = matchesExpected(proposals[0]);
    const hitTop3 = c.expectedKind === 'none'
      ? proposals.length === 0
      : proposals.slice(0, 3).some((p) => matchesExpected(p));

    if (hitTop1) {
      top1Correct += 1;
      scenarioStats[c.scenario].top1 += 1;
    }
    if (hitTop3) recall3Correct += 1;

    if (
      c.scenario === 'split_2way' ||
      c.scenario === 'split_3way' ||
      c.scenario === 'split_4way' ||
      c.scenario === 'split_large_ledger_45docs'
    ) {
      splitTotal += 1;
      if (hitTop1) splitTop1 += 1;
    }
    if (
      c.scenario === 'rejected_suppression' ||
      c.scenario === 'no_match' ||
      c.scenario === 'netted_fee_false_positive_trap'
    ) {
      suppressionChecks += 1;
      if (hitTop1) suppressionPassed += 1;
    }
  }
  const totalElapsedMs = performance.now() - tStart;

  latenciesMs.sort((a, b) => a - b);
  const pct = (n: number, d: number) => (d > 0 ? Number(((n / d) * 100).toFixed(2)) : 0);

  const summary = {
    benchmark: 'reconciliation-match-engine',
    engine: 'src/lib/recon/engine.ts#proposeMatches',
    totalRows: cases.length,
    top1AccuracyPct: pct(top1Correct, cases.length),
    recallAt3Pct: pct(recall3Correct, cases.length),
    splitTop1AccuracyPct: pct(splitTop1, splitTotal),
    suppressionSafetyPct: pct(suppressionPassed, suppressionChecks),
    totalElapsedMs: Number(totalElapsedMs.toFixed(2)),
    throughputRowsPerSec: Number(((cases.length / totalElapsedMs) * 1000).toFixed(1)),
    latencyMs: {
      p50: Number(percentile(latenciesMs, 50).toFixed(4)),
      p95: Number(percentile(latenciesMs, 95).toFixed(4)),
      max: Number(percentile(latenciesMs, 100).toFixed(4)),
    },
    byScenario: Object.fromEntries(
      Object.entries(scenarioStats).map(([k, v]) => [k, `${v.top1}/${v.total} (${pct(v.top1, v.total)}%)`]),
    ),
  };

  // Sanity guard: splitKeyFor export exercised so helper stays tree-shaken-safe
  if (splitKeyFor([{ type: 'invoice', id: 'a' }, { type: 'invoice', id: 'b' }]) !== 'invoice:a+invoice:b') {
    throw new Error('splitKeyFor canonical ordering invariant failed');
  }

  console.log(JSON.stringify(summary, null, 2));

  if (summary.top1AccuracyPct < 100 || summary.suppressionSafetyPct < 100) {
    process.exitCode = 1;
  }
}

main();
