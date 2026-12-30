/**
 * Zero-network synthetic benchmark harness for LedgerPro's Loan Payment Matcher
 * & Principal/Interest Auto-Split Solver (Phase 5A / SR&ED RND-2026-008).
 *
 * Evaluates 600 synthetic bank outflows across 6 scenarios:
 *  - exact_scheduled_canadian_pad (100 TP)
 *  - noisy_descriptor_loan_mask (100 TP)
 *  - extra_principal_prepayment (100 TP — verifies exact interest cap & tail flag)
 *  - unrelated_coincident_amount_trap (100 TN — zero false positives)
 *  - inflow_deposit_trap (100 TN — zero false positives)
 *  - stale_out_of_window_trap (100 TN — zero false positives)
 *
 * Usage:
 *   npx tsx scripts/bench-loan-splits.ts
 */

import { performance } from 'node:perf_hooks';
import {
  matchLoanPayments,
  type LoanPaymentScheduleCandidate,
} from '../src/lib/loans/feed-matcher';
import { buildSplitJournalLines, linesBalanceCents } from '../src/lib/loans/journal-lines';
import { toCents } from '../src/lib/loans/engine';

const CANDIDATES: LoanPaymentScheduleCandidate[] = [
  {
    loanId: 'loan-jackson-7001',
    loanPaymentId: 'lp-jackson-12',
    lenderName: 'Jackson Loan 7001',
    purpose: 'Commercial Truck',
    loanAccountCode: '2510',
    interestAccountCode: '6950',
    paymentAccountCode: '1010',
    periodNumber: 12,
    dueDate: '2026-12-15',
    openingBalance: 42000.0,
    paymentAmount: 1482.5,
    interestPortion: 245.0,
    principalPortion: 1237.5,
    closingBalance: 40762.5,
  },
  {
    loanId: 'loan-ford',
    loanPaymentId: 'lp-ford-05',
    lenderName: 'Ford Credit Canada',
    purpose: '2025 F-150',
    loanAccountCode: '2520',
    interestAccountCode: '6950',
    paymentAccountCode: '1010',
    periodNumber: 5,
    dueDate: '2026-12-20',
    openingBalance: 35000.0,
    paymentAmount: 842.15,
    interestPortion: 204.17,
    principalPortion: 637.98,
    closingBalance: 34362.02,
  },
  {
    loanId: 'loan-bdc',
    loanPaymentId: 'lp-bdc-08',
    lenderName: 'BDC Equipment Finance',
    purpose: 'Warehouse Forklift',
    loanAccountCode: '2530',
    interestAccountCode: '6950',
    paymentAccountCode: '1010',
    periodNumber: 8,
    dueDate: '2026-12-10',
    openingBalance: 88000.0,
    paymentAmount: 2150.0,
    interestPortion: 512.4,
    principalPortion: 1637.6,
    closingBalance: 86362.4,
  },
];

interface BenchCase {
  scenario: string;
  expectMatch: boolean;
  expectedPaymentId?: string;
  expectedPrincipal?: number;
  expectedInterest?: number;
  expectReamortize?: boolean;
  row: {
    date: string;
    description: string;
    amount: number;
    payeeGuess: string | null;
    reference: string | null;
  };
  bankAccountGlCode: string | null;
}

function buildCases(perScenario: number): BenchCase[] {
  const cases: BenchCase[] = [];
  for (let i = 0; i < perScenario; i++) {
    cases.push(
      {
        scenario: 'exact_scheduled_canadian_pad',
        expectMatch: true,
        expectedPaymentId: 'lp-ford-05',
        expectedPrincipal: 637.98,
        expectedInterest: 204.17,
        expectReamortize: false,
        row: {
          date: i % 2 === 0 ? '2026-12-20' : '2026-12-21',
          description: `PRE-AUTH DEBIT FORD CREDIT CANADA #${1000 + i}`,
          amount: -842.15,
          payeeGuess: 'FORD CREDIT CANADA',
          reference: null,
        },
        bankAccountGlCode: '1010',
      },
      {
        scenario: 'noisy_descriptor_loan_mask',
        expectMatch: true,
        expectedPaymentId: 'lp-jackson-12',
        expectedPrincipal: 1237.5,
        expectedInterest: 245.0,
        expectReamortize: false,
        row: {
          date: '2026-12-16',
          description: `RBC ONLINE LOAN PMT #7001 REF ${90000 + i}`,
          amount: -1482.5,
          payeeGuess: 'RBC LOAN',
          reference: '7001',
        },
        bankAccountGlCode: '1010',
      },
      {
        scenario: 'extra_principal_prepayment',
        expectMatch: true,
        expectedPaymentId: 'lp-bdc-08',
        expectedPrincipal: 1887.6, // $1,637.60 + $250.00 extra principal
        expectedInterest: 512.4,
        expectReamortize: true,
        row: {
          date: '2026-12-11',
          description: `PAD BDC EQUIPMENT FINANCE PMT #${200 + i}`,
          amount: -2400.0,
          payeeGuess: 'BDC EQUIPMENT',
          reference: null,
        },
        bankAccountGlCode: '1010',
      },
      {
        scenario: 'unrelated_coincident_amount_trap',
        expectMatch: false,
        row: {
          date: '2026-12-29',
          description: `COSTCO WHOLESALE #104 EDMONTON POS ${i}`,
          amount: -1482.5,
          payeeGuess: 'COSTCO WHOLESALE',
          reference: null,
        },
        bankAccountGlCode: '1020',
      },
      {
        scenario: 'inflow_deposit_trap',
        expectMatch: false,
        row: {
          date: '2026-12-15',
          description: `JACKSON LOAN 7001 REBATE DEPOSIT ${i}`,
          amount: 1482.5,
          payeeGuess: 'JACKSON LOAN',
          reference: '7001',
        },
        bankAccountGlCode: '1010',
      },
      {
        scenario: 'stale_out_of_window_trap',
        expectMatch: false,
        row: {
          date: '2026-09-01',
          description: `FORD CREDIT CANADA SERVICE FEE ${i}`,
          amount: -842.15,
          payeeGuess: 'FORD CREDIT CANADA',
          reference: null,
        },
        bankAccountGlCode: '1010',
      },
    );
  }
  return cases;
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function main() {
  const cases = buildCases(100); // 600 evaluations (300 TP + 300 TN)
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  let journalProofPassed = 0;
  const latenciesMs: number[] = [];

  const tStart = performance.now();
  for (const c of cases) {
    const t0 = performance.now();
    const results = matchLoanPayments({
      row: c.row,
      bankAccountGlCode: c.bankAccountGlCode,
      candidates: CANDIDATES,
    });
    latenciesMs.push(performance.now() - t0);

    const top = results[0] ?? null;
    if (c.expectMatch) {
      const ok =
        top !== null &&
        top.candidate.loanPaymentId === c.expectedPaymentId &&
        top.breakdown.principalAmount === c.expectedPrincipal &&
        top.breakdown.interestAmount === c.expectedInterest &&
        top.breakdown.willReamortizeTail === c.expectReamortize;
      if (ok) {
        tp += 1;
        const lines = buildSplitJournalLines({
          loanAccountCode: top.breakdown.loanAccountCode,
          interestAccountCode: top.breakdown.interestAccountCode,
          paymentAccountCode: c.bankAccountGlCode ?? '1010',
          principalCents: toCents(top.breakdown.principalAmount),
          interestCents: toCents(top.breakdown.interestAmount),
          description: `Loan payment — ${top.breakdown.lenderName}`,
        });
        if (linesBalanceCents(lines) === 0) journalProofPassed += 1;
      } else {
        fn += 1;
      }
    } else {
      if (top === null) tn += 1;
      else fp += 1;
    }
  }
  const totalElapsedMs = performance.now() - tStart;
  latenciesMs.sort((a, b) => a - b);

  const precision = tp + fp > 0 ? (tp / (tp + fp)) * 100 : 100;
  const recall = tp + fn > 0 ? (tp / (tp + fn)) * 100 : 100;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;

  const summary = {
    benchmark: 'loan-feed-principal-interest-auto-split',
    engines: [
      'src/lib/loans/feed-matcher.ts#matchLoanPayments',
      'src/lib/loans/journal-lines.ts#buildSplitJournalLines',
    ],
    totalEvaluations: cases.length,
    confusionMatrix: { tp, fp, tn, fn },
    precisionPct: Number(precision.toFixed(2)),
    recallPct: Number(recall.toFixed(2)),
    f1Pct: Number(f1.toFixed(2)),
    doubleEntryBalanceProofPct: Number(((journalProofPassed / Math.max(1, tp)) * 100).toFixed(2)),
    totalElapsedMs: Number(totalElapsedMs.toFixed(2)),
    throughputRowsPerSec: Number(((cases.length / totalElapsedMs) * 1000).toFixed(1)),
    latencyMs: {
      p50: Number(percentile(latenciesMs, 50).toFixed(4)),
      p95: Number(percentile(latenciesMs, 95).toFixed(4)),
      max: Number(percentile(latenciesMs, 100).toFixed(4)),
    },
  };

  console.log(JSON.stringify(summary, null, 2));
  if (fp > 0 || fn > 0 || journalProofPassed !== tp) {
    process.exitCode = 1;
  }
}

main();
