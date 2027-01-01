import { NextRequest, NextResponse } from 'next/server';
import { requireCompany, auditLog } from '@/lib/api-helpers';
import { db } from '@/lib/db';
import { Prisma } from '@prisma/client';
import { ruleMatches } from '@/lib/banking/rules';
import { buildBankingTaxStamp } from '@/lib/banking/tax-presets';

export const dynamic = 'force-dynamic';

/** POST /api/bank-rules/[id]/replay — preview or apply one rule to existing toreview rows. */
export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const { companyId, userId, error } = await requireCompany(req, { roles: ['owner', 'admin', 'bookkeeper'] });
    if (error) return error;

    const body = await req.json().catch(() => ({}));
    const accountId = typeof body.accountId === 'string' ? body.accountId : null;
    const previewOnly = Boolean(body.previewOnly);

    const rule = await db.bankRule.findUnique({ where: { id: params.id, companyId } });
    if (!rule) return NextResponse.json({ error: 'Rule not found.' }, { status: 404 });

    const where: any = { companyId, status: 'toreview' };
    if (accountId) where.financialAccountId = accountId;

    const rows = await db.transaction.findMany({ where, take: 2000, orderBy: { date: 'desc' } });

    const matchingRows = rows.filter((row) =>
      ruleMatches(rule as any, {
        description: row.description,
        amount: Number(row.amount),
        accountId: row.financialAccountId,
      }),
    );

    if (previewOnly) {
      return NextResponse.json({
        data: {
          previewOnly: true,
          matched: matchingRows.length,
          total: rows.length,
          samples: matchingRows.slice(0, 5).map((r) => ({
            id: r.id,
            date: r.date,
            description: r.description,
            amount: Number(r.amount),
          })),
        },
      });
    }

    let categoryId: string | null = null;
    let categoryCode = '';
    if (rule.setCategoryCode) {
      const coa = await db.chartOfAccount.findFirst({
        where: { companyId, code: rule.setCategoryCode, active: true },
        select: { id: true, code: true },
      });
      categoryId = coa?.id ?? null;
      categoryCode = coa?.code ?? '';
    }

    let matched = 0;
    for (const row of matchingRows) {
      const stamp = rule.setTaxCode
        ? buildBankingTaxStamp({
            taxCode: rule.setTaxCode,
            categoryCode,
            amount: Number(row.amount),
          })
        : null;

      await db.transaction.update({
        where: { id: row.id },
        data: {
          categoryId,
          taxCode: stamp ? stamp.taxCode : rule.setTaxCode,
          taxRate: stamp ? stamp.taxRate : rule.setTaxRate,
          taxAmount: stamp ? stamp.taxAmount : undefined,
          ...(stamp ? { splits: stamp.splits ? (stamp.splits as any) : Prisma.DbNull } : {}),
          contactId: rule.setContactId,
          appliedRuleId: rule.id,
          status: 'categorized',
        },
      });
      matched++;
    }

    await db.bankRule.update({ where: { id: rule.id }, data: { appliedCount: { increment: matched } } });
    await auditLog(companyId, userId, 'bank_rule.replay', 'BankRule', rule.id, { matched } as any);

    return NextResponse.json({ data: { matched, total: rows.length } });
  } catch (err) {
    console.error('POST /api/bank-rules/[id]/replay error:', err);
    return NextResponse.json({ error: 'Failed to replay the rule' }, { status: 500 });
  }
}
