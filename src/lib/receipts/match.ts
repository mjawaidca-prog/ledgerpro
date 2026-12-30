/**
 * Receipt→transaction match proposals — the pure scorer (Dec 2026).
 *
 * The mirror image of the reconciliation assistant (src/lib/recon):
 * that engine starts from a bank row and proposes what it settles;
 * this one starts from an OCR'd receipt in the inbox and proposes the
 * bank row it documents. Same idiom — ranked proposals with a
 * confidence and plain-language reasons, propose-only: a human
 * confirms (attach) or dismisses (recorded, never re-proposed).
 * Nothing here posts or links anything.
 *
 * Signals, cheapest and most reliable first: amount (exact to the
 * cent is the strong case; a small difference still proposes, scored
 * lower, with the difference named) → date proximity → vendor-name
 * similarity against the row's merchant/description.
 *
 * Pure: plain data in, proposals out. The DB loader lives in
 * match-server.ts.
 */

import { normalizePayeeName } from '@/lib/ai/payee-normalize';

export type ReceiptMatchKind = 'exact' | 'close' | 'tip_adjusted' | 'fx_converted';

export interface ReceiptMatchReceipt {
  total: number; // tax-inclusive total read from the receipt
  date: string | null; // YYYY-MM-DD, when OCR found one
  merchant: string | null;
  /** Optional receipt currency cue ('CAD' | 'USD') for cross-border FX matching. */
  currency?: string | null;
  /** Optional raw OCR text used for hospitality/tip eligibility cues. */
  rawText?: string | null;
}

export interface ReceiptMatchCandidate {
  id: string;
  date: string; // YYYY-MM-DD
  description: string;
  merchant: string | null;
  amount: number; // signed: outflow < 0
  accountName: string | null;
  /** Optional bank account currency (defaults to 'CAD'). */
  currency?: string | null;
}

export interface ReceiptMatchProposal {
  transactionId: string;
  matchKind?: ReceiptMatchKind;
  /** Inferred tip delta when `matchKind === 'tip_adjusted'`. */
  tipAmount?: number | null;
  /** Implied bankCurrency/receiptCurrency FX rate when `matchKind === 'fx_converted'`. */
  impliedFxRate?: number | null;
  score: number;
  confidence: number; // 0–1, mirrors score
  tier: 'high' | 'likely';
  reasons: string[];
  transaction: {
    id: string;
    date: string;
    description: string;
    amount: number;
    accountName: string | null;
  };
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const cents = (n: number): number => Math.round(n * 100);
const fmt = (n: number): string =>
  Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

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

const normalizeName = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();

const TIP_ELIGIBLE_RE =
  /\b(restaurant|cafe|café|coffee|bistro|grill|bar\b|pub\b|diner|pizza|sushi|steakhouse|bakery|catering|taxi|cab|uber|lyft|salon|barber|spa|earls|cactus\s*club|joey|moxie|keg|boston\s*pizza|server|table|dine[\s-]?in|gratuity|tip)\b/i;

function computeMerchantScore(
  receiptMerchant: string | null,
  tx: ReceiptMatchCandidate,
): { bonus: number; strong: boolean; reason: string | null } {
  if (!receiptMerchant) return { bonus: 0, strong: false, reason: null };

  const merchant = normalizeName(receiptMerchant);
  const txMerchant = tx.merchant ? normalizeName(tx.merchant) : '';
  const description = normalizeName(tx.description);

  const normRec = (normalizePayeeName(receiptMerchant) ?? '').toUpperCase();
  const normTxMerch = (normalizePayeeName(tx.merchant) ?? '').toUpperCase();
  const normTxDesc = (normalizePayeeName(tx.description) ?? '').toUpperCase();

  const exactDirect =
    merchant.length >= 3 &&
    (txMerchant === merchant ||
      description.includes(merchant) ||
      (txMerchant.length >= 3 && merchant.includes(txMerchant)));

  const exactNormalized =
    normRec.length >= 3 &&
    (normTxMerch === normRec ||
      normTxDesc.includes(normRec) ||
      (normTxMerch.length >= 3 && normRec.includes(normTxMerch)) ||
      (normTxDesc.length >= 3 && normRec.includes(normTxDesc)));

  if (exactDirect || exactNormalized) {
    return {
      bonus: 0.2,
      strong: true,
      reason: `Merchant matches this bank line — "${receiptMerchant}"`,
    };
  }

  const overlap = Math.max(
    tokenOverlap(receiptMerchant, tx.merchant ?? ''),
    tokenOverlap(receiptMerchant, tx.description),
    normRec && normTxDesc ? tokenOverlap(normRec, normTxDesc) : 0,
  );
  if (overlap >= 0.5) {
    return {
      bonus: 0.16,
      strong: true,
      reason: `Merchant name matches this bank line — "${receiptMerchant}"`,
    };
  }
  if (overlap >= 0.25) {
    return {
      bonus: 0.08,
      strong: false,
      reason: `Merchant name is similar to this bank line — "${receiptMerchant}"`,
    };
  }
  return { bonus: 0, strong: false, reason: null };
}

export function proposeReceiptMatches(input: {
  receipt: ReceiptMatchReceipt;
  candidates: ReceiptMatchCandidate[];
  /** Transaction ids the reviewer already dismissed for this receipt. */
  rejectedIds?: Set<string>;
  maxProposals?: number;
}): ReceiptMatchProposal[] {
  const { receipt, candidates } = input;
  const rejected = input.rejectedIds ?? new Set<string>();
  const total = Math.abs(receipt.total);
  if (!total || total <= 0) return [];

  const receiptCurrency = (receipt.currency ?? '').toUpperCase() || null;
  const isTipEligible = TIP_ELIGIBLE_RE.test(`${receipt.merchant ?? ''} ${receipt.rawText ?? ''}`);
  const scored: { proposal: ReceiptMatchProposal; dateGap: number }[] = [];

  for (const tx of candidates) {
    if (rejected.has(tx.id)) continue;
    const txAmount = Math.abs(tx.amount);
    if (tx.amount >= 0 || txAmount <= 0) continue; // receipts document money out

    const dateGap = receipt.date ? dayDiff(receipt.date, tx.date) : null;
    if (dateGap !== null && dateGap > 21) continue; // too far apart to be the same purchase

    const merch = computeMerchantScore(receipt.merchant, tx);
    const diff = round2(Math.abs(txAmount - total));
    const txCurrency = (tx.currency ?? 'CAD').toUpperCase();

    let matchKind: ReceiptMatchKind;
    let score: number;
    let tipAmount: number | null = null;
    let impliedFxRate: number | null = null;
    const reasons: string[] = [];

    if (cents(txAmount) === cents(total)) {
      matchKind = 'exact';
      score = 0.62;
      reasons.push(`Same amount — ${fmt(total)}`);
    } else if (diff <= 1.0) {
      matchKind = 'close';
      score = 0.45;
      reasons.push(
        `Amount is close — receipt ${fmt(total)} vs bank row ${fmt(txAmount)} (off by ${fmt(diff)})`,
      );
    } else if (total > 0 && diff / total <= 0.02) {
      matchKind = 'close';
      score = 0.4;
      reasons.push(
        `Amount is close — receipt ${fmt(total)} vs bank row ${fmt(txAmount)} (off by ${fmt(diff)})`,
      );
    } else if (
      // Cross-border USD receipt clearing on a CAD bank/card account (1.18x–1.58x FX corridor)
      receiptCurrency === 'USD' &&
      txCurrency === 'CAD' &&
      txAmount > total &&
      txAmount / total >= 1.18 &&
      txAmount / total <= 1.58 &&
      merch.strong &&
      (dateGap === null || dateGap <= 7)
    ) {
      matchKind = 'fx_converted';
      impliedFxRate = Math.round((txAmount / total) * 10000) / 10000;
      score = 0.56;
      reasons.push(
        `Cross-border USD→CAD match — USD ${fmt(total)} cleared as CAD ${fmt(txAmount)} (~${impliedFxRate.toFixed(4)} FX)`,
      );
    } else if (
      // Corroborated hospitality/service tip delta (+5% to +30% above pre-tip receipt total)
      txAmount > total &&
      (txAmount - total) / total >= 0.05 &&
      (txAmount - total) / total <= 0.30 &&
      merch.strong &&
      (dateGap === null || dateGap <= 5) &&
      (isTipEligible || TIP_ELIGIBLE_RE.test(tx.description))
    ) {
      matchKind = 'tip_adjusted';
      tipAmount = round2(txAmount - total);
      const tipPct = ((tipAmount / total) * 100).toFixed(1);
      score = 0.56;
      reasons.push(
        `Tip-adjusted match — receipt ${fmt(total)} + ${fmt(tipAmount)} tip (${tipPct}%) = bank row ${fmt(txAmount)}`,
      );
    } else {
      continue;
    }

    if (dateGap !== null) {
      if (dateGap === 0) {
        score += 0.12;
        reasons.push(`Bank line is dated the same day as the receipt — ${tx.date}`);
      } else if (dateGap <= 3) {
        score += 0.08;
        reasons.push(`Bank line is dated ${tx.date} — within 3 days of the receipt`);
      } else if (dateGap <= 7) {
        score += 0.04;
        reasons.push(`Bank line is dated ${tx.date} — within a week of the receipt`);
      }
    }

    if (merch.bonus > 0 && merch.reason) {
      score += merch.bonus;
      reasons.push(merch.reason);
    }

    const finalScore = Math.min(0.98, round2(score));
    if (finalScore < 0.5) continue;
    scored.push({
      proposal: {
        transactionId: tx.id,
        matchKind,
        tipAmount,
        impliedFxRate,
        score: finalScore,
        confidence: finalScore,
        tier: finalScore >= 0.8 ? 'high' : 'likely',
        reasons,
        transaction: {
          id: tx.id,
          date: tx.date,
          description: tx.description,
          amount: tx.amount,
          accountName: tx.accountName,
        },
      },
      dateGap: dateGap ?? 99,
    });
  }

  scored.sort((a, b) => {
    if (b.proposal.score !== a.proposal.score) return b.proposal.score - a.proposal.score;
    return a.dateGap - b.dateGap;
  });

  return scored.slice(0, input.maxProposals ?? 5).map((s) => s.proposal);
}
