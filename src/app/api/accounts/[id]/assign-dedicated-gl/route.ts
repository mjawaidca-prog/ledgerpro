import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireCompany, auditLog } from '@/lib/api-helpers';
import { buildDedicatedGlSpec } from '@/lib/banking/dedicated-gl';
import { getDefaultFinancialAccountGlCode } from '@/lib/default-coa';

export const dynamic = 'force-dynamic';

async function buildSeparationPreview(companyId: string, accountId: string) {
  const account = await db.financialAccount.findFirst({
    where: { id: accountId, companyId, isActive: true },
    select: { id: true, name: true, mask: true, kind: true, glAccountCode: true },
  });
  if (!account) return { error: 'Financial account not found', status: 404 as const };

  const currentGlCode = account.glAccountCode || await getDefaultFinancialAccountGlCode(companyId, account.kind);
  if (!currentGlCode) {
    return { error: 'No parent GL account found for this account kind.', status: 400 as const };
  }

  const [peers, allCoa, parentCoa, postedCount] = await Promise.all([
    db.financialAccount.findMany({
      where: { companyId, isActive: true, glAccountCode: currentGlCode, id: { not: account.id } },
      select: { id: true, name: true, mask: true },
    }),
    db.chartOfAccount.findMany({
      where: { companyId },
      select: { code: true },
    }),
    db.chartOfAccount.findFirst({
      where: { companyId, code: currentGlCode },
      select: { code: true, name: true, type: true, subType: true, detailType: true, gifiCode: true },
    }),
    db.transaction.count({
      where: { companyId, financialAccountId: account.id, status: 'reconciled' },
    }),
  ]);

  if (!parentCoa) {
    return { error: `Current GL account ${currentGlCode} was not found in Chart of Accounts.`, status: 400 as const };
  }

  const spec = buildDedicatedGlSpec({
    parent: parentCoa,
    financialAccountName: account.name,
    existingCodes: allCoa.map((c) => c.code),
  });

  return {
    status: 200 as const,
    account,
    parentCoa,
    peers,
    spec,
    postedCount,
  };
}

/**
 * GET /api/accounts/[id]/assign-dedicated-gl — read-only preview of dedicated
 * child GL sub-account creation for a financial account currently sharing a GL.
 */
export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const { companyId, error } = await requireCompany(req);
    if (error) return error;

    const preview = await buildSeparationPreview(companyId, params.id);
    if ('error' in preview) {
      return NextResponse.json({ error: preview.error }, { status: preview.status });
    }

    return NextResponse.json({
      data: {
        accountId: preview.account.id,
        accountName: preview.account.name,
        currentGlCode: preview.parentCoa.code,
        currentGlName: preview.parentCoa.name,
        sharedWith: preview.peers.map((p) => (p.mask ? `${p.name} (··${p.mask})` : p.name)),
        proposedGlCode: preview.spec.code,
        proposedGlName: preview.spec.name,
        parentCode: preview.spec.parentCode,
        gifiCode: preview.spec.gifiCode,
        historicalPostedCount: preview.postedCount,
      },
    });
  } catch (err) {
    console.error('GET /api/accounts/[id]/assign-dedicated-gl error:', err);
    return NextResponse.json({ error: 'Failed to preview dedicated GL assignment' }, { status: 500 });
  }
}

/**
 * POST /api/accounts/[id]/assign-dedicated-gl — atomically creates a dedicated
 * child ChartOfAccount under the current parent GL and links the FinancialAccount
 * to it. Historical posted journal entries are never silently rewritten.
 */
export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const { companyId, userId, error } = await requireCompany(req, {
      requireOnboarding: true,
      roles: ['owner', 'admin', 'bookkeeper'],
    });
    if (error) return error;

    const body = await req.json().catch(() => ({}));
    const customName = typeof body?.name === 'string' && body.name.trim() ? body.name.trim() : null;

    const preview = await buildSeparationPreview(companyId, params.id);
    if ('error' in preview) {
      return NextResponse.json({ error: preview.error }, { status: preview.status });
    }

    const finalName = customName || preview.spec.name;

    const result = await db.$transaction(async (tx) => {
      const createdCoa = await tx.chartOfAccount.create({
        data: {
          companyId,
          code: preview.spec.code,
          name: finalName,
          type: preview.spec.type as any,
          subType: preview.spec.subType as any,
          detailType: preview.spec.detailType,
          parentCode: preview.spec.parentCode,
          gifiCode: preview.spec.gifiCode,
          description: `Dedicated GL sub-account for ${preview.account.name}`,
          active: true,
        },
      });

      const updatedAccount = await tx.financialAccount.update({
        where: { id: preview.account.id },
        data: { glAccountCode: createdCoa.code },
      });

      return { createdCoa, updatedAccount };
    });

    await auditLog(companyId, userId, 'financial_account.assign_dedicated_gl', 'FinancialAccount', preview.account.id, {
      previousGlCode: preview.parentCoa.code,
      newGlCode: result.createdCoa.code,
      newGlName: result.createdCoa.name,
      parentCode: preview.spec.parentCode,
      historicalPostedCount: preview.postedCount,
    } as any);

    return NextResponse.json({
      data: {
        accountId: result.updatedAccount.id,
        previousGlCode: preview.parentCoa.code,
        glAccountCode: result.createdCoa.code,
        glAccountName: result.createdCoa.name,
        parentCode: preview.spec.parentCode,
        historicalPostedCount: preview.postedCount,
        auditAction: 'financial_account.assign_dedicated_gl',
        undoGuidance: `Historical posted journal entries remain on GL ${preview.parentCoa.code}. To revert, relink this financial account back to GL ${preview.parentCoa.code}.`,
      },
    }, { status: 201 });
  } catch (err) {
    console.error('POST /api/accounts/[id]/assign-dedicated-gl error:', err);
    return NextResponse.json({ error: 'Failed to assign dedicated GL account' }, { status: 500 });
  }
}
