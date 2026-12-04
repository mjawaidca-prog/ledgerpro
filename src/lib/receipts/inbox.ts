/**
 * Magic Inbox — email-in receipt intake (Dec 2026).
 *
 * Each company gets a permanent address, receipts+<token>@<domain>.
 * Anyone who knows the address can email receipts and supplier bills
 * to it; they land in the company's Receipts inbox and run through the
 * SAME pipeline as an upload (see service.createReceiptFromUpload).
 * The capability the address grants is upload-only into a
 * human-reviewed inbox — nothing posts from it — and the token can be
 * rotated in Settings, which retires the old address.
 *
 * The pure halves (address/token parsing, provider-payload
 * normalization) live here with no DB access so they are unit-testable;
 * the DB-facing halves resolve and rotate company tokens.
 *
 * Provider payloads are normalized GENERICALLY: the built-in shapes
 * cover LedgerPro's own normalized JSON plus Brevo-style inbound
 * payloads; the route additionally accepts SendGrid-style multipart
 * (files as form fields). Wiring a concrete provider later is a
 * DNS/MX + webhook-URL step, not a code change.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { db } from '@/lib/db';

/** Domain the inbox addresses live on (MX points at the provider). */
export function receiptInboxDomain(): string {
  return (process.env.RECEIPT_INBOX_DOMAIN || 'inbox.nexvarlab.com').trim().toLowerCase();
}

export function generateInboxToken(): string {
  // 16 random bytes → 32 lowercase hex chars (128 bits). Lowercase on
  // purpose: mail systems routinely lowercase addresses in transit, so
  // a mixed-case token would stop resolving; hex survives that.
  return randomBytes(16).toString('hex');
}

export function inboxAddressForToken(token: string): string {
  return `receipts+${token}@${receiptInboxDomain()}`;
}

const TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;

/**
 * Pull the inbox token out of a recipient address. Accepts the
 * canonical receipts+<token>@domain form, a bare <token>@domain, and
 * addresses wrapped in a display name ("Receipts <a+b@c>"). Returns
 * null when no plausible token is present.
 */
export function extractInboxToken(address: unknown): string | null {
  if (typeof address !== 'string') return null;
  const angled = address.match(/<([^>]+)>/);
  const addr = (angled ? angled[1] : address).trim().toLowerCase();
  const at = addr.lastIndexOf('@');
  if (at <= 0) return null;
  const local = addr.slice(0, at);
  const token = local.includes('+') ? local.slice(local.lastIndexOf('+') + 1) : local;
  return TOKEN_RE.test(token) ? token : null;
}

/** Addresses arrive as strings, { address } objects, or arrays of either. */
function addressStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap((v) => addressStrings(v));
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    for (const key of ['Address', 'address', 'email', 'Email']) {
      if (typeof obj[key] === 'string') return [obj[key] as string];
    }
  }
  return [];
}

export interface InboundAttachment {
  fileName: string;
  mimeType: string;
  contentBase64: string;
}

export interface NormalizedInboundEmail {
  to: string[];
  from: string | null;
  subject: string | null;
  attachments: InboundAttachment[];
}

const pick = (obj: Record<string, unknown>, ...keys: string[]): unknown => {
  for (const k of keys) if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  return undefined;
};

const EXT_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  pdf: 'application/pdf',
  heic: 'image/heic',
  heif: 'image/heif',
};

export function guessMimeType(fileName: string, declared?: string | null): string {
  if (declared && declared.includes('/')) return declared.toLowerCase();
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  return EXT_MIME[ext] ?? 'application/octet-stream';
}

function normalizeAttachments(raw: unknown): InboundAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: InboundAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const fileName = String(pick(obj, 'fileName', 'filename', 'Name', 'name') ?? 'receipt');
    const contentRaw = pick(obj, 'contentBase64', 'ContentBase64', 'Content', 'content');
    if (typeof contentRaw !== 'string' || !contentRaw) continue;
    // Strip a data-URI prefix if a sender included one.
    const contentBase64 = contentRaw.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
    if (!contentBase64) continue;
    out.push({
      fileName: fileName.slice(0, 200),
      mimeType: guessMimeType(fileName, (pick(obj, 'contentType', 'ContentType', 'mimeType') as string) ?? null),
      contentBase64,
    });
  }
  return out;
}

/**
 * Normalize a provider's inbound-email JSON into one shape. Handles:
 *  - LedgerPro normalized JSON: { to, from, subject, attachments:
 *    [{ fileName, contentType, contentBase64 }] }
 *  - Brevo-style payloads: { items: [{ To, From, Subject,
 *    Attachments: [{ Name, ContentType, Content }] }] } (first item)
 * Returns null when the payload carries no recipient at all.
 */
export function normalizeInboundPayload(raw: unknown): NormalizedInboundEmail | null {
  if (!raw || typeof raw !== 'object') return null;
  let obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.items) && obj.items.length > 0 && typeof obj.items[0] === 'object') {
    obj = obj.items[0] as Record<string, unknown>;
  }
  const to = addressStrings(pick(obj, 'to', 'To', 'recipient', 'Recipient'));
  if (to.length === 0) return null;
  const fromList = addressStrings(pick(obj, 'from', 'From', 'sender', 'Sender'));
  const subject = pick(obj, 'subject', 'Subject');
  return {
    to,
    from: fromList[0] ?? null,
    subject: typeof subject === 'string' ? subject.slice(0, 300) : null,
    attachments: normalizeAttachments(pick(obj, 'attachments', 'Attachments')),
  };
}

/** Decode one attachment body; null when the base64 is unusable. */
export function decodeAttachment(att: InboundAttachment): Buffer | null {
  try {
    const buf = Buffer.from(att.contentBase64, 'base64');
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

/**
 * Optional shared secret: when RECEIPT_INBOUND_SECRET is configured,
 * the provider must send it (header or query param) — defence in depth
 * on top of the per-company address token. Unset = token-only, the
 * same trust model as the phone-upload link.
 */
export function inboundSecretOk(provided: string | null | undefined): boolean {
  const expected = process.env.RECEIPT_INBOUND_SECRET;
  if (!expected) return true;
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ─── DB-facing halves ───────────────────────────────────────────────

export async function getOrCreateInboxAddress(companyId: string): Promise<{ token: string; address: string }> {
  const company = await db.company.findUnique({
    where: { id: companyId },
    select: { receiptInboxToken: true },
  });
  if (!company) throw new Error('Company not found.');
  if (company.receiptInboxToken) {
    return { token: company.receiptInboxToken, address: inboxAddressForToken(company.receiptInboxToken) };
  }
  const token = generateInboxToken();
  try {
    await db.company.update({ where: { id: companyId }, data: { receiptInboxToken: token } });
  } catch {
    // A concurrent mint won the race — read back the stored token.
    const again = await db.company.findUnique({
      where: { id: companyId },
      select: { receiptInboxToken: true },
    });
    if (again?.receiptInboxToken) {
      return { token: again.receiptInboxToken, address: inboxAddressForToken(again.receiptInboxToken) };
    }
    throw new Error('Could not create the inbox address.');
  }
  return { token, address: inboxAddressForToken(token) };
}

export async function rotateInboxAddress(companyId: string): Promise<{ token: string; address: string }> {
  const token = generateInboxToken();
  await db.company.update({ where: { id: companyId }, data: { receiptInboxToken: token } });
  return { token, address: inboxAddressForToken(token) };
}

/** Resolve the company an inbound email belongs to from its recipients. */
export async function resolveInboxCompany(recipients: string[]): Promise<{ id: string; name: string } | null> {
  for (const recipient of recipients) {
    const token = extractInboxToken(recipient);
    if (!token) continue;
    const company = await db.company.findUnique({
      where: { receiptInboxToken: token },
      select: { id: true, name: true },
    });
    if (company) return company;
  }
  return null;
}
