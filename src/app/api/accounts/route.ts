import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireCompany } from '@/lib/api-helpers';
import {
  ensureDefaultChartOfAccounts,
  getDefaultFinancialAccountGlCode,
  isFinancialAccountKind,
} from '@/lib/default-coa';
import { getFinancialAccountBalances, countAccountsByGlCode } from '@/lib/accounts';
import { buildDedicatedGlSpec } from '@/lib/banking/dedicated-gl';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const { companyId, error } = await requireCompany(req);
    if (error) return error;
    await ensureDefaultChartOfAccounts(companyId);

    const accounts = await db.financialAccount.findMany({
      where: { companyId, isActive: true },
      orderBy: { kind: 'asc' },
      include: {
        _count: { select: { transactions: true } },
        transactions: {
          where: { status: { in: ['toreview', 'transfer'] } },
          select: { status: true },
        },
        bankFeedAccounts: {
          where: { isFeeding: true },
          select: { currentBalance: true, updatedAt: true, mask: true },
          take: 1,
        },
        reconciliations: {
          where: { state: { in: ['locked', 'closed_with_variance'] } },
          orderBy: { periodEnd: 'desc' },
          select: { periodEnd: true },
          take: 1,
        },
      },
    });

    const [balances, activeLoans] = await Promise.all([
      getFinancialAccountBalances(companyId, accounts),
      db.loan.findMany({
        where: { companyId, status: 'active' },
        select: { loanAccountCode: true },
      }),
    ]);

    const sharedGlCounts = countAccountsByGlCode(accounts);
    const loanGlCodes = new Set(activeLoans.map((l) => l.loanAccountCode));

    const enriched = accounts.map((a) => {
      const bookBalance = balances[a.id] ?? 0;
      const feed = a.bankFeedAccounts[0] ?? null;
      const bankBalance = feed?.currentBalance !== null && feed?.currentBalance !== undefined
        ? Number(feed.currentBalance)
        : null;
      const balanceDifference = bankBalance !== null
        ? Math.round((bankBalance - bookBalance) * 100) / 100
        : null;
      const lastReconciledAt = a.reconciliations[0]?.periodEnd ?? a.lockedThrough ?? null;
      const sharedGlCount = a.glAccountCode ? sharedGlCounts[a.glAccountCode] ?? 1 : 1;
      const hasLoanSchedule = a.kind === 'loan' && a.glAccountCode ? loanGlCodes.has(a.glAccountCode) : false;
      const pendingReviewCount = a.transactions.filter((t) => t.status === 'toreview').length;
      const transferCount = a.transactions.filter((t) => t.status === 'transfer').length;

      return {
        ...a,
        currentBalance: bookBalance,
        bookBalance,
        bankBalance,
        balanceDifference,
        lastReconciledAt,
        sharedGlCount,
        hasLoanSchedule,
        pendingReviewCount,
        transferCount,
      };
    });

    return NextResponse.json({ data: enriched });
  } catch (error) {
    console.error('GET /api/accounts error:', error);
    return NextResponse.json({ error: 'Failed to fetch accounts' }, { status: 500 });
  }
}

const VALID_INSTITUTIONS = new Set([
  'RBC', 'TD', 'BMO', 'SCOTIA', 'CIBC', 'DESJARDINS', 'NBC', 'TANGERINE', 'EQ', 'OTHER',
]);
const VALID_CURRENCIES = new Set(['CAD', 'USD', 'EUR', 'GBP']);

function classifyCreateAccountError(error: unknown): { status: number; code: string; message: string } {
  const err = error as { code?: string; message?: string; meta?: { target?: unknown } } | null;
  const prismaCode = typeof err?.code === 'string' ? err.code : '';
  const rawMessage = typeof err?.message === 'string' ? err.message : '';

  // PostgreSQL enum value missing (e.g. migration 20261230180000_loan_account_kind not yet deployed).
  if (
    /invalid input value for enum/i.test(rawMessage) &&
    /AccountKind/i.test(rawMessage) &&
    /\bloan\b/i.test(rawMessage)
  ) {
    return {
      status: 500,
      code: 'DB_ENUM_MISSING_LOAN',
      message:
        'Loan account type is not yet enabled in the database. Apply migration 20261230180000_loan_account_kind and retry.',
    };
  }
  if (/invalid input value for enum/i.test(rawMessage) || prismaCode === 'P2007' || prismaCode === '22P02') {
    return {
      status: 400,
      code: 'INVALID_ENUM_VALUE',
      message: 'One of the selected account fields (kind or institution) is not supported by the database schema.',
    };
  }
  if (prismaCode === 'P2002') {
    const target = Array.isArray(err?.meta?.target)
      ? err.meta.target.filter((t): t is string => typeof t === 'string' && /^[a-zA-Z0-9_]+$/.test(t)).join(', ')
      : '';
    return {
      status: 409,
      code: 'DB_UNIQUE_CONFLICT',
      message: target
        ? `An account with the same ${target} already exists.`
        : 'An account with those details already exists.',
    };
  }
  if (prismaCode === 'P2003') {
    return {
      status: 400,
      code: 'DB_REFERENCE_ERROR',
      message: 'Referenced company or ledger record could not be found.',
    };
  }
  if (prismaCode === 'P2021' || prismaCode === 'P2022') {
    return {
      status: 500,
      code: 'DB_SCHEMA_OUT_OF_DATE',
      message: 'The database schema is missing a required table or column. Apply pending migrations and retry.',
    };
  }
  return {
    status: 500,
    code: prismaCode ? `DB_ERROR_${prismaCode}` : 'CREATE_ACCOUNT_FAILED',
    message: prismaCode
      ? `Failed to create account (${prismaCode}). Check server logs for details.`
      : 'Failed to create account.',
  };
}

export async function POST(req: NextRequest) {
  try {
    const { companyId, error } = await requireCompany(req, { requireOnboarding: true , roles: ['owner', 'admin', 'bookkeeper'] });
    if (error) return error;

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid JSON request body', code: 'INVALID_BODY' }, { status: 400 });
    }

    const { mask, glAccountCode, displayColor, logoInitials } = body;
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
    const currency = typeof body.currency === 'string' && body.currency.trim()
      ? body.currency.trim().toUpperCase()
      : 'CAD';
    const institution = typeof body.institution === 'string' && body.institution.trim()
      ? body.institution.trim().toUpperCase()
      : 'OTHER';

    if (!name || !kind) {
      return NextResponse.json({ error: 'Name and kind are required', code: 'MISSING_REQUIRED_FIELDS' }, { status: 400 });
    }
    if (!isFinancialAccountKind(kind)) {
      return NextResponse.json({ error: `Account kind "${kind}" is invalid`, code: 'INVALID_ACCOUNT_KIND' }, { status: 400 });
    }
    if (!VALID_INSTITUTIONS.has(institution)) {
      return NextResponse.json({ error: `Institution "${institution}" is invalid`, code: 'INVALID_INSTITUTION' }, { status: 400 });
    }
    if (!VALID_CURRENCIES.has(currency)) {
      return NextResponse.json({ error: `Currency "${currency}" is not supported`, code: 'INVALID_CURRENCY' }, { status: 400 });
    }

    await ensureDefaultChartOfAccounts(companyId);
    const requestedGlCode = typeof glAccountCode === 'string' && glAccountCode.trim() ? glAccountCode.trim() : null;
    let resolvedGlAccountCode = requestedGlCode || await getDefaultFinancialAccountGlCode(companyId, kind);

    if (resolvedGlAccountCode) {
      const linkedAccount = await db.chartOfAccount.findFirst({
        where: { companyId, code: resolvedGlAccountCode, active: true },
        select: { code: true, type: true, name: true, subType: true, detailType: true, gifiCode: true },
      });
      if (!linkedAccount) {
        return NextResponse.json(
          { error: `Selected GL account (${resolvedGlAccountCode}) was not found or is inactive.`, code: 'GL_ACCOUNT_NOT_FOUND' },
          { status: 400 },
        );
      }
      if (kind === 'loan' && requestedGlCode && linkedAccount.type !== 'liability') {
        return NextResponse.json(
          {
            error: `Loan accounts must link to a Liability GL account (e.g. 2500 Loans Payable), not ${linkedAccount.code} ${linkedAccount.name} (${linkedAccount.type}).`,
            code: 'GL_ACCOUNT_TYPE_MISMATCH',
          },
          { status: 400 },
        );
      }

      // P1-4: when no explicit GL code was requested and the default GL is already
      // linked to another active financial account, auto-provision a dedicated child
      // GL sub-account (e.g. 1011 under 1010) so each bank/card/loan keeps its own book balance.
      if (!requestedGlCode && typeof db.financialAccount?.count === 'function') {
        const alreadyUsed = await db.financialAccount.count({
          where: { companyId, isActive: true, glAccountCode: resolvedGlAccountCode },
        });
        if (alreadyUsed > 0) {
          const allCodes = await db.chartOfAccount.findMany({
            where: { companyId },
            select: { code: true },
          });
          const spec = buildDedicatedGlSpec({
            parent: linkedAccount,
            financialAccountName: name,
            existingCodes: allCodes.map((c) => c.code),
          });
          const createdSub = await db.chartOfAccount.create({
            data: {
              companyId,
              code: spec.code,
              name: spec.name,
              type: spec.type as any,
              subType: spec.subType as any,
              detailType: spec.detailType,
              parentCode: spec.parentCode,
              gifiCode: spec.gifiCode,
              description: `Dedicated GL sub-account for ${name}`,
              active: true,
            },
          });
          resolvedGlAccountCode = createdSub.code;
        }
      }
    }

    const account = await db.financialAccount.create({
      data: {
        name,
        kind,
        mask: typeof mask === 'string' && mask.trim() ? mask.trim() : null,
        currency,
        institution: institution as 'RBC' | 'TD' | 'BMO' | 'SCOTIA' | 'CIBC' | 'DESJARDINS' | 'NBC' | 'TANGERINE' | 'EQ' | 'OTHER',
        glAccountCode: resolvedGlAccountCode || null,
        displayColor: typeof displayColor === 'string' && displayColor.trim() ? displayColor.trim() : '#1f6feb',
        logoInitials: typeof logoInitials === 'string' && logoInitials.trim() ? logoInitials.trim() : name.slice(0, 2).toUpperCase(),
        companyId,
      },
    });

    return NextResponse.json({ data: account }, { status: 201 });
  } catch (error) {
    const classified = classifyCreateAccountError(error);
    console.error('POST /api/accounts error:', {
      code: classified.code,
      prismaCode: (error as { code?: string })?.code ?? null,
      message: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
    });
    return NextResponse.json(
      { error: classified.message, code: classified.code },
      { status: classified.status },
    );
  }
}
