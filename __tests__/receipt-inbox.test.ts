/**
 * Magic Inbox (Dec 2026) — each company gets a permanent email-in
 * receipt address (receipts+<token>@<domain>); an email provider posts
 * deliveries to the public /api/receipts/inbound endpoint, which
 * resolves the company from the token and runs each attachment through
 * the existing receipt pipeline.
 *
 * Part 1 pins the migration/schema/middleware shape — including the
 * middleware exemption for the inbound route (the Dec 1, 2026 Stripe
 * webhook lesson: without it withAuth redirects the provider's POSTs
 * to sign-in and deliveries silently never land) and the deliberate
 * NON-exemption of the address-minting endpoint.
 * Part 2 pins the pure helpers: token extraction, address building,
 * provider-payload normalization, the shared-secret check.
 * Part 3 pins company resolution/minting against a mocked db.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

jest.mock('@/lib/db', () => ({
  db: {
    company: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
  },
}));

import { db } from '@/lib/db';
import {
  extractInboxToken,
  inboxAddressForToken,
  normalizeInboundPayload,
  downloadBrevoAttachment,
  guessMimeType,
  inboundSecretOk,
  getOrCreateInboxAddress,
  rotateInboxAddress,
  resolveInboxCompany,
} from '@/lib/receipts/inbox';

const mockDb = db as any;
const TOKEN = 'abcDEF123-_xyzABC456defGHI789jkl'; // 32 base64url chars

describe('magic inbox — migration, schema, middleware', () => {
  const migration = readFileSync(
    resolve('prisma/migrations/20261204120000_receipt_magic_inbox/migration.sql'),
    'utf8',
  );
  const schema = readFileSync(resolve('prisma/schema.prisma'), 'utf8');

  test('migration adds the unique inbox token column to Company', () => {
    expect(migration).toMatch(/ALTER TABLE "Company" ADD COLUMN "receiptInboxToken" TEXT/);
    expect(migration).toMatch(/CREATE UNIQUE INDEX "Company_receiptInboxToken_key" ON "Company"\("receiptInboxToken"\)/);
    expect(migration).not.toMatch(/\b(?:DROP\s+(?:TABLE|COLUMN)|TRUNCATE|DELETE\s+FROM)/i);
  });

  test('schema carries the token and the relation', () => {
    expect(schema).toMatch(/receiptInboxToken\s+String\?\s+@unique/);
  });

  test('middleware exempts the inbound endpoint but NOT the address endpoint', () => {
    const middleware = readFileSync(resolve('src/middleware.ts'), 'utf8');
    expect(middleware).toMatch(/pathname === '\/api\/receipts\/inbound'/);
    expect(middleware).not.toMatch(/startsWith\('\/api\/receipts\/inbox-address'\)/);
    expect(middleware).not.toMatch(/=== '\/api\/receipts\/inbox-address'/);
  });
});

describe('magic inbox — pure helpers', () => {
  const OLD_ENV = { ...process.env };
  beforeEach(() => {
    delete process.env.RECEIPT_INBOX_DOMAIN;
    delete process.env.RECEIPT_INBOUND_SECRET;
  });
  afterAll(() => {
    process.env = OLD_ENV;
  });

  test('extracts the token from the canonical address', () => {
    expect(extractInboxToken(`receipts+${TOKEN}@inbox.nexvarlab.com`)).toBe(TOKEN.toLowerCase());
  });

  test('extracts through a display name and angle brackets', () => {
    expect(extractInboxToken(`Receipts <receipts+${TOKEN}@inbox.nexvarlab.com>`)).toBe(TOKEN.toLowerCase());
  });

  test('rejects addresses without a plausible token', () => {
    expect(extractInboxToken('hello@example.com')).toBeNull();
    expect(extractInboxToken('receipts+short@inbox.nexvarlab.com')).toBeNull();
    expect(extractInboxToken('not-an-email')).toBeNull();
    expect(extractInboxToken(null)).toBeNull();
    expect(extractInboxToken(42)).toBeNull();
  });

  test('builds the address on the default domain', () => {
    expect(inboxAddressForToken(TOKEN)).toBe(`receipts+${TOKEN}@inbox.nexvarlab.com`);
  });

  test('normalizes the LedgerPro JSON shape', () => {
    const email = normalizeInboundPayload({
      to: `receipts+${TOKEN}@inbox.nexvarlab.com`,
      from: 'client@example.com',
      subject: 'November receipts',
      attachments: [
        { fileName: 'staples.pdf', contentType: 'application/pdf', contentBase64: 'aGVsbG8=' },
      ],
    });
    expect(email).not.toBeNull();
    expect(email!.to).toEqual([`receipts+${TOKEN}@inbox.nexvarlab.com`]);
    expect(email!.from).toBe('client@example.com');
    expect(email!.attachments).toHaveLength(1);
    expect(email!.attachments[0]).toMatchObject({ fileName: 'staples.pdf', mimeType: 'application/pdf' });
  });

  test('normalizes a Brevo items payload — attachments are token-only (no inline body)', () => {
    // The REAL Brevo shape (developers.brevo.com/docs/inbound-parse-webhooks):
    // attachments carry metadata + a DownloadToken, never the bytes.
    // The first version of the normalizer expected an inline `Content`
    // field and silently dropped every Brevo attachment — the Dec 4,
    // 2026 end-to-end test landed with accepted 0 / rejected 0.
    const email = normalizeInboundPayload({
      items: [
        {
          To: [{ Name: '', Address: `receipts+${TOKEN}@inbox.nexvarlab.com` }],
          From: { Name: 'Bookkeeper', Address: 'bookkeeper@example.com' },
          Subject: 'Receipt',
          Attachments: [
            {
              Name: 'test-receipt-magic-inbox.pdf',
              ContentType: 'application/pdf',
              ContentLength: 892,
              ContentID: 'f_mx99h9ib0',
              DownloadToken: 'tok-abc-123',
            },
          ],
        },
      ],
    });
    expect(email).not.toBeNull();
    expect(email!.to).toEqual([`receipts+${TOKEN}@inbox.nexvarlab.com`]);
    expect(email!.from).toBe('bookkeeper@example.com');
    expect(email!.attachments).toHaveLength(1);
    expect(email!.attachments[0]).toMatchObject({
      fileName: 'test-receipt-magic-inbox.pdf',
      mimeType: 'application/pdf',
      contentBase64: '',
      downloadToken: 'tok-abc-123',
    });
  });

  test('drops attachments that carry neither a body nor a download token', () => {
    const email = normalizeInboundPayload({
      to: `receipts+${TOKEN}@inbox.nexvarlab.com`,
      attachments: [{ fileName: 'ghost.pdf', contentType: 'application/pdf' }],
    });
    expect(email).not.toBeNull();
    expect(email!.attachments).toHaveLength(0);
  });

  test('payloads with no recipient normalize to null', () => {
    expect(normalizeInboundPayload({ subject: 'hi' })).toBeNull();
    expect(normalizeInboundPayload(null)).toBeNull();
    expect(normalizeInboundPayload('junk')).toBeNull();
  });

  test('guesses mime types from extensions when undeclared', () => {
    expect(guessMimeType('scan.PDF')).toBe('application/pdf');
    expect(guessMimeType('photo.png')).toBe('image/png');
    expect(guessMimeType('photo.png', 'image/jpeg')).toBe('image/jpeg');
    expect(guessMimeType('mystery.bin')).toBe('application/octet-stream');
  });

  test('shared secret: open when unset, strict when set', () => {
    expect(inboundSecretOk(null)).toBe(true);
    process.env.RECEIPT_INBOUND_SECRET = 's3cret-value';
    expect(inboundSecretOk(null)).toBe(false);
    expect(inboundSecretOk('wrong')).toBe(false);
    expect(inboundSecretOk('s3cret-value')).toBe(true);
  });

  describe('downloadBrevoAttachment', () => {
    const realFetch = global.fetch;
    beforeEach(() => {
      delete process.env.BREVO_API_KEY;
    });
    afterEach(() => {
      global.fetch = realFetch;
      delete process.env.BREVO_API_KEY;
    });

    test('returns null without calling fetch when no API key is configured', async () => {
      global.fetch = jest.fn();
      await expect(downloadBrevoAttachment('tok-abc-123')).resolves.toBeNull();
      expect(global.fetch).not.toHaveBeenCalled();
    });

    test('fetches the bytes from the Brevo attachment endpoint with the api-key header', async () => {
      process.env.BREVO_API_KEY = 'test-key';
      const bytes = new TextEncoder().encode('%PDF-fake');
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: async () => bytes.buffer,
      });
      const buf = await downloadBrevoAttachment('tok-abc-123');
      expect(buf?.toString()).toBe('%PDF-fake');
      const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
      expect(url).toBe('https://api.brevo.com/v3/inbound/attachments/tok-abc-123');
      expect(init.headers['api-key']).toBe('test-key');
    });

    test('returns null on a non-OK response (unknown or expired token)', async () => {
      process.env.BREVO_API_KEY = 'test-key';
      global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 404 });
      await expect(downloadBrevoAttachment('tok-gone')).resolves.toBeNull();
    });
  });
});

describe('magic inbox — company resolution and minting', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.RECEIPT_INBOX_DOMAIN;
  });

  test('resolves a company from its inbox address', async () => {
    mockDb.company.findUnique.mockResolvedValue({ id: 'co_1', name: 'Prairie Peak' });
    const company = await resolveInboxCompany([`receipts+${TOKEN}@inbox.nexvarlab.com`]);
    expect(company).toEqual({ id: 'co_1', name: 'Prairie Peak' });
    expect(mockDb.company.findUnique).toHaveBeenCalledWith({
      where: { receiptInboxToken: TOKEN.toLowerCase() },
      select: { id: true, name: true },
    });
  });

  test('unknown tokens and tokenless addresses resolve to null', async () => {
    mockDb.company.findUnique.mockResolvedValue(null);
    expect(await resolveInboxCompany([`receipts+${TOKEN}@inbox.nexvarlab.com`])).toBeNull();
    expect(await resolveInboxCompany(['someone@example.com'])).toBeNull();
  });

  test('mints an address on first ask and reuses it after', async () => {
    mockDb.company.findUnique.mockResolvedValueOnce({ receiptInboxToken: null });
    mockDb.company.update.mockResolvedValue({});
    const first = await getOrCreateInboxAddress('co_1');
    expect(first.address).toMatch(/^receipts\+[a-f0-9]{32}@inbox\.nexvarlab\.com$/);
    expect(mockDb.company.update).toHaveBeenCalledWith({
      where: { id: 'co_1' },
      data: { receiptInboxToken: first.token },
    });

    mockDb.company.findUnique.mockResolvedValueOnce({ receiptInboxToken: first.token });
    const second = await getOrCreateInboxAddress('co_1');
    expect(second).toEqual(first);
  });

  test('rotation replaces the stored token', async () => {
    mockDb.company.update.mockResolvedValue({});
    const rotated = await rotateInboxAddress('co_1');
    expect(rotated.address).toContain(rotated.token);
    expect(mockDb.company.update).toHaveBeenCalledWith({
      where: { id: 'co_1' },
      data: { receiptInboxToken: rotated.token },
    });
  });
});
