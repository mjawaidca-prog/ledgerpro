import { NextRequest, NextResponse } from 'next/server';
import { safeErrorResponse } from '@/lib/api/safe-error';
import { requireCompany, auditLog, closedPeriodGuard, accountLockedGuard } from '@/lib/api-helpers';
import { db } from '@/lib/db';

export const dynamic = 'force-dynamic';

/**
 * POST /api/bank-transactions/bulk-status — bulk exclude / restore.
 * action 'exclude': toreview/categorized -> excluded.
 * action 'restore': excluded -> toreview (undo an accidental exclude).
 * Posted/reconciled rows and locked/closed periods are skipped.
 */
export async function POST(req: NextRequest) {
  try {
    const { companyId, userId, error } = await requireCompany(req, { requireOnboarding: true , roles: ['owner', 'admin', 'bookkeeper'] });
    if (error) return error;
    const body = await req.json();
    const ids: string[] = Array.isArray(body.transactionIds) ? body.transactionIds.map(String) : [];
    const action = body.action === 'restore' ? 'restore' : body.action === 'exclude' ? 'exclude' : '';
    if (!ids.length) return NextResponse.json({ error: 'No transaction IDs provided.' }, { status: 400 });
    if (!action) return NextResponse.json({ error: 'Action must be exclude or restore.' }, { status: 400 });

    const rows = await db.transaction.findMany({
      where: {
        id: { in: ids }, companyId,
        status: action === 'exclude' ? { in: ['toreview', 'categorized'] } : 'excluded',
        reconciledAt: null,
      },
      select: { id: true, date: true, financialAccountId: true },
    });
    const eligible: string[] = [];
    for (const row of rows) {
      if (await accountLockedGuard(companyId, row.financialAccountId, row.date)) continue;
      if (await closedPeriodGuard(companyId, row.date)) continue;
      eligible.push(row.id);
    }
    const result = eligible.length
      ? await db.transaction.updateMany({
          where: { id: { in: eligible }, companyId },
          data: action === 'exclude'
            ? { status: 'excluded', excludeReason: String(body.reason ?? 'Bulk exclude') }
            : { status: 'toreview', excludeReason: null },
        })
      : { count: 0 };
    await auditLog(companyId, userId, `bank_transaction.bulk_${action}`, 'transaction', undefined, {
      updated: result.count, skipped: ids.length - result.count,
    } as any);
    return NextResponse.json({ data: { updated: result.count, skipped: ids.length - result.count } });
  } catch (err: any) {
    console.error('POST /api/bank-transactions/bulk-status error:', err);
    return safeErrorResponse(err, 'Failed to update transactions');
  }
}
