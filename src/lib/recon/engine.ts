/**
 * Reconciliation assistant — match-proposal engine (Phase 3 item 1).
 *
 * For one unreconciled bank row, produce RANKED proposals for what the
 * row settles, each with a confidence and plain-language reasons:
 *
 *   single         one open invoice/bill, or one existing journal entry
 *   split          2–3 open documents whose outstanding amounts sum
 *                  EXACTLY to the row (one deposit, several invoices)
 *   doc_remainder  one document plus an explicit remainder (a payment
 *                  covering a bill + a fee) — confirming holds the
 *                  remainder on account via the existing match route
 *
 * Hard gate: a proposal's components must reconcile to the cent.
 * Exact-sum proposals always outrank the fuzzy doc_remainder kind.
 * Nothing here posts or clears anything — v1 is propose-only; a human
 * confirms through the existing match write path.
 *
 * Signals, cheapest and most reliable first: exact amount (the gate) →
 * reference named in the statement text → payee/contact resolution →
 * date proximity → this company's own match memory for the payee.
 *
 * Pure: plain data in, proposals out. The DB loader lives in server.ts.
 */

import { resolveContact } from '@/lib/banking/payee';
import type { OpenDocument } from '@/lib/banking/matching';
import {
  recentRunFor,
  type MatchMemory,
  type MatchTargetKind,
  type PayeeMatchMemory,
} from './memory';
import { findExactSubsets } from './subset-solver';
import { detectProcessorSignal, findNettedFeeSubsets } from './fee-solver';
import {
  matchLoanPayments,
  type LoanPaymentScheduleCandidate,
  type LoanSplitBreakdown,
} from '@/lib/loans/feed-matcher';

export interface ReconBankRow {
  id: string;
  date: string; // YYYY-MM-DD
  description: string;
  amount: number; // signed: inflow > 0, outflow < 0
  payeeGuess: string | null;
  reference: string | null; // cheque no / FITID, when present
}

/** An existing journal entry whose bank-GL line equals the row amount. */
export interface EntryCandidate {
  id: string;
  date: string; // YYYY-MM-DD
  description: string;
  sourceType: string; // JournalSource: 'loan' | 'manual' | 'payroll' | …
  amount: number; // absolute amount on the bank account's GL line
}

export interface MatchTarget {
  type: MatchTargetKind;
  id: string;
  ref: string;
  contactName: string | null;
  amount: number;
}

export type ProposalKind = 'single' | 'loan_payment' | 'split' | 'netted_fee' | 'doc_remainder';

export interface FeeBreakdown {
  grossAmount: number;
  netAmount: number;
  feeAmount: number;
  effectiveRatePct: number;
  matchedSchedule: string | null;
  processorProvider: string | null;
}

export interface MatchProposal {
  kind: ProposalKind;
  targets: MatchTarget[];
  /** Amount left over by a doc_remainder proposal (0 otherwise). */
  remainder: number;
  /** Structured merchant-fee / FX-spread breakdown for netted_fee proposals. */
  feeBreakdown?: FeeBreakdown;
  /** Structured principal/interest split breakdown for loan_payment proposals. */
  loanBreakdown?: LoanSplitBreakdown;
  score: number;
  confidence: number; // 0–1, mirrors score
  tier: 'high' | 'likely';
  reasons: string[];
}

export interface ProposeInput {
  row: ReconBankRow;
  docs: OpenDocument[];
  entries: EntryCandidate[];
  /** Active term-loan scheduled payments eligible for outflow auto-split matching. */
  loanPayments?: LoanPaymentScheduleCandidate[];
  /** GL code of the FinancialAccount this bank row belongs to, when mapped. */
  bankAccountGlCode?: string | null;
  contacts: { id: string; name: string; companyName?: string | null }[];
  payeeKey: string | null;
  payeeDisplay: string; // human name for reasons ("Ford Credit")
  memory: MatchMemory;
  /** Pairings the reviewer already rejected for this row — never re-propose. */
  rejectedSingles: Set<string>; // "invoice:<id>" etc.
  rejectedSplits: Set<string>; // split combination keys (see splitKeyFor)
  maxProposals?: number;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const cents = (n: number): number => Math.round(n * 100);
const fmt = (n: number): string =>
  Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const pairingKeyFor = (type: string, id: string): string => `${type}:${id}`;

export function splitKeyFor(targets: { type: string; id: string }[]): string {
  return targets.map((t) => pairingKeyFor(t.type, t.id)).sort().join('+');
}

function dayDiff(a: string, b: string): number {
  const da = new Date(a + 'T00:00:00Z').getTime();
  const db = new Date(b + 'T00:00:00Z').getTime();
  return Math.abs(Math.round((da - db) / 86400000));
}

function tokenOverlap(a: string, b: string): number {
  const tokens = (s: string) =>
    new Set(s.toUpperCase().replace(/[^A-Z0-9 ]+/g, ' ').split(/\s+/).filter((t) => t.length >= 3));
  const ta = tokens(a);
  const tb = tokens(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let hit = 0;
  for (const t of ta) if (tb.has(t)) hit += 1;
  return hit / Math.max(ta.size, tb.size);
}

const KIND_ORDER: Record<ProposalKind, number> = {
  single: 0,
  loan_payment: 1,
  split: 2,
  netted_fee: 3,
  doc_remainder: 4,
};

const JOURNAL_SOURCE_LABEL: Record<string, string> = {
  loan: 'loan payments',
  payroll: 'payroll entries',
  manual: 'journal entries',
  fixed_asset: 'asset entries',
  transfer: 'transfer entries',
  revaluation: 'revaluation entries',
};

interface MemoryBoost {
  boost: number;
  reason: string | null;
}

function memoryBoostFor(opts: {
  memory: PayeeMatchMemory | undefined;
  payeeDisplay: string;
  kind: MatchTargetKind;
  contactId?: string | null;
  contactName?: string | null;
  journalSource?: string | null;
}): MemoryBoost {
  const { memory, payeeDisplay } = opts;
  if (!memory || memory.total === 0) return { boost: 0, reason: null };

  const run = recentRunFor(memory, {
    kind: opts.kind,
    contactId: opts.contactId ?? null,
    journalSource: opts.journalSource ?? null,
  });
  if (run >= 2) {
    const label =
      opts.kind === 'journal'
        ? (JOURNAL_SOURCE_LABEL[opts.journalSource ?? ''] ?? 'journal entries')
        : opts.kind === 'loan_payment'
          ? 'loan payment splits'
          : opts.kind === 'invoice'
            ? `invoices from ${opts.contactName ?? 'this customer'}`
            : `bills from ${opts.contactName ?? 'this vendor'}`;
    return {
      boost: 0.1,
      reason: `You matched the last ${run} '${payeeDisplay}' lines to ${label}`,
    };
  }

  const kindCount = memory.byKind[opts.kind] ?? 0;
  if (memory.total >= 3 && kindCount / memory.total >= 0.7) {
    const label =
      opts.kind === 'journal'
        ? 'journal entries'
        : opts.kind === 'loan_payment'
          ? 'loan payments'
          : opts.kind === 'invoice'
            ? 'customer invoices'
            : 'vendor bills';
    return {
      boost: 0.05,
      reason: `'${payeeDisplay}' lines usually settle ${label} here (${kindCount} of ${memory.total})`,
    };
  }
  return { boost: 0, reason: null };
}

export function proposeMatches(input: ProposeInput): MatchProposal[] {
  const { row, docs, entries, contacts } = input;
  const rowAmount = Math.abs(row.amount);
  const memory = input.payeeKey ? input.memory.get(input.payeeKey) : undefined;
  const resolvedContact = resolveContact(row.payeeGuess, contacts);
  const haystack = `${row.description} ${row.reference ?? ''}`.toUpperCase();

  const proposals: MatchProposal[] = [];
  const push = (p: Omit<MatchProposal, 'confidence' | 'tier'>) => {
    const score = Math.min(0.98, round2(p.score));
    if (score < 0.5) return;
    proposals.push({ ...p, score, confidence: score, tier: score >= 0.8 ? 'high' : 'likely' });
  };

  // ── Single open documents ──────────────────────────────────────────
  for (const doc of docs) {
    if (cents(doc.outstanding) !== cents(rowAmount)) continue;
    if (input.rejectedSingles.has(pairingKeyFor(doc.type, doc.id))) continue;

    let score = 0.62;
    const reasons = [`Same amount — ${fmt(doc.outstanding)}`];

    if (haystack.includes(doc.ref.toUpperCase())) {
      score += 0.15;
      reasons.push(`The statement names ${doc.ref}`);
    }
    const payeeHit = resolvedContact !== null && resolvedContact.id === doc.contactId;
    if (payeeHit) {
      score += 0.18;
      reasons.push(`Payee name in the description — ${resolvedContact!.name}`);
    }
    if (doc.dueDate) {
      const diff = dayDiff(doc.dueDate, row.date);
      if (diff <= 10) {
        score += 0.08;
        reasons.push(`Due within 10 days of this ${row.amount > 0 ? 'deposit' : 'payment'} — ${doc.dueDate}`);
      }
    }
    const mem = memoryBoostFor({
      memory,
      payeeDisplay: input.payeeDisplay,
      kind: doc.type,
      contactId: doc.contactId,
      contactName: doc.contactName,
    });
    score += mem.boost;
    if (mem.reason) reasons.push(mem.reason);

    push({
      kind: 'single',
      targets: [
        { type: doc.type, id: doc.id, ref: doc.ref, contactName: doc.contactName, amount: round2(doc.outstanding) },
      ],
      remainder: 0,
      score,
      reasons,
    });
  }

  // ── Single journal entries ─────────────────────────────────────────
  for (const entry of entries) {
    if (cents(entry.amount) !== cents(rowAmount)) continue;
    if (input.rejectedSingles.has(pairingKeyFor('journal', entry.id))) continue;

    let score = 0.6;
    const reasons = [`Same amount — ${fmt(entry.amount)}`];

    const diff = dayDiff(entry.date, row.date);
    if (diff <= 3) {
      score += 0.1;
      reasons.push(`Entry dated ${entry.date} — within 3 days of this line`);
    } else if (diff <= 10) {
      score += 0.05;
      reasons.push(`Entry dated ${entry.date}`);
    }
    const overlap = tokenOverlap(row.description, entry.description);
    if (overlap >= 0.5) {
      score += 0.1;
      reasons.push(`The entry description matches this line — "${entry.description}"`);
    }
    const mem = memoryBoostFor({
      memory,
      payeeDisplay: input.payeeDisplay,
      kind: 'journal',
      journalSource: entry.sourceType,
    });
    score += mem.boost;
    if (mem.reason) reasons.push(mem.reason);

    push({
      kind: 'single',
      targets: [
        { type: 'journal', id: entry.id, ref: entry.id, contactName: null, amount: round2(entry.amount) },
      ],
      remainder: 0,
      score,
      reasons,
    });
  }

  // ── Splits: 2–4 open documents summing EXACTLY to the row ─────────
  // Prioritize documents belonging to the resolved payee first, then oldest
  // due date, and filter out individually rejected documents up front so the
  // bounded branch-and-bound solver scales smoothly up to 60 open documents.
  const splitPool = docs
    .filter(
      (d) =>
        d.outstanding > 0 &&
        cents(d.outstanding) < cents(rowAmount) &&
        !input.rejectedSingles.has(pairingKeyFor(d.type, d.id)),
    )
    .sort((a, b) => {
      const aHit = resolvedContact !== null && a.contactId === resolvedContact.id ? 0 : 1;
      const bHit = resolvedContact !== null && b.contactId === resolvedContact.id ? 0 : 1;
      if (aHit !== bHit) return aHit - bHit;
      return (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999');
    })
    .slice(0, 60);

  const considerSplit = (combo: OpenDocument[]) => {
    const sum = combo.reduce((s, d) => s + cents(d.outstanding), 0);
    if (sum !== cents(rowAmount)) return;
    const targets = combo.map((d) => ({
      type: d.type,
      id: d.id,
      ref: d.ref,
      contactName: d.contactName,
      amount: round2(d.outstanding),
    }));
    if (input.rejectedSplits.has(splitKeyFor(targets))) return;
    if (targets.some((t) => input.rejectedSingles.has(pairingKeyFor(t.type, t.id)))) return;

    let score = 0.55;
    const reasons = [
      `${combo.length} open ${combo[0].type === 'invoice' ? 'invoices' : 'bills'} add up to exactly ${fmt(rowAmount)} — ${combo.map((d) => `${d.ref} ${fmt(d.outstanding)}`).join(' + ')}`,
    ];
    const payeeHits = combo.filter(
      (d) => resolvedContact !== null && resolvedContact.id === d.contactId
    ).length;
    if (payeeHits > 0) {
      score += Math.min(0.15, payeeHits * 0.05);
      reasons.push(`${payeeHits} of them ${payeeHits === 1 ? 'is' : 'are'} for ${resolvedContact!.name}`);
    }
    const mem = memoryBoostFor({
      memory,
      payeeDisplay: input.payeeDisplay,
      kind: combo[0].type,
      contactId: combo.length > 0 && combo.every((d) => d.contactId === combo[0].contactId) ? combo[0].contactId : null,
      contactName: combo[0].contactName,
    });
    score += mem.boost;
    if (mem.reason) reasons.push(mem.reason);

    push({ kind: 'split', targets, remainder: 0, score, reasons });
  };

  const { matches: exactSplitCombos } = findExactSubsets(
    splitPool.map((d) => ({ item: d, cents: cents(d.outstanding) })),
    cents(rowAmount),
    { minSize: 2, maxSize: 4, maxMatches: 24, maxNodes: 25_000 },
  );
  for (const combo of exactSplitCombos) {
    considerSplit(combo);
  }

  // ── Netted processor-fee / FX-spread deposits (1–4 open invoices) ──
  // Payment processors (Stripe, Square, PayPal, Shopify, Moneris, wire banks)
  // deposit gross_invoices − fee into the bank. We require strong corroboration
  // (processor signal, payee alignment, or exact-to-2¢ standard fee curve) so
  // widening exact subset-sum to a fee band never causes false positives.
  if (row.amount > 0) {
    const processorSignal = detectProcessorSignal(row.description, row.payeeGuess);
    const feePool = docs
      .filter(
        (d) =>
          d.type === 'invoice' &&
          d.outstanding > 0 &&
          !input.rejectedSingles.has(pairingKeyFor(d.type, d.id)),
      )
      .sort((a, b) => {
        const aHit = resolvedContact !== null && a.contactId === resolvedContact.id ? 0 : 1;
        const bHit = resolvedContact !== null && b.contactId === resolvedContact.id ? 0 : 1;
        if (aHit !== bHit) return aHit - bHit;
        return (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999');
      })
      .slice(0, 60);

    const { matches: nettedMatches } = findNettedFeeSubsets(
      feePool.map((d) => ({ item: d, cents: cents(d.outstanding) })),
      cents(rowAmount),
      processorSignal,
      { minSize: 1, maxSize: 4, maxMatches: 24, maxNodes: 25_000 },
    );

    for (const m of nettedMatches) {
      const targets = m.items.map((d) => ({
        type: d.type,
        id: d.id,
        ref: d.ref,
        contactName: d.contactName,
        amount: round2(d.outstanding),
      }));
      if (targets.length > 1 && input.rejectedSplits.has(splitKeyFor(targets))) continue;
      if (targets.some((t) => input.rejectedSingles.has(pairingKeyFor(t.type, t.id)))) continue;

      const payeeHits = m.items.filter(
        (d) => resolvedContact !== null && resolvedContact.id === d.contactId,
      ).length;
      const allPayeeMatch = resolvedContact !== null && payeeHits === m.items.length;

      // Strict anti-false-positive corroboration gate:
      const corroborated =
        (processorSignal !== null && (m.scheduleMatch !== null || payeeHits > 0)) ||
        allPayeeMatch ||
        (m.scheduleMatch?.isTightMatch === true && m.items.length === 1);
      if (!corroborated) continue;

      let score = 0.52;
      const grossAmount = round2(m.grossCents / 100);
      const feeAmount = round2(m.feeCents / 100);
      const reasons: string[] = [
        `${m.items.length === 1 ? m.items[0].ref : `${m.items.length} open invoices`} total ${fmt(grossAmount)} less ${fmt(feeAmount)} (${m.effectiveRatePct.toFixed(2)}%) fee = ${fmt(rowAmount)} net deposit`,
      ];

      if (processorSignal) {
        score += 0.08;
        reasons.push(`Statement matches ${processorSignal.provider} payout pattern`);
      }
      if (m.scheduleMatch) {
        score += m.scheduleMatch.isTightMatch ? 0.14 : 0.06;
        reasons.push(
          m.scheduleMatch.isTightMatch
            ? `Fee matches ${m.scheduleMatch.scheduleName} within $0.02`
            : `Fee is consistent with ${m.scheduleMatch.scheduleName}`,
        );
      }
      if (payeeHits > 0) {
        score += allPayeeMatch ? 0.12 : Math.min(0.09, payeeHits * 0.03);
        reasons.push(
          m.items.length === 1
            ? `Payee name in the description — ${resolvedContact!.name}`
            : `${payeeHits} of ${m.items.length} invoices are for ${resolvedContact!.name}`,
        );
      }
      const mem = memoryBoostFor({
        memory,
        payeeDisplay: input.payeeDisplay,
        kind: 'invoice',
        contactId: m.items.every((d) => d.contactId === m.items[0].contactId) ? m.items[0].contactId : null,
        contactName: m.items[0].contactName,
      });
      score += mem.boost;
      if (mem.reason) reasons.push(mem.reason);

      // Keep netted-fee proposals below perfect exact matches (0.86 ceiling)
      score = Math.min(0.86, score);

      push({
        kind: 'netted_fee',
        targets,
        remainder: 0,
        feeBreakdown: {
          grossAmount,
          netAmount: round2(rowAmount),
          feeAmount,
          effectiveRatePct: m.effectiveRatePct,
          matchedSchedule: m.scheduleMatch?.scheduleName ?? null,
          processorProvider: processorSignal?.provider ?? null,
        },
        score,
        reasons,
      });
    }
  }

  // ── Document + remainder (bill + fee, short-paid invoice) ─────────
  for (const doc of docs) {
    const remainder = round2(rowAmount - doc.outstanding);
    if (remainder <= 0 || cents(doc.outstanding) === cents(rowAmount)) continue;
    if (remainder >= doc.outstanding) continue; // remainder must be the smaller part
    if (input.rejectedSingles.has(pairingKeyFor(doc.type, doc.id))) continue;

    let score = 0.45;
    const reasons = [
      `${doc.ref} covers ${fmt(doc.outstanding)} of this ${row.amount > 0 ? 'deposit' : 'payment'}`,
      `${fmt(remainder)} remains — a fee or short-payment; confirming holds it on account`,
    ];
    const payeeHit = resolvedContact !== null && resolvedContact.id === doc.contactId;
    if (payeeHit) {
      score += 0.18;
      reasons.push(`Payee name in the description — ${resolvedContact!.name}`);
    }
    const mem = memoryBoostFor({
      memory,
      payeeDisplay: input.payeeDisplay,
      kind: doc.type,
      contactId: doc.contactId,
      contactName: doc.contactName,
    });
    score += mem.boost;
    if (mem.reason) reasons.push(mem.reason);

    push({
      kind: 'doc_remainder',
      targets: [
        { type: doc.type, id: doc.id, ref: doc.ref, contactName: doc.contactName, amount: round2(doc.outstanding) },
      ],
      remainder,
      score,
      reasons,
    });
  }

  // ── Active term-loan scheduled payments (Principal / Interest auto-split) ──
  if (row.amount < 0 && input.loanPayments && input.loanPayments.length > 0) {
    const loanMatches = matchLoanPayments({
      row: {
        date: row.date,
        description: row.description,
        amount: row.amount,
        payeeGuess: row.payeeGuess,
        reference: row.reference,
      },
      bankAccountGlCode: input.bankAccountGlCode ?? null,
      candidates: input.loanPayments,
      rejectedSingles: input.rejectedSingles,
    });
    for (const lm of loanMatches) {
      const mem = memoryBoostFor({
        memory,
        payeeDisplay: input.payeeDisplay,
        kind: 'loan_payment',
        contactId: null,
        journalSource: 'loan',
      });
      const reasons = mem.reason ? [...lm.reasons, mem.reason] : lm.reasons;
      push({
        kind: 'loan_payment',
        targets: [
          {
            type: 'loan_payment',
            id: lm.candidate.loanPaymentId,
            ref: `Loan Pmt #${lm.candidate.periodNumber}`,
            contactName: lm.candidate.lenderName,
            amount: lm.breakdown.actualAmount,
          },
        ],
        remainder: 0,
        loanBreakdown: lm.breakdown,
        score: lm.score + mem.boost,
        reasons,
      });
    }
  }

  proposals.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (KIND_ORDER[a.kind] !== KIND_ORDER[b.kind]) return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    return a.targets[0].ref.localeCompare(b.targets[0].ref);
  });

  return proposals.slice(0, input.maxProposals ?? 5);
}
