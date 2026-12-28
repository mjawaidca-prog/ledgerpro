import { NextRequest, NextResponse } from 'next/server';
import { requireCompany, auditLog } from '@/lib/api-helpers';
import { getOrCreateInboxAddress, rotateInboxAddress } from '@/lib/receipts/inbox';

export const dynamic = 'force-dynamic';

/**
 * GET  /api/receipts/inbox-address — the active company's Magic Inbox
 *      address, minted on first ask. Protected (session): only the
 *      address's owners may see it; the public inbound endpoint never
 *      reveals it.
 * POST /api/receipts/inbox-address — rotate the token. The old address
 *      stops working immediately; anything already in the inbox stays.
 */
export async function GET(req: NextRequest) {
  try {
    const { companyId, error } = await requireCompany(req);
    if (error) return error;
    const inbox = await getOrCreateInboxAddress(companyId!);
    return NextResponse.json({ data: { address: inbox.address } });
  } catch (err: any) {
    console.error('GET /api/receipts/inbox-address error:', err);
    return NextResponse.json({ error: 'Failed to load the inbox address' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const { companyId, userId, error } = await requireCompany(req, { requireOnboarding: true , roles: ['owner', 'admin', 'bookkeeper'] });
    if (error) return error;
    const inbox = await rotateInboxAddress(companyId!);
    await auditLog(companyId!, userId!, 'receipt.inbox_rotate', 'company', companyId!, {} as any);
    return NextResponse.json({ data: { address: inbox.address } });
  } catch (err: any) {
    console.error('POST /api/receipts/inbox-address error:', err);
    return NextResponse.json({ error: 'Failed to rotate the inbox address' }, { status: 500 });
  }
}
