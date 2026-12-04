import { NextRequest, NextResponse } from 'next/server';
import { auditLog } from '@/lib/api-helpers';
import { createReceiptFromUpload } from '@/lib/receipts/service';
import {
  normalizeInboundPayload,
  decodeAttachment,
  downloadBrevoAttachment,
  resolveInboxCompany,
  inboundSecretOk,
  guessMimeType,
  type InboundAttachment,
  type NormalizedInboundEmail,
} from '@/lib/receipts/inbox';

export const dynamic = 'force-dynamic';

const MAX_ATTACHMENTS = 10;

/**
 * POST /api/receipts/inbound — the Magic Inbox doorbell (PUBLIC route,
 * exempted in middleware like the Plaid/Stripe webhooks: the sender is
 * an email provider, not a signed-in user).
 *
 * The per-company address token IS the credential (plus an optional
 * shared secret, RECEIPT_INBOUND_SECRET, sent as the
 * x-ledgerpro-inbound-secret header or ?secret=). Accepted payloads:
 *  - JSON in LedgerPro's normalized shape or Brevo-style inbound JSON
 *    (see lib/receipts/inbox.normalizeInboundPayload)
 *  - multipart form-data, SendGrid Inbound Parse style: fields
 *    to/from/subject plus the files in attachment* fields.
 *
 * Every accepted attachment becomes a receipt through the SAME
 * pipeline as an upload (validate → OCR → parse → suggest). Once the
 * company is resolved the route answers 200 even when individual files
 * are rejected, so a provider never retry-loops a permanently bad
 * file; per-file outcomes are in the response body for provider logs.
 */
export async function POST(req: NextRequest) {
  try {
    const providedSecret =
      req.headers.get('x-ledgerpro-inbound-secret') ?? req.nextUrl.searchParams.get('secret');
    if (!inboundSecretOk(providedSecret)) {
      return NextResponse.json({ error: 'Invalid inbound secret.' }, { status: 401 });
    }

    const contentType = req.headers.get('content-type') ?? '';
    let email: NormalizedInboundEmail | null = null;

    if (contentType.includes('multipart/form-data')) {
      const form = await req.formData();
      const attachments: InboundAttachment[] = [];
      for (const [key, value] of form.entries()) {
        if (value instanceof File && key.toLowerCase().startsWith('attachment')) {
          const buf = Buffer.from(await value.arrayBuffer());
          attachments.push({
            fileName: (value.name || 'receipt').slice(0, 200),
            mimeType: guessMimeType(value.name || 'receipt', value.type),
            contentBase64: buf.toString('base64'),
          });
        }
      }
      const to = String(form.get('to') ?? '');
      email = to
        ? {
            to: [to],
            from: typeof form.get('from') === 'string' ? String(form.get('from')) : null,
            subject: typeof form.get('subject') === 'string' ? String(form.get('subject')) : null,
            attachments,
          }
        : null;
    } else {
      const raw = await req.json().catch(() => null);
      email = normalizeInboundPayload(raw);
    }

    if (!email) {
      return NextResponse.json({ error: 'Unrecognized inbound payload.' }, { status: 400 });
    }

    const company = await resolveInboxCompany(email.to);
    if (!company) {
      return NextResponse.json({ error: 'Unknown inbox address.' }, { status: 404 });
    }

    const accepted: string[] = [];
    const rejected: { fileName: string; error: string }[] = [];
    for (const att of email.attachments.slice(0, MAX_ATTACHMENTS)) {
      // Inline bodies decode directly; Brevo-style attachments carry
      // only a DownloadToken, so fetch the bytes from the provider.
      let buffer = decodeAttachment(att);
      if (!buffer && att.downloadToken) {
        buffer = await downloadBrevoAttachment(att.downloadToken);
      }
      if (!buffer) {
        rejected.push({
          fileName: att.fileName,
          error: att.downloadToken
            ? 'Attachment could not be downloaded from the email provider.'
            : 'Attachment body could not be decoded.',
        });
        continue;
      }
      try {
        const receipt = await createReceiptFromUpload({
          companyId: company.id,
          userId: null,
          fileName: att.fileName,
          mimeType: att.mimeType,
          buffer,
        });
        accepted.push(receipt.id);
      } catch (err: any) {
        // Upload validation (type/size) rejects THIS file only; the
        // rest of the email still lands.
        rejected.push({ fileName: att.fileName, error: err?.message ?? 'Rejected.' });
      }
    }

    await auditLog(company.id, undefined, 'receipt.inbound_email', 'company', company.id, {
      from: email.from,
      subject: email.subject,
      accepted: accepted.length,
      rejected: rejected.length,
    } as any);

    return NextResponse.json({
      data: { companyId: company.id, accepted, rejected },
    });
  } catch (err: any) {
    console.error('POST /api/receipts/inbound error:', err);
    return NextResponse.json({ error: 'Inbound delivery failed.' }, { status: 500 });
  }
}
