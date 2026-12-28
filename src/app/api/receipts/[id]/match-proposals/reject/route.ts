import { NextRequest, NextResponse } from 'next/server';
import { requireCompany, auditLog } from '@/lib/api-helpers';
import { db } from '@/lib/db';
import { recordReceiptMatchRejection } from '@/lib/receipts/match-server';

export const dynamic = 'force-dynamic';

/**
 * POST /api/receipts/[id]/match-proposals/reject { transactionId,
 * reason? } — "not this match". The pairing is recorded and never
 * proposed again for this receipt. Mirrors the bank-transaction
 * match-proposals reject route, keyed from the receipt side.
 */
export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const { companyId, userId, error } = await requireCompany(req, { roles: ['owner', 'admin', 'bookkeeper'] });
    if (error) return error;

    const receipt = await (db as any).receipt.findFirst({
      where: { id: params.id, companyId },
      select: { id: true },
    });
    if (!receipt) return NextResponse.json({ error: 'Receipt not found.' }, { status: 404 });

    const body = await req.json();
    const transactionId = typeof body.transactionId === 'string' ? body.transactionId : null;
    if (!transactionId) return NextResponse.json({ error: 'transactionId is required.' }, { status: 400 });

    const tx = await db.transaction.findFirst({
      where: { id: transactionId, companyId },
      select: { id: true },
    });
    if (!tx) return NextResponse.json({ error: 'Transaction not found.' }, { status: 404 });

    await recordReceiptMatchRejection({
      companyId: companyId!,
      receiptId: params.id,
      transactionId,
      reason: typeof body.reason === 'string' ? body.reason.slice(0, 500) : null,
      userId: userId ?? null,
    });

    await auditLog(companyId!, userId, 'receipt.match_reject', 'receipt', params.id, {
      transactionId,
    } as any);

    return NextResponse.json({ data: { rejected: true } }, { status: 201 });
  } catch (err) {
    console.error('POST /api/receipts/[id]/match-proposals/reject error:', err);
    return NextResponse.json({ error: 'Failed to record the rejection' }, { status: 500 });
  }
}
