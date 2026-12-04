/**
 * Receipt→transaction match proposals (Dec 2026) — the mirror of the
 * reconciliation assistant: an OCR'd receipt in the inbox proposes the
 * bank row it documents, scored on amount + date proximity + vendor
 * similarity. Propose-only; confirming is the existing attach path,
 * dismissing is recorded and never re-proposed.
 *
 * Part 1 pins the migration/schema shape. Part 2 pins the pure
 * scorer. Part 3 pins the server loader against a mocked db (window,
 * attached receipts, recorded rejections).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

jest.mock('@/lib/db', () => ({
  db: {
    receipt: { findFirst: jest.fn() },
    transaction: { findMany: jest.fn() },
    receiptMatchRejection: { findMany: jest.fn(), upsert: jest.fn() },
  },
}));

import { db } from '@/lib/db';
import { proposeReceiptMatches, type ReceiptMatchCandidate } from '@/lib/receipts/match';
import { loadReceiptMatchProposals, recordReceiptMatchRejection } from '@/lib/receipts/match-server';

const mockDb = db as any;

const candidate = (over: Partial<ReceiptMatchCandidate> = {}): ReceiptMatchCandidate => ({
  id: 'tx_1',
  date: '2026-11-05',
  description: 'STAPLES #123 CALGARY',
  merchant: null,
  amount: -57.5,
  accountName: 'Chequing',
  ...over,
});

describe('receipt matching — migration and schema', () => {
  const migration = readFileSync(
    resolve('prisma/migrations/20261204120000_receipt_magic_inbox/migration.sql'),
    'utf8',
  );
  const schema = readFileSync(resolve('prisma/schema.prisma'), 'utf8');

  test('migration creates the rejection table with cascading keys and a unique pair', () => {
    expect(migration).toMatch(/CREATE TABLE "ReceiptMatchRejection"/);
    expect(migration).toMatch(
      /CREATE UNIQUE INDEX "ReceiptMatchRejection_receiptId_transactionId_key" ON "ReceiptMatchRejection"\("receiptId", "transactionId"\)/,
    );
    expect(migration).toMatch(/"ReceiptMatchRejection_receiptId_fkey" FOREIGN KEY \("receiptId"\) REFERENCES "Receipt"\("id"\) ON DELETE CASCADE/);
    expect(migration).toMatch(/"ReceiptMatchRejection_transactionId_fkey" FOREIGN KEY \("transactionId"\) REFERENCES "Transaction"\("id"\) ON DELETE CASCADE/);
    expect(migration).not.toMatch(/\b(?:DROP\s+(?:TABLE|COLUMN)|TRUNCATE|DELETE\s+FROM)/i);
  });

  test('schema carries the model, the unique pair, and the relations', () => {
    expect(schema).toMatch(/model ReceiptMatchRejection \{/);
    expect(schema).toMatch(/@@unique\(\[receiptId, transactionId\]\)/);
    expect(schema).toMatch(/receiptMatchRejections\s+ReceiptMatchRejection\[\]/);
    expect(schema).toMatch(/matchRejections\s+ReceiptMatchRejection\[\]/);
  });
});

describe('receipt matching — pure scorer', () => {
  const receipt = { total: 57.5, date: '2026-11-05', merchant: 'STAPLES' };

  test('exact amount + same day + merchant in the description scores high', () => {
    const proposals = proposeReceiptMatches({ receipt, candidates: [candidate()] });
    expect(proposals).toHaveLength(1);
    expect(proposals[0].transactionId).toBe('tx_1');
    expect(proposals[0].score).toBeGreaterThanOrEqual(0.9);
    expect(proposals[0].tier).toBe('high');
    expect(proposals[0].reasons.join(' ')).toMatch(/Same amount/);
  });

  test('exact amount alone still proposes, at the likely tier', () => {
    const proposals = proposeReceiptMatches({
      receipt: { total: 57.5, date: null, merchant: null },
      candidates: [candidate({ description: 'POS PURCHASE 8841', date: '2026-11-19' })],
    });
    expect(proposals).toHaveLength(1);
    expect(proposals[0].tier).toBe('likely');
  });

  test('a small amount difference proposes lower, with the difference named', () => {
    const proposals = proposeReceiptMatches({
      receipt,
      candidates: [candidate({ amount: -57.0 })],
    });
    expect(proposals).toHaveLength(1);
    expect(proposals[0].score).toBeLessThan(0.9);
    expect(proposals[0].reasons.join(' ')).toMatch(/off by 0\.50/);
  });

  test('a large amount difference never proposes', () => {
    const proposals = proposeReceiptMatches({
      receipt,
      candidates: [candidate({ amount: -97.5 })],
    });
    expect(proposals).toHaveLength(0);
  });

  test('rows more than 21 days from the receipt date are excluded', () => {
    const proposals = proposeReceiptMatches({
      receipt,
      candidates: [candidate({ date: '2026-12-05' })],
    });
    expect(proposals).toHaveLength(0);
  });

  test('money-in rows are never proposed for a receipt', () => {
    const proposals = proposeReceiptMatches({
      receipt,
      candidates: [candidate({ amount: 57.5 })],
    });
    expect(proposals).toHaveLength(0);
  });

  test('dismissed pairings are never re-proposed', () => {
    const proposals = proposeReceiptMatches({
      receipt,
      candidates: [candidate()],
      rejectedIds: new Set(['tx_1']),
    });
    expect(proposals).toHaveLength(0);
  });

  test('proposals rank strongest first', () => {
    const proposals = proposeReceiptMatches({
      receipt,
      candidates: [
        candidate({ id: 'tx_weak', description: 'POS PURCHASE 8841' }),
        candidate({ id: 'tx_strong' }),
      ],
    });
    expect(proposals.map((p) => p.transactionId)).toEqual(['tx_strong', 'tx_weak']);
  });

  test('a receipt without a total proposes nothing', () => {
    const proposals = proposeReceiptMatches({
      receipt: { total: 0, date: '2026-11-05', merchant: 'STAPLES' },
      candidates: [candidate()],
    });
    expect(proposals).toHaveLength(0);
  });
});

describe('receipt matching — server loader', () => {
  const receiptRow = {
    id: 'rcpt_1',
    companyId: 'co_1',
    transactionId: null,
    ocrTotal: 57.5,
    ocrDate: new Date('2026-11-05T12:00:00Z'),
    ocrMerchant: 'STAPLES',
    createdAt: new Date('2026-11-06T12:00:00Z'),
  };
  const txRow = {
    id: 'tx_1',
    date: new Date('2026-11-05T12:00:00Z'),
    description: 'STAPLES #123 CALGARY',
    merchant: null,
    amount: -57.5,
    account: { name: 'Chequing' },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockDb.receiptMatchRejection.findMany.mockResolvedValue([]);
  });

  test('loads candidates in the window and returns the ranked proposal', async () => {
    mockDb.receipt.findFirst.mockResolvedValue(receiptRow);
    mockDb.transaction.findMany.mockResolvedValue([txRow]);
    const loaded = await loadReceiptMatchProposals('co_1', 'rcpt_1');
    expect(loaded).not.toBeNull();
    expect(loaded!.alreadyAttached).toBe(false);
    expect(loaded!.proposals).toHaveLength(1);
    expect(loaded!.proposals[0].transactionId).toBe('tx_1');
    // Candidate query: money out, unreconciled/unvoided, receipt-free.
    const where = mockDb.transaction.findMany.mock.calls[0][0].where;
    expect(where.amount).toEqual({ lt: 0 });
    expect(where.status).toEqual({ notIn: ['reconciled', 'voided'] });
    expect(where.receipts).toEqual({ none: {} });
  });

  test('an attached receipt short-circuits with no proposals', async () => {
    mockDb.receipt.findFirst.mockResolvedValue({ ...receiptRow, transactionId: 'tx_9' });
    const loaded = await loadReceiptMatchProposals('co_1', 'rcpt_1');
    expect(loaded).toEqual({ proposals: [], alreadyAttached: true });
    expect(mockDb.transaction.findMany).not.toHaveBeenCalled();
  });

  test('recorded rejections suppress the proposal', async () => {
    mockDb.receipt.findFirst.mockResolvedValue(receiptRow);
    mockDb.transaction.findMany.mockResolvedValue([txRow]);
    mockDb.receiptMatchRejection.findMany.mockResolvedValue([{ transactionId: 'tx_1' }]);
    const loaded = await loadReceiptMatchProposals('co_1', 'rcpt_1');
    expect(loaded!.proposals).toHaveLength(0);
  });

  test('a missing receipt returns null', async () => {
    mockDb.receipt.findFirst.mockResolvedValue(null);
    expect(await loadReceiptMatchProposals('co_1', 'nope')).toBeNull();
  });

  test('recording a rejection upserts on the unique pair', async () => {
    mockDb.receiptMatchRejection.upsert.mockResolvedValue({});
    await recordReceiptMatchRejection({
      companyId: 'co_1',
      receiptId: 'rcpt_1',
      transactionId: 'tx_1',
      userId: 'user_1',
    });
    expect(mockDb.receiptMatchRejection.upsert).toHaveBeenCalledWith({
      where: { receiptId_transactionId: { receiptId: 'rcpt_1', transactionId: 'tx_1' } },
      create: expect.objectContaining({ companyId: 'co_1', receiptId: 'rcpt_1', transactionId: 'tx_1', decidedBy: 'user_1' }),
      update: {},
    });
  });
});
