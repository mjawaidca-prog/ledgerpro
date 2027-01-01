import { NextRequest, NextResponse } from 'next/server';
import { safeErrorResponse } from '@/lib/api/safe-error';
import { requireCompany, auditLog, closedPeriodGuard, accountLockedGuard } from '@/lib/api-helpers';
import { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import { buildBankingTaxStamp } from '@/lib/banking/tax-presets';

export const dynamic = 'force-dynamic';

/**
 * POST /api/bank-transactions/bulk-categorize — apply one category (and optional
 * Canadian GST/HST tax code) to many review-queue rows at once. Categorizes, does
 * NOT post. Posted/reconciled and excluded rows are skipped, as are rows in
 * locked/closed periods.
 */
export async function POST(req: NextRequest) {
  try {
    const { companyId, userId, error } = await requireCompany(req, { requireOnboarding: true , roles: ['owner', 'admin', 'bookkeeper'] });
    if (error) return error;

    const body = await req.json();
    const ids: string[] = Array.isArray(body.transactionIds) ? body.transactionIds.map(String) : [];
    const categoryCode = typeof body.categoryCode === 'string' ? body.categoryCode : '';
    const taxCode = typeof body.taxCode === 'string' ? body.taxCode.trim() : '';
    const taxInclusive = typeof body.taxInclusive === 'boolean' ? body.taxInclusive : undefined;
    const recoveryPercent = body.recoveryPercent !== undefined && body.recoveryPercent !== null ? Number(body.recoveryPercent) : undefined;
    if (!ids.length) return NextResponse.json({ error: 'No transaction IDs provided.' }, { status: 400 });
    if (!categoryCode) return NextResponse.json({ error: 'A category is required.' }, { status: 400 });

    const coa = await db.chartOfAccount.findFirst({
      where: { companyId, code: categoryCode, active: true },
      select: { id: true, code: true },
    });
    if (!coa) return NextResponse.json({ error: `GL account ${categoryCode} not found.` }, { status: 400 });

    const rows = await db.transaction.findMany({
      where: { id: { in: ids }, companyId, status: { in: ['toreview', 'categorized'] } },
      select: { id: true, date: true, financialAccountId: true, amount: true },
    });

    const eligible: typeof rows = [];
    for (const row of rows) {
      if (await accountLockedGuard(companyId, row.financialAccountId, row.date)) continue;
      if (await closedPeriodGuard(companyId, row.date)) continue;
      eligible.push(row);
    }

    let categorizedCount = 0;
    if (eligible.length > 0) {
      if (!taxCode) {
        const res = await db.transaction.updateMany({
          where: { id: { in: eligible.map((r) => r.id) }, companyId },
          data: { categoryId: coa.id, status: 'categorized' },
        });
        categorizedCount = res.count;
      } else {
        await db.$transaction(
          eligible.map((row) => {
            const stamp = buildBankingTaxStamp({
              taxCode,
              categoryCode: coa.code,
              amount: Number(row.amount),
              taxInclusive,
              recoveryPercent,
            });
            return db.transaction.update({
              where: { id: row.id },
              data: {
                categoryId: coa.id,
                status: 'categorized',
                taxCode: stamp.taxCode,
                taxRate: stamp.taxRate,
                taxAmount: stamp.taxAmount,
                splits: stamp.splits ? (stamp.splits as any) : Prisma.DbNull,
              },
            });
          }),
        );
        categorizedCount = eligible.length;
      }
    }

    await auditLog(companyId, userId, 'bank_transaction.bulk_categorize', 'transaction', undefined, {
      categoryCode, taxCode: taxCode || null, categorized: categorizedCount, skipped: ids.length - categorizedCount,
    } as any);

    return NextResponse.json({ data: { categorized: categorizedCount, skipped: ids.length - categorizedCount } });
  } catch (err: any) {
    console.error('POST /api/bank-transactions/bulk-categorize error:', err);
    return safeErrorResponse(err, 'Failed to bulk-categorize');
  }
}
