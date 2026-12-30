/**
 * Receipt match proposals — server loader (Dec 2026).
 *
 * Thin DB layer over the pure scorer (match.ts), mirroring
 * src/lib/recon/server.ts: loads the receipt, the candidate bank rows
 * (money out, not reconciled, not already carrying another receipt,
 * inside a date window around the receipt), and the reviewer's
 * dismissed pairings for this receipt. Confirming a proposal goes
 * through the EXISTING attach write path (service.attachReceipt) —
 * this module never links anything itself.
 */

import { db } from '@/lib/db';
import {
  proposeReceiptMatches,
  type ReceiptMatchCandidate,
  type ReceiptMatchKind,
  type ReceiptMatchProposal,
} from './match';
import { parseReceiptCurrency } from './parse';

const DAY_MS = 86400000;

/** Receipt anchor for the candidate window: OCR date, else arrival. */
function anchorOf(r: { ocrDate: Date | null; createdAt: Date }): Date {
  return r.ocrDate ?? r.createdAt;
}

function receiptCurrencyOf(r: any): string | null {
  const fromFields =
    r?.extractionFields && typeof r.extractionFields === 'object'
      ? (r.extractionFields as any)?.currency?.value
      : null;
  if (typeof fromFields === 'string' && fromFields.trim()) return fromFields.trim().toUpperCase();
  return typeof r?.ocrRawText === 'string' ? parseReceiptCurrency(r.ocrRawText) : null;
}

async function loadCandidates(
  companyId: string,
  from: Date,
  to: Date,
): Promise<ReceiptMatchCandidate[]> {
  const rows = await db.transaction.findMany({
    where: {
      companyId,
      amount: { lt: 0 },
      status: { notIn: ['reconciled', 'voided'] },
      date: { gte: from, lte: to },
      receipts: { none: {} },
    },
    orderBy: { date: 'desc' },
    take: 200,
    include: { account: { select: { name: true, currency: true } } },
  });
  return rows.map((t) => ({
    id: t.id,
    date: t.date.toISOString().slice(0, 10),
    description: t.description,
    merchant: t.merchant,
    amount: Number(t.amount),
    accountName: t.account?.name ?? null,
    currency: t.currency || t.account?.currency || 'CAD',
  }));
}

async function rejectedIdsFor(companyId: string, receiptId: string): Promise<Set<string>> {
  const rows = await (db as any).receiptMatchRejection.findMany({
    where: { companyId, receiptId },
    select: { transactionId: true },
  });
  return new Set<string>(rows.map((r: any) => r.transactionId as string));
}

export interface LoadedReceiptProposals {
  proposals: ReceiptMatchProposal[];
  alreadyAttached: boolean;
}

/** Ranked proposals for ONE receipt (the match-proposals route). */
export async function loadReceiptMatchProposals(
  companyId: string,
  receiptId: string,
): Promise<LoadedReceiptProposals | null> {
  const receipt = await (db as any).receipt.findFirst({
    where: { id: receiptId, companyId },
  });
  if (!receipt) return null;
  if (receipt.transactionId) return { proposals: [], alreadyAttached: true };
  if (receipt.ocrTotal === null || receipt.ocrTotal === undefined) {
    return { proposals: [], alreadyAttached: false };
  }

  const anchor = anchorOf(receipt);
  const candidates = await loadCandidates(
    companyId,
    new Date(anchor.getTime() - 21 * DAY_MS),
    new Date(anchor.getTime() + 7 * DAY_MS),
  );
  const proposals = proposeReceiptMatches({
    receipt: {
      total: Number(receipt.ocrTotal),
      date: receipt.ocrDate ? receipt.ocrDate.toISOString().slice(0, 10) : null,
      merchant: receipt.ocrMerchant ?? null,
      currency: receiptCurrencyOf(receipt),
      rawText: receipt.ocrRawText ?? null,
    },
    candidates,
    rejectedIds: await rejectedIdsFor(companyId, receiptId),
  });
  return { proposals, alreadyAttached: false };
}

/** Record a reviewer dismissal so the pairing is never re-proposed. */
export async function recordReceiptMatchRejection(opts: {
  companyId: string;
  receiptId: string;
  transactionId: string;
  reason?: string | null;
  userId?: string | null;
}): Promise<void> {
  await (db as any).receiptMatchRejection.upsert({
    where: { receiptId_transactionId: { receiptId: opts.receiptId, transactionId: opts.transactionId } },
    create: {
      companyId: opts.companyId,
      receiptId: opts.receiptId,
      transactionId: opts.transactionId,
      reason: opts.reason ?? null,
      decidedBy: opts.userId ?? null,
    },
    update: {},
  });
}

export type ReceiptMatchState =
  | { state: 'confirmed'; transactionId: string }
  | {
      state: 'proposed';
      transactionId: string;
      matchKind?: ReceiptMatchKind;
      tipAmount?: number | null;
      impliedFxRate?: number | null;
      score: number;
      confidence: number;
      tier: 'high' | 'likely';
      reasons: string[];
      transaction: ReceiptMatchProposal['transaction'];
    }
  | { state: 'none' };

/**
 * Proposal state for a page of receipts (list/detail enrichment):
 * 'confirmed' when the receipt is attached, 'proposed' with the best
 * candidate when the scorer finds one, else 'none'. One candidate
 * pool and one rejection query serve the whole page.
 */
export async function matchStatesForReceipts(
  companyId: string,
  rows: any[],
): Promise<Map<string, ReceiptMatchState>> {
  const states = new Map<string, ReceiptMatchState>();
  const open = rows.filter((r) => !r.transactionId && r.ocrTotal !== null && r.ocrTotal !== undefined);
  for (const r of rows) {
    states.set(
      r.id,
      r.transactionId ? { state: 'confirmed', transactionId: r.transactionId } : { state: 'none' },
    );
  }
  if (open.length === 0) return states;

  const anchors = open.map((r) => anchorOf(r).getTime());
  const candidates = await loadCandidates(
    companyId,
    new Date(Math.min(...anchors) - 21 * DAY_MS),
    new Date(Math.max(...anchors) + 7 * DAY_MS),
  );
  const rejections = await (db as any).receiptMatchRejection.findMany({
    where: { companyId, receiptId: { in: open.map((r) => r.id) } },
    select: { receiptId: true, transactionId: true },
  });
  const rejectedByReceipt = new Map<string, Set<string>>();
  for (const rej of rejections as any[]) {
    if (!rejectedByReceipt.has(rej.receiptId)) rejectedByReceipt.set(rej.receiptId, new Set());
    rejectedByReceipt.get(rej.receiptId)!.add(rej.transactionId);
  }

  for (const r of open) {
    const proposals = proposeReceiptMatches({
      receipt: {
        total: Number(r.ocrTotal),
        date: r.ocrDate ? r.ocrDate.toISOString().slice(0, 10) : null,
        merchant: r.ocrMerchant ?? null,
        currency: receiptCurrencyOf(r),
        rawText: r.ocrRawText ?? null,
      },
      candidates,
      rejectedIds: rejectedByReceipt.get(r.id) ?? new Set<string>(),
      maxProposals: 1,
    });
    const best = proposals[0];
    if (best) {
      states.set(r.id, {
        state: 'proposed',
        transactionId: best.transactionId,
        matchKind: best.matchKind,
        tipAmount: best.tipAmount ?? null,
        impliedFxRate: best.impliedFxRate ?? null,
        score: best.score,
        confidence: best.confidence,
        tier: best.tier,
        reasons: best.reasons,
        transaction: best.transaction,
      });
    }
  }
  return states;
}
