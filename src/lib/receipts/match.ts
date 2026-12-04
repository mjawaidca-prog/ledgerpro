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

export interface ReceiptMatchReceipt {
  total: number; // tax-inclusive total read from the receipt
  date: string | null; // YYYY-MM-DD, when OCR found one
  merchant: string | null;
}

export interface ReceiptMatchCandidate {
  id: string;
  date: string; // YYYY-MM-DD
  description: string;
  merchant: string | null;
  amount: number; // signed: outflow < 0
  accountName: string | null;
}

export interface ReceiptMatchProposal {
  transactionId: string;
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

  const scored: { proposal: ReceiptMatchProposal; dateGap: number }[] = [];

  for (const tx of candidates) {
    if (rejected.has(tx.id)) continue;
    const txAmount = Math.abs(tx.amount);
    if (tx.amount >= 0 || txAmount <= 0) continue; // receipts document money out

    const diff = round2(Math.abs(txAmount - total));
    let score: number;
    const reasons: string[] = [];

    if (cents(txAmount) === cents(total)) {
      score = 0.62;
      reasons.push(`Same amount — ${fmt(total)}`);
    } else if (diff <= 1.0) {
      score = 0.45;
      reasons.push(
        `Amount is close — receipt ${fmt(total)} vs bank row ${fmt(txAmount)} (off by ${fmt(diff)})`,
      );
    } else if (total > 0 && diff / total <= 0.02) {
      score = 0.4;
      reasons.push(
        `Amount is close — receipt ${fmt(total)} vs bank row ${fmt(txAmount)} (off by ${fmt(diff)})`,
      );
    } else {
      continue;
    }

    let dateGap: number | null = null;
    if (receipt.date) {
      dateGap = dayDiff(receipt.date, tx.date);
      if (dateGap > 21) continue; // too far apart to be the same purchase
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

    if (receipt.merchant) {
      const merchant = normalizeName(receipt.merchant);
      const txMerchant = tx.merchant ? normalizeName(tx.merchant) : '';
      const description = normalizeName(tx.description);
      if (
        merchant.length >= 3 &&
        (txMerchant === merchant || description.includes(merchant) || merchant.includes(txMerchant) && txMerchant.length >= 3)
      ) {
        score += 0.2;
        reasons.push(`Merchant matches this bank line — "${receipt.merchant}"`);
      } else {
        const overlap = Math.max(
          tokenOverlap(receipt.merchant, tx.merchant ?? ''),
          tokenOverlap(receipt.merchant, tx.description),
        );
        if (overlap >= 0.5) {
          score += 0.16;
          reasons.push(`Merchant name matches this bank line — "${receipt.merchant}"`);
        } else if (overlap >= 0.25) {
          score += 0.08;
          reasons.push(`Merchant name is similar to this bank line — "${receipt.merchant}"`);
        }
      }
    }

    const finalScore = Math.min(0.98, round2(score));
    if (finalScore < 0.5) continue;
    scored.push({
      proposal: {
        transactionId: tx.id,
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
