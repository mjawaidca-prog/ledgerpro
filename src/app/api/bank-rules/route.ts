import { NextRequest, NextResponse } from 'next/server';
import { requireCompany, auditLog } from '@/lib/api-helpers';
import { db } from '@/lib/db';

import { getBankingTaxPreset } from '@/lib/banking/tax-presets';

export const dynamic = 'force-dynamic';

/** GET /api/bank-rules — ordered rule list. */
export async function GET(req: NextRequest) {
  try {
    const { companyId, error } = await requireCompany(req);
    if (error) return error;

    const rules = await db.bankRule.findMany({
      where: { companyId },
      orderBy: { order: 'asc' },
      include: { contact: { select: { id: true, name: true, companyName: true } } },
    });

    return NextResponse.json({ data: rules });
  } catch (err) {
    console.error('GET /api/bank-rules error:', err);
    return NextResponse.json({ error: 'Failed to load rules' }, { status: 500 });
  }
}

/** POST /api/bank-rules — create a rule. */
export async function POST(req: NextRequest) {
  try {
    const { companyId, userId, error } = await requireCompany(req, { roles: ['owner', 'admin', 'bookkeeper'] });
    if (error) return error;

    const body = await req.json();
    if (!body.name || !body.value) {
      return NextResponse.json({ error: 'A name and match value are required.' }, { status: 400 });
    }

    const rawCategoryCode = typeof body.setCategoryCode === 'string' ? body.setCategoryCode.trim() : '';
    let categoryType: string | null = null;
    if (rawCategoryCode) {
      const validCat = await db.chartOfAccount.findFirst({
        where: { companyId, code: rawCategoryCode, active: true },
        select: { id: true, code: true, type: true },
      });
      if (!validCat) {
        return NextResponse.json(
          { error: `Category GL code "${rawCategoryCode}" was not found in your active Chart of Accounts.` },
          { status: 400 },
        );
      }
      categoryType = String(validCat.type || '').toLowerCase();
    }

    const rawTaxCode = typeof body.setTaxCode === 'string' ? body.setTaxCode.trim() : '';
    const isOperatingCategory = categoryType === 'income' || categoryType === 'expense';
    if (isOperatingCategory && !rawTaxCode) {
      return NextResponse.json(
        {
          error: 'A Tax Code is required for operating income/expense rules (choose GST/HST, Exempt, Zero-rated, Out of scope, or No tax).',
          code: 'RULE_TAX_CODE_REQUIRED',
        },
        { status: 400 },
      );
    }

    const taxPreset = getBankingTaxPreset(rawTaxCode);
    const resolvedTaxRate = body.setTaxRate != null
      ? Number(body.setTaxRate)
      : (taxPreset && taxPreset.code ? taxPreset.ratePct : null);

    const last = await db.bankRule.findFirst({ where: { companyId }, orderBy: { order: 'desc' } });

    const rule = await db.bankRule.create({
      data: {
        companyId,
        name: String(body.name),
        order: (last?.order ?? 0) + 1,
        op: (body.op as any) ?? 'contains',
        value: String(body.value),
        anyOf: Array.isArray(body.anyOf) ? body.anyOf : [],
        scope: body.scope ?? { accountIds: 'all', direction: 'both' },
        setCategoryCode: rawCategoryCode || null,
        setTaxCode: rawTaxCode || null,
        setTaxRate: resolvedTaxRate,
        setTaxInclusive: body.setTaxInclusive !== false,
        setContactId: body.setContactId ?? null,
        autoPost: Boolean(body.autoPost),
        enabled: body.enabled !== false,
      },
    });

    await auditLog(companyId, userId, 'bank_rule.create', 'BankRule', rule.id, { name: rule.name } as any);
    return NextResponse.json({ data: rule }, { status: 201 });
  } catch (err) {
    console.error('POST /api/bank-rules error:', err);
    return NextResponse.json({ error: 'Failed to create the rule' }, { status: 500 });
  }
}
