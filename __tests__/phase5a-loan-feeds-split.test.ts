/**
 * Phase 5A regression tests (RND-2026-008):
 *   1. Native `loan` FinancialAccountKind & Plaid subtype mapping guards
 *      (prevents loan/mortgage/line-of-credit feeds like Jackson Loan 7001
 *      from being forced into Cash/Checking or Credit Card accounts).
 *   2. Deterministic Loan Payment Matcher & Principal/Interest Auto-Split Solver
 *      (exact scheduled payment, extra-principal prepayment with tail
 *      re-amortization flag, partial payment interest cap, noisy bank descriptors,
 *      rejection suppression, and anti-false-positive traps).
 *   3. Integration into `proposeMatches` and double-entry balance proof
 *      via `buildSplitJournalLines`.
 */

import {
  classifyPlaidAccountSubtype,
  isGlAccountCompatibleWithPlaidSubtype,
  plaidSubtypeMismatchError,
} from '@/lib/bank-feed/mapping-ui';
import { FINANCIAL_ACCOUNT_KINDS, isFinancialAccountKind } from '@/lib/default-coa';
import {
  matchLoanPayments,
  type LoanPaymentScheduleCandidate,
} from '@/lib/loans/feed-matcher';
import { buildSplitJournalLines, linesBalanceCents } from '@/lib/loans/journal-lines';
import { toCents } from '@/lib/loans/engine';
import { proposeMatches } from '@/lib/recon/engine';

const SAMPLE_LOAN_CANDIDATE: LoanPaymentScheduleCandidate = {
  loanId: 'loan-jackson-7001',
  loanPaymentId: 'lp-7001-p12',
  lenderName: 'Jackson Loan 7001',
  purpose: 'Commercial Truck Financing',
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
};

const FORD_LOAN_CANDIDATE: LoanPaymentScheduleCandidate = {
  loanId: 'loan-ford',
  loanPaymentId: 'lp-ford-p05',
  lenderName: 'Ford Credit Canada',
  purpose: '2025 Ford F-150',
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
};

describe('Phase 5A — Native loan FinancialAccountKind & Plaid subtype guards', () => {
  test('includes loan as a first-class FinancialAccountKind', () => {
    expect(FINANCIAL_ACCOUNT_KINDS).toContain('loan');
    expect(isFinancialAccountKind('loan')).toBe(true);
    expect(isFinancialAccountKind('crypto')).toBe(false);
  });

  test('classifies Plaid loan, credit, and depository subtypes accurately', () => {
    expect(classifyPlaidAccountSubtype('loan')).toBe('loan');
    expect(classifyPlaidAccountSubtype('auto')).toBe('loan');
    expect(classifyPlaidAccountSubtype('commercial')).toBe('loan');
    expect(classifyPlaidAccountSubtype('mortgage')).toBe('loan');
    expect(classifyPlaidAccountSubtype('line of credit')).toBe('loan');
    expect(classifyPlaidAccountSubtype('credit card')).toBe('credit');
    expect(classifyPlaidAccountSubtype('checking')).toBe('depository');
    expect(classifyPlaidAccountSubtype('savings')).toBe('depository');
  });

  test('allows loan feeds to map ONLY to loan FinancialAccounts and rejects forcing into Cash/Checking', () => {
    expect(isGlAccountCompatibleWithPlaidSubtype('loan', 'loan')).toBe(true);
    expect(isGlAccountCompatibleWithPlaidSubtype('commercial', 'loan')).toBe(true);
    expect(isGlAccountCompatibleWithPlaidSubtype('loan', 'cash')).toBe(false);
    expect(isGlAccountCompatibleWithPlaidSubtype('loan', 'checking')).toBe(false);
    expect(isGlAccountCompatibleWithPlaidSubtype('loan', 'creditcard')).toBe(false);

    expect(plaidSubtypeMismatchError('loan', 'cash')).toMatch(/Loan liability account/i);
    expect(plaidSubtypeMismatchError('checking', 'loan')).toMatch(/asset account, not a loan/i);
    expect(plaidSubtypeMismatchError('credit card', 'creditcard')).toBeNull();
    expect(plaidSubtypeMismatchError('checking', 'checking')).toBeNull();
  });
});

describe('Phase 5A — Deterministic Loan Payment Matcher & Principal/Interest Auto-Split (RND-2026-008)', () => {
  test('matches exact scheduled loan payment with noisy Canadian bank descriptor and balanced 3-line journal', () => {
    const matches = matchLoanPayments({
      row: {
        date: '2026-12-15',
        description: 'PRE-AUTH DEBIT RBC LOAN PMT #7001 JACKSON',
        amount: -1482.5,
        payeeGuess: 'JACKSON LOAN',
        reference: '7001',
      },
      bankAccountGlCode: '1010',
      candidates: [SAMPLE_LOAN_CANDIDATE, FORD_LOAN_CANDIDATE],
    });

    expect(matches).toHaveLength(1);
    const m = matches[0];
    expect(m.tier).toBe('high');
    expect(m.score).toBeGreaterThanOrEqual(0.9);
    expect(m.breakdown.principalAmount).toBe(1237.5);
    expect(m.breakdown.interestAmount).toBe(245.0);
    expect(m.breakdown.willReamortizeTail).toBe(false);

    const lines = buildSplitJournalLines({
      loanAccountCode: m.breakdown.loanAccountCode,
      interestAccountCode: m.breakdown.interestAccountCode,
      paymentAccountCode: '1010',
      principalCents: toCents(m.breakdown.principalAmount),
      interestCents: toCents(m.breakdown.interestAmount),
      description: `Loan payment — ${m.breakdown.lenderName}`,
    });
    expect(lines).toHaveLength(3);
    expect(linesBalanceCents(lines)).toBe(0);
  });

  test('routes extra principal prepayment entirely to principal and flags tail re-amortization', () => {
    const matches = matchLoanPayments({
      row: {
        date: '2026-12-21',
        description: 'PAD FORD CREDIT CANADA AUTO PAY #99281',
        amount: -1042.15, // $200.00 extra principal above $842.15 scheduled
        payeeGuess: 'FORD CREDIT',
        reference: null,
      },
      bankAccountGlCode: '1010',
      candidates: [FORD_LOAN_CANDIDATE],
    });

    expect(matches).toHaveLength(1);
    const b = matches[0].breakdown;
    expect(b.interestAmount).toBe(204.17);
    expect(b.principalAmount).toBe(837.98); // $637.98 + $200.00 extra principal
    expect(b.closingBalance).toBe(34162.02);
    expect(b.willReamortizeTail).toBe(true);
  });

  test('anti-false-positive gate: blocks inflows, uncorroborated coincident amounts, and rejected pairings', () => {
    // 1. Inflow must never propose a loan payment
    expect(
      matchLoanPayments({
        row: {
          date: '2026-12-15',
          description: 'JACKSON LOAN 7001 REFUND',
          amount: 1482.5,
          payeeGuess: 'JACKSON LOAN',
          reference: null,
        },
        bankAccountGlCode: '1010',
        candidates: [SAMPLE_LOAN_CANDIDATE],
      }),
    ).toHaveLength(0);

    // 2. Unrelated vendor with coincident exact amount, different account, and >7d away must NOT match
    expect(
      matchLoanPayments({
        row: {
          date: '2026-12-29',
          description: 'COSTCO WHOLESALE #104 EDMONTON',
          amount: -1482.5,
          payeeGuess: 'COSTCO',
          reference: null,
        },
        bankAccountGlCode: '1020',
        candidates: [SAMPLE_LOAN_CANDIDATE],
      }),
    ).toHaveLength(0);

    // 3. Previously rejected loan_payment pairing must never re-propose
    expect(
      matchLoanPayments({
        row: {
          date: '2026-12-15',
          description: 'PRE-AUTH DEBIT RBC LOAN PMT #7001 JACKSON',
          amount: -1482.5,
          payeeGuess: 'JACKSON LOAN',
          reference: '7001',
        },
        bankAccountGlCode: '1010',
        candidates: [SAMPLE_LOAN_CANDIDATE],
        rejectedSingles: new Set(['loan_payment:lp-7001-p12']),
      }),
    ).toHaveLength(0);
  });

  test('integrates loan_payment proposals cleanly into proposeMatches', () => {
    const proposals = proposeMatches({
      row: {
        id: 'tx-loan-1',
        date: '2026-12-20',
        description: 'FORD CREDIT CANADA PAD 842.15',
        amount: -842.15,
        payeeGuess: 'Ford Credit Canada',
        reference: null,
      },
      docs: [],
      entries: [],
      loanPayments: [FORD_LOAN_CANDIDATE],
      bankAccountGlCode: '1010',
      contacts: [],
      payeeKey: 'ford credit canada',
      payeeDisplay: 'Ford Credit Canada',
      memory: new Map(),
      rejectedSingles: new Set(),
      rejectedSplits: new Set(),
    });

    expect(proposals).toHaveLength(1);
    expect(proposals[0].kind).toBe('loan_payment');
    expect(proposals[0].loanBreakdown?.principalAmount).toBe(637.98);
    expect(proposals[0].loanBreakdown?.interestAmount).toBe(204.17);
  });
});
