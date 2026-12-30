import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireCompany, auditLog } from '@/lib/api-helpers';
import { syncConnection } from '@/lib/bank-feed/sync';
import { classifySyncError } from '@/lib/bank-feed/errors';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// POST /api/plaid/connections/[id]/sync — manual "Sync now". The sync
// engine's lock makes overlapping invocations no-ops; failures surface in
// the sync log and (when enabled) as owner notifications.
export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  let companyId: string | null = null;
  let userId: string | undefined;
  try {
    const session = await requireCompany(req, { roles: ['owner', 'admin', 'bookkeeper'] });
    if (session.error) return session.error;
    companyId = session.companyId!;
    userId = session.userId ?? undefined;

    const connection = await db.bankConnection.findFirst({
      where: { id: params.id, companyId },
      select: { id: true },
    });
    if (!connection) {
      return NextResponse.json({ error: 'Bank connection not found' }, { status: 404 });
    }

    await auditLog(companyId, userId, 'bank_feed.sync.manual', 'bank_connection', params.id);

    const outcome = await syncConnection(params.id, 'manual');
    return NextResponse.json({ data: outcome });
  } catch (error: unknown) {
    const classified = classifySyncError(error);
    console.error('POST /api/plaid/connections/[id]/sync failed', {
      connectionId: params.id,
      code: classified.code,
      ...(classified.providerCode ? { providerCode: classified.providerCode } : {}),
      ...(classified.prismaCode ? { prismaCode: classified.prismaCode } : {}),
      ...(classified.constraintTarget ? { constraintTarget: classified.constraintTarget } : {}),
      ...(classified.httpStatus ? { httpStatus: classified.httpStatus } : {}),
    });
    if (companyId) {
      await auditLog(companyId, userId, 'bank_feed.sync.manual_failed', 'bank_connection', params.id, undefined, {
        code: classified.code,
        ...(classified.providerCode ? { providerCode: classified.providerCode } : {}),
        ...(classified.prismaCode ? { prismaCode: classified.prismaCode } : {}),
      ...(classified.constraintTarget ? { constraintTarget: classified.constraintTarget } : {}),
        ...(classified.httpStatus ? { httpStatus: classified.httpStatus } : {}),
      });
    }
    return NextResponse.json(
      { error: classified.userMessage, code: classified.code },
      { status: 502 }
    );
  }
}
