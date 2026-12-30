/**
 * Deterministic Loan Payment Matcher & Principal/Interest Auto-Split Solver
 * (Phase 5A / SR&ED RND-2026-008).
 *
 * Pure, zero-network engine that matches an unreconciled bank outflow row
 * against active term-loan schedules and computes an exact double-entry
 * Principal vs. Interest split (via `splitActualPayment` from journal-lines.ts):
 *
 *   Dr  Loan Payable (loanAccountCode)         principal portion
 *   Dr  Interest Expense (interestAccountCode) interest portion
 *   Cr  Bank (paymentAccountCode)              full bank outflow
 *
 * Anti-false-positive design:
 *  - Never proposes on bank inflows (`row.amount >= 0`).
 *  - Never proposes on amount coincidence alone: requires at least one
 *    corroborating signal beyond amount (lender/purpose descriptor match,
 *    mapped payment-account + tight due-date window, or explicit loan-payment
 *    keyword + exact scheduled amount within ±7 days).
 *  - Supports exact scheduled payments (±$0.01) AND bounded actual-vs-scheduled
 *    variances (extra principal prepayment or partial/short payment) when
 *    strongly corroborated — automatically flagging `willReamortizeTail` so
 *    the reviewer sees the exact schedule impact before approving.
 *  - Propose-only: never posts anything until explicitly approved in Review.
 */

import { normalizePayeeName } from '@/lib/ai/payee-normalize';
import { splitActualPayment } from './journal-lines';
import { toCents, toDollars } from './engine';

export interface LoanPaymentScheduleCandidate {
  loanId: string;
  loanPaymentId: string;
  lenderName: string;
  purpose: string | null;
  loanAccountCode: string;
  interestAccountCode: string | null;
  paymentAccountCode: string | null;
  periodNumber: number;
  dueDate: string; // YYYY-MM-DD
  openingBalance: number;
  paymentAmount: number;
  interestPortion: number;
  principalPortion: number;
  closingBalance: number;
}

export interface LoanSplitBreakdown {
  loanId: string;
  loanPaymentId: string;
  lenderName: string;
  purpose: string | null;
  periodNumber: number;
  dueDate: string;
  scheduledAmount: number;
  actualAmount: number;
  principalAmount: number;
  interestAmount: number;
  openingBalance: number;
  closingBalance: number;
  loanAccountCode: string;
  interestAccountCode: string | null;
  willReamortizeTail: boolean;
}

export interface LoanMatchProposalResult {
  candidate: LoanPaymentScheduleCandidate;
  breakdown: LoanSplitBreakdown;
  score: number;
  tier: 'high' | 'likely';
  reasons: string[];
}

export interface MatchLoanPaymentInput {
  row: {
    date: string; // YYYY-MM-DD
    description: string;
    amount: number; // signed: outflow < 0
    payeeGuess: string | null;
    reference: string | null;
  };
  /** GL account code of the bank account this row came from, if mapped. */
  bankAccountGlCode: string | null;
  candidates: LoanPaymentScheduleCandidate[];
  /** Previously rejected pairing keys (`loan_payment:<loanPaymentId>`). */
  rejectedSingles?: Set<string>;
}

const LOAN_DESCRIPTOR_KEYWORDS = /\b(loan|mtg|mortgage|lease|financ(?:e|ing)|auto\s*pay|pad|pre-?auth|installment|instalment|credit\s*corp|equipment\s*fin|term\s*loan|pmt)\b/i;

const GENERIC_TOKENS = new Set([
  'THE', 'INC', 'LTD', 'LLC', 'CORP', 'CO', 'CANADA', 'CAN', 'BANK', 'FINANCIAL',
  'SERVICES', 'PAYMENT', 'PAYMENTS', 'PMT', 'AUTO', 'PAD', 'PRE', 'AUTH', 'DEBIT',
  'WITHDRAWAL', 'ONLINE', 'TRANSFER', 'LOAN', 'ACCOUNT', 'ACCT', 'MONTHLY',
]);

function dayDiff(a: string, b: string): number {
  const da = new Date(`${a.slice(0, 10)}T00:00:00Z`).getTime();
  const db = new Date(`${b.slice(0, 10)}T00:00:00Z`).getTime();
  if (!Number.isFinite(da) || !Number.isFinite(db)) return 999;
  return Math.abs(Math.round((da - db) / 86400000));
}

function significantTokens(text: string): Set<string> {
  const norm = normalizePayeeName(text) || text.toUpperCase();
  const raw = `${norm.toUpperCase()} ${text.toUpperCase()}`
    .replace(/[^A-Z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !GENERIC_TOKENS.has(t));
  return new Set(raw);
}

function extractTrailingDigits(text: string): Set<string> {
  const matches = text.match(/\b\d{4}\b/g) ?? [];
  return new Set(matches);
}

function lenderMatchStrength(
  rowText: string,
  lenderName: string,
  purpose: string | null,
): { matched: boolean; strong: boolean; digitsMatched: boolean } {
  const normRow = (normalizePayeeName(rowText) ?? '').toUpperCase();
  const normLender = (normalizePayeeName(lenderName) ?? '').toUpperCase();

  // Check exact 4-digit loan mask match (e.g. "7001" in "RBC LOAN PMT #7001" vs "Jackson Loan 7001")
  const rowDigits = extractTrailingDigits(rowText);
  const loanDigits = extractTrailingDigits(`${lenderName} ${purpose ?? ''}`);
  let digitsMatched = false;
  for (const d of loanDigits) {
    if (rowDigits.has(d)) {
      digitsMatched = true;
      break;
    }
  }

  if (normRow && normLender && (normRow.includes(normLender) || normLender.includes(normRow))) {
    return { matched: true, strong: true, digitsMatched };
  }

  const rowTokens = significantTokens(rowText);
  const lenderTokens = significantTokens(lenderName);
  const purposeTokens = purpose ? significantTokens(purpose) : new Set<string>();

  let lenderHits = 0;
  for (const t of lenderTokens) {
    if (rowTokens.has(t)) lenderHits += 1;
  }
  let purposeHits = 0;
  for (const t of purposeTokens) {
    if (rowTokens.has(t)) purposeHits += 1;
  }

  if (lenderTokens.size > 0 && lenderHits >= Math.min(2, lenderTokens.size)) {
    return { matched: true, strong: true, digitsMatched };
  }
  if (lenderHits >= 1 || digitsMatched || purposeHits >= 2) {
    return { matched: true, strong: digitsMatched || lenderHits >= 1, digitsMatched };
  }
  if (purposeHits >= 1) {
    return { matched: true, strong: false, digitsMatched };
  }
  return { matched: false, strong: false, digitsMatched: false };
}

function fmtMoney(n: number): string {
  return Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/**
 * Rank scheduled term-loan payment matches for a single unreconciled bank outflow.
 */
export function matchLoanPayments(input: MatchLoanPaymentInput): LoanMatchProposalResult[] {
  // Only bank outflows settle term-loan payments.
  if (input.row.amount >= 0) return [];
  if (!input.candidates.length) return [];

  const actualCents = toCents(Math.abs(input.row.amount));
  if (actualCents <= 0) return [];

  const rowText = [input.row.description, input.row.payeeGuess ?? '', input.row.reference ?? '']
    .join(' ')
    .trim();
  const hasLoanKeyword = LOAN_DESCRIPTOR_KEYWORDS.test(rowText);
  const rejected = input.rejectedSingles ?? new Set<string>();

  // Group by loanId and evaluate at most the best-fitting scheduled payment per loan
  // so one loan never crowds out another with multiple future periods.
  const bestByLoan = new Map<string, LoanMatchProposalResult>();

  for (const cand of input.candidates) {
    if (rejected.has(`loan_payment:${cand.loanPaymentId}`)) continue;
    // If interest > 0 and loan has no interest account mapped, cannot post a valid split.
    const scheduledInterestCents = toCents(cand.interestPortion);
    if (scheduledInterestCents > 0 && !cand.interestAccountCode) continue;

    const scheduledCents = toCents(cand.paymentAmount);
    if (scheduledCents <= 0) continue;

    const days = dayDiff(input.row.date, cand.dueDate);
    if (days > 35) continue;

    // Account alignment check: if the loan explicitly specifies a different payment GL account
    // AND the bank account has a mapped GL account, penalize / require strong lender match.
    const accountMatches =
      Boolean(input.bankAccountGlCode && cand.paymentAccountCode) &&
      input.bankAccountGlCode === cand.paymentAccountCode;
    const accountConflicts =
      Boolean(input.bankAccountGlCode && cand.paymentAccountCode) &&
      input.bankAccountGlCode !== cand.paymentAccountCode;

    const lenderSig = lenderMatchStrength(rowText, cand.lenderName, cand.purpose);
    const diffCents = Math.abs(actualCents - scheduledCents);
    const isExactAmount = diffCents <= 1;

    // Bounded variance check for extra principal prepayments or short payments:
    // allow up to ±25% of scheduled payment OR up to +$1,000 extra principal prepayment,
    // never exceeding opening balance + scheduled interest.
    const openingCents = toCents(cand.openingBalance);
    const maxPayoffCents = openingCents + scheduledInterestCents;
    if (actualCents > maxPayoffCents + 1) continue;

    const relDiff = diffCents / scheduledCents;
    const isExtraPrincipal = actualCents > scheduledCents && (relDiff <= 0.25 || actualCents - scheduledCents <= 100_000);
    const isShortPayment = actualCents < scheduledCents && relDiff <= 0.25;
    if (!isExactAmount && !isExtraPrincipal && !isShortPayment) continue;

    // Anti-false-positive corroboration gate:
    // - Non-exact amounts REQUIRE a strong lender match (or lender match + mapped payment account + tight date).
    // - Exact amounts REQUIRE at least ONE corroboration beyond amount coincidence:
    //   lender/purpose match, OR mapped payment account + tight due date (<= 7d), OR loan keyword + tight due date (<= 7d).
    if (!isExactAmount) {
      const strongCorroboration =
        lenderSig.strong || (lenderSig.matched && accountMatches && days <= 10);
      if (!strongCorroboration) continue;
      if (accountConflicts && !lenderSig.digitsMatched) continue;
    } else {
      const hasCorroboration =
        lenderSig.matched ||
        (accountMatches && days <= 7) ||
        (hasLoanKeyword && days <= 7);
      if (!hasCorroboration) continue;
      if (accountConflicts && !lenderSig.strong) continue;
    }

    // Score composition (bounded 0..0.98)
    let score = 0;
    const reasons: string[] = [];

    if (isExactAmount) {
      score += 0.44;
      reasons.push(
        `Matches ${cand.lenderName} scheduled payment #${cand.periodNumber} ($${fmtMoney(cand.paymentAmount)}) to the cent`,
      );
    } else if (isExtraPrincipal) {
      score += 0.28;
      reasons.push(
        `Covers ${cand.lenderName} payment #${cand.periodNumber} ($${fmtMoney(cand.paymentAmount)}) plus $${fmtMoney(toDollars(actualCents - scheduledCents))} extra principal (re-amortizes tail)`,
      );
    } else {
      score += 0.24;
      reasons.push(
        `Partial payment against ${cand.lenderName} payment #${cand.periodNumber} (scheduled $${fmtMoney(cand.paymentAmount)}; re-amortizes tail)`,
      );
    }

    if (lenderSig.strong) {
      score += 0.26;
      reasons.push(
        lenderSig.digitsMatched
          ? `Descriptor matches lender "${cand.lenderName}" and loan number`
          : `Descriptor matches lender "${cand.lenderName}"`,
      );
    } else if (lenderSig.matched) {
      score += 0.16;
      reasons.push(`Descriptor references "${cand.lenderName}"`);
    } else if (hasLoanKeyword) {
      score += 0.08;
      reasons.push('Bank descriptor indicates a recurring loan/financing payment');
    }

    if (accountMatches) {
      score += 0.14;
      reasons.push(`Paid from mapped loan payment account (${cand.paymentAccountCode})`);
    } else if (accountConflicts) {
      score -= 0.12;
    }

    if (days <= 3) {
      score += 0.12;
      reasons.push(days === 0 ? `Paid on due date (${cand.dueDate})` : `Paid within ${days} day${days === 1 ? '' : 's'} of due date (${cand.dueDate})`);
    } else if (days <= 7) {
      score += 0.08;
      reasons.push(`Paid ${days} days from due date (${cand.dueDate})`);
    } else if (days <= 15) {
      score += 0.04;
      reasons.push(`Paid ${days} days from due date (${cand.dueDate})`);
    } else {
      reasons.push(`Due date ${cand.dueDate} (${days} days away)`);
    }

    const boundedScore = Math.max(0, Math.min(0.98, Math.round(score * 100) / 100));
    if (boundedScore < 0.62) continue;

    // Exact Principal / Interest split using LedgerPro's canonical amortization splitter.
    const split = splitActualPayment(scheduledInterestCents, actualCents);
    const closingCents = Math.max(0, openingCents - split.principalCents);
    const willReamortizeTail = !isExactAmount;

    reasons.push(
      `Split: Dr ${cand.loanAccountCode} Principal $${fmtMoney(toDollars(split.principalCents))}` +
        (split.interestCents > 0
          ? ` + Dr ${cand.interestAccountCode} Interest $${fmtMoney(toDollars(split.interestCents))}`
          : ' (0% interest)'),
    );

    const result: LoanMatchProposalResult = {
      candidate: cand,
      breakdown: {
        loanId: cand.loanId,
        loanPaymentId: cand.loanPaymentId,
        lenderName: cand.lenderName,
        purpose: cand.purpose,
        periodNumber: cand.periodNumber,
        dueDate: cand.dueDate,
        scheduledAmount: cand.paymentAmount,
        actualAmount: toDollars(actualCents),
        principalAmount: toDollars(split.principalCents),
        interestAmount: toDollars(split.interestCents),
        openingBalance: cand.openingBalance,
        closingBalance: toDollars(closingCents),
        loanAccountCode: cand.loanAccountCode,
        interestAccountCode: cand.interestAccountCode,
        willReamortizeTail,
      },
      score: boundedScore,
      tier: boundedScore >= 0.85 ? 'high' : 'likely',
      reasons,
    };

    const existing = bestByLoan.get(cand.loanId);
    if (
      !existing ||
      result.score > existing.score ||
      (result.score === existing.score && cand.periodNumber < existing.candidate.periodNumber)
    ) {
      bestByLoan.set(cand.loanId, result);
    }
  }

  return [...bestByLoan.values()].sort(
    (a, b) => b.score - a.score || a.candidate.dueDate.localeCompare(b.candidate.dueDate),
  );
}
