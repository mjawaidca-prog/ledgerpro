import { NextRequest, NextResponse } from 'next/server';
import { safeErrorResponse } from '@/lib/api/safe-error';
import { requireCompany, auditLog, closedPeriodGuard, accountLockedGuard } from '@/lib/api-helpers';
import { db } from '@/lib/db';

export const dynamic = 'force-dynamic';

/**
 * POST /api/bank-transactions/bulk-categorize — apply one category to many
 * review-queue rows at once (manual bulk categorize; bulk-confirm only
 * covers AI suggestions). Categorizes, does NOT post. Posted/reconciled and
 * excluded rows are skipped, as are rows in locked/closed periods.
 */
export async function POST(req: NextRequest) {
  try {
    const { companyId, userId, error } = await requireCompany(req, { requireOnboarding: true , roles: ['owner', 'admin', 'bookkeeper'] });
    if (error) return error;

    const body = await req.json();
    const ids: string[] = Array.isArray(body.transactionIds) ? body.transactionIds.map(String) : [];
    const categoryCode = typeof body.categoryCode === 'string' ? body.categoryCode : '';
    if (!ids.length) return NextResponse.json({ error: 'No transaction IDs provided.' }, { status: 400 });
    if (!categoryCode) return NextResponse.json({ error: 'A category is required.' }, { status: 400 });

    const coa = await db.chartOfAccount.findFirst({
      where: { companyId, code: categoryCode, active: true },
      select: { id: true },
    });
    if (!coa) return NextResponse.json({ error: `GL account ${categoryCode} not found.` }, { status: 400 });

    const rows = await db.transaction.findMany({
      where: { id: { in: ids }, companyId, status: { in: ['toreview', 'categorized'] } },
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
          data: { categoryId: coa.id, status: 'categorized' },
        })
      : { count: 0 };

    await auditLog(companyId, userId, 'bank_transaction.bulk_categorize', 'transaction', undefined, {
      categoryCode, categorized: result.count, skipped: ids.length - result.count,
    } as any);

    return NextResponse.json({ data: { categorized: result.count, skipped: ids.length - result.count } });
  } catch (err: any) {
    console.error('POST /api/bank-transactions/bulk-categorize error:', err);
    return safeErrorResponse(err, 'Failed to bulk-categorize');
  }
}
