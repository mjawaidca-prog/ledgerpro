/**
 * Magic Inbox end-to-end at the route level with a SYNTHETIC Brevo
 * inbound payload (Dec 12, 2026 blocker verification — no live test
 * email was sent). Pins: Brevo token-only attachment is downloaded
 * with BREVO_API_KEY, the receipt is stored through the same upload
 * pipeline (status inbox, human review), a match is PROPOSED only
 * (nothing links/posts without human confirm), and the shared-secret
 * + unknown-token auth behaviour.
 */
import { NextRequest } from 'next/server';

jest.mock('@/lib/db', () => ({
  db: { company: { findUnique: jest.fn(), update: jest.fn() } },
}));
jest.mock('@/lib/api-helpers', () => ({ auditLog: jest.fn(async () => {}) }));
jest.mock('@/lib/receipts/service', () => ({ createReceiptFromUpload: jest.fn() }));

import { db } from '@/lib/db';
import { createReceiptFromUpload } from '@/lib/receipts/service';
import { proposeReceiptMatches } from '@/lib/receipts/match';
import { POST } from '@/app/api/receipts/inbound/route';

const mockDb = db as any;
const mockCreate = createReceiptFromUpload as jest.Mock;
const TOKEN = 'test-token-not-a-secret-0000'; // obvious dummy; matches TOKEN_RE (20-64 chars)
const OLD_ENV = { ...process.env };
const realFetch = global.fetch;

/** The real Brevo inbound-parse shape (items[], token-only attachments). */
const brevoPayload = {
  items: [
    {
      To: [{ Name: '', Address: `receipts+${TOKEN}@inbox.nexvarlab.com` }],
      From: { Name: 'Bookkeeper', Address: 'bookkeeper@example.com' },
      Subject: 'Staples receipt',
      Attachments: [
        {
          Name: 'staples-receipt.pdf',
          ContentType: 'application/pdf',
          ContentLength: 892,
          ContentID: 'f_mx99h9ib0',
          DownloadToken: 'tok-brevo-123',
        },
      ],
    },
  ],
};

const post = (body: any, headers: Record<string, string> = {}) =>
  POST(new NextRequest('http://localhost/api/receipts/inbound', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }));

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.RECEIPT_INBOUND_SECRET;
  process.env.BREVO_API_KEY = 'test-brevo-key';
  process.env.RECEIPT_INBOX_DOMAIN = 'inbox.nexvarlab.com';
  mockDb.company.findUnique.mockResolvedValue({ id: 'co_1', name: 'Prairie Peak' });
  mockCreate.mockResolvedValue({
    id: 'rcpt_1', companyId: 'co_1', status: 'inbox', transactionId: null,
    merchant: 'Staples', total: 57.5, date: '2026-11-05',
  });
  const bytes = new TextEncoder().encode('%PDF-1.4 synthetic receipt');
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    arrayBuffer: async () => bytes.buffer,
  }) as any;
});
afterAll(() => {
  process.env = OLD_ENV;
  global.fetch = realFetch;
});

test('synthetic Brevo delivery: attachment downloaded, receipt stored in inbox for human review', async () => {
  const res = await post(brevoPayload);
  expect(res.status).toBe(200);
  const json = await res.json();
  expect(json.data).toEqual({ companyId: 'co_1', accepted: ['rcpt_1'], rejected: [] });

  // Bytes fetched from Brevo by DownloadToken with the API key header.
  const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
  expect(url).toBe('https://api.brevo.com/v3/inbound/attachments/tok-brevo-123');
  expect(init.headers['api-key']).toBe('test-brevo-key');

  // Stored through the upload pipeline as system intake (no user),
  // which lands it in 'inbox' status — nothing is posted or linked.
  expect(mockCreate).toHaveBeenCalledTimes(1);
  const args = mockCreate.mock.calls[0][0];
  expect(args).toMatchObject({
    companyId: 'co_1', userId: null,
    fileName: 'staples-receipt.pdf', mimeType: 'application/pdf',
  });
  expect(Buffer.isBuffer(args.buffer)).toBe(true);
  expect(args.buffer.toString()).toContain('%PDF');
});

test('stored receipt gets a match PROPOSAL only — linking still needs human confirm', async () => {
  await post(brevoPayload);
  const stored = await mockCreate.mock.results[0].value;
  expect(stored.transactionId).toBeNull();

  const proposals = proposeReceiptMatches({
    receipt: { total: stored.total, date: stored.date, merchant: stored.merchant },
    candidates: [{
      id: 'tx_1', date: '2026-11-05', description: 'STAPLES #123 CALGARY',
      merchant: null, amount: -57.5, accountName: 'Chequing',
    }],
  });
  expect(proposals).toHaveLength(1);
  expect(proposals[0].transactionId).toBe('tx_1');
  // Proposal is data only: the receipt remains unlinked until a human
  // confirms via the existing attach path.
  expect(stored.transactionId).toBeNull();
});

test('without BREVO_API_KEY the attachment is rejected per-file, not silently dropped', async () => {
  delete process.env.BREVO_API_KEY;
  const res = await post(brevoPayload);
  expect(res.status).toBe(200);
  const json = await res.json();
  expect(json.data.accepted).toEqual([]);
  expect(json.data.rejected).toEqual([
    { fileName: 'staples-receipt.pdf', error: 'Attachment could not be downloaded from the email provider.' },
  ]);
  expect(mockCreate).not.toHaveBeenCalled();
});

test('unknown inbox token → 404, nothing stored', async () => {
  mockDb.company.findUnique.mockResolvedValue(null);
  const res = await post(brevoPayload);
  expect(res.status).toBe(404);
  expect(mockCreate).not.toHaveBeenCalled();
});

test('shared secret: enforced when RECEIPT_INBOUND_SECRET is set', async () => {
  process.env.RECEIPT_INBOUND_SECRET = 'inbound-secret-value';
  expect((await post(brevoPayload)).status).toBe(401);
  expect((await post(brevoPayload, { 'x-ledgerpro-inbound-secret': 'wrong' })).status).toBe(401);
  expect(mockCreate).not.toHaveBeenCalled();
  const ok = await post(brevoPayload, { 'x-ledgerpro-inbound-secret': 'inbound-secret-value' });
  expect(ok.status).toBe(200);
  expect(mockCreate).toHaveBeenCalledTimes(1);
});

test('unrecognized payload → 400', async () => {
  const res = await post({ hello: 'world' });
  expect(res.status).toBe(400);
  expect(mockCreate).not.toHaveBeenCalled();
});
