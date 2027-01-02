import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from '@/lib/auth';
import { db } from '@/lib/db';
import { purgeCompany } from '@/lib/delete-company';

export const dynamic = 'force-dynamic';

const QA_SANDBOX_LEGAL_NAME = 'FICTIONAL QA SANDBOX — NOT A REGISTERED BUSINESS';
const QA_SANDBOX_NAME = 'LedgerPro QA Sandbox — Northern Pines Ltd.';
const SANDBOX_TX_OPTS = { maxWait: 10_000, timeout: 30_000 } as const;

function computeAprMarFiscalYear(now: Date): { fyStart: Date; fyEnd: Date } {
  const y = now.getUTCFullYear();
  const startYear = now.getUTCMonth() < 3 ? y - 1 : y;
  const fyStart = new Date(Date.UTC(startYear, 3, 1, 0, 0, 0, 0)); // Apr 1
  const fyEnd = new Date(Date.UTC(startYear + 1, 2, 31, 23, 59, 59, 999)); // Mar 31
  return { fyStart, fyEnd };
}

function formatSandboxError(err: unknown, fallback: string): { error: string; code: string } {
  const e = err as { name?: string; code?: string; message?: string } | null;
  const prismaCode = typeof e?.code === 'string' && /^P\d{4}$/.test(e.code) ? e.code : null;
  if (prismaCode) {
    return {
      error: `${fallback} (DB error ${prismaCode}). Please retry — any partial transaction was rolled back automatically.`,
      code: prismaCode,
    };
  }
  if (e?.name === 'PrismaClientValidationError') {
    return {
      error: `${fallback} (schema validation error). Please check server logs.`,
      code: 'PRISMA_VALIDATION_ERROR',
    };
  }
  const msg = typeof e?.message === 'string' ? e.message : '';
  if (msg && msg.length < 180 && !/prisma|select |insert |update |delete |postgresql/i.test(msg)) {
    return { error: `${fallback}: ${msg}`, code: 'SANDBOX_ERROR' };
  }
  return { error: fallback, code: 'SANDBOX_ERROR' };
}

async function findUserSandbox(userId: string) {
  const membership = await db.membership.findFirst({
    where: {
      userId,
      role: 'owner',
      company: { legalName: QA_SANDBOX_LEGAL_NAME },
    },
    include: {
      company: {
        select: {
          id: true,
          name: true,
          legalName: true,
          fiscalYearStart: true,
          fiscalYearEnd: true,
          province: true,
        },
      },
    },
  });
  return membership?.company ?? null;
}

async function seedSandboxCompany(userId: string) {
  const now = new Date();
  const { fyStart, fyEnd } = computeAprMarFiscalYear(now);
  const trialEndsAt = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);

  // Resolve Free Trial plan outside the transaction to minimize transaction duration.
  const freePlan =
    (await db.plan.findFirst({ where: { name: 'Free Trial' } })) ??
    (await db.plan.findFirst({ where: { monthlyPrice: 0 }, orderBy: { id: 'asc' } })) ??
    (await db.plan.findFirst({ orderBy: { monthlyPrice: 'asc' } }));
  if (!freePlan) {
    throw new Error('No subscription plan found in database.');
  }

  return db.$transaction(async (tx) => {
    const company = await tx.company.create({
      data: {
        name: QA_SANDBOX_NAME,
        legalName: QA_SANDBOX_LEGAL_NAME,
        fiscalYearStart: fyStart,
        fiscalYearEnd: fyEnd,
        businessType: 'corporation',
        province: 'AB',
        businessNumber: '999999999',
        gstNumber: '999999999RT0001',
        currency: 'CAD',
        locale: 'en-CA',
        timezone: 'America/Edmonton',
        onboardingComplete: true,
        enabledCurrencies: ['CAD'],
        apiAccessEnabled: false,
      },
    });

    await tx.membership.create({
      data: { userId, companyId: company.id, role: 'owner' },
    });

    await tx.subscription.create({
      data: {
        companyId: company.id,
        planId: freePlan.id,
        status: 'trialing',
        trialEndsAt,
        currentPeriodStart: now,
        currentPeriodEnd: trialEndsAt,
      },
    });

    // Batch-insert Chart of Accounts in a single strictly-typed query (no `as any`).
    await tx.chartOfAccount.createMany({
      data: [
        { companyId: company.id, code: '1010', name: 'QA Operating Chequing', type: 'asset', subType: 'current_asset', balance: 15000, active: true },
        { companyId: company.id, code: '1100', name: 'Accounts Receivable', type: 'asset', subType: 'current_asset', balance: 0, active: true },
        { companyId: company.id, code: '2100', name: 'QA Business Credit Card', type: 'liability', subType: 'current_liability', balance: 0, active: true },
        { companyId: company.id, code: '2200', name: 'Accounts Payable', type: 'liability', subType: 'current_liability', balance: 0, active: true },
        { companyId: company.id, code: '2300', name: 'GST/HST Payable', type: 'liability', subType: 'current_liability', balance: 0, active: true },
        { companyId: company.id, code: '2310', name: 'GST/HST Paid on Purchases (ITC)', type: 'asset', subType: 'current_asset', balance: 0, active: true },
        { companyId: company.id, code: '3000', name: 'Share Capital', type: 'equity', subType: 'common_shares', balance: 15000, active: true },
        { companyId: company.id, code: '3100', name: 'Retained Earnings', type: 'equity', subType: 'retained_earnings', balance: 0, active: true },
        { companyId: company.id, code: '4100', name: 'Service Revenue', type: 'income', subType: null, balance: 0, active: true },
        { companyId: company.id, code: '6400', name: 'Utilities', type: 'expense', subType: null, balance: 0, active: true },
        { companyId: company.id, code: '6600', name: 'Marketing & Advertising', type: 'expense', subType: null, balance: 0, active: true },
        { companyId: company.id, code: '6700', name: 'Meals & Entertainment', type: 'expense', subType: null, balance: 0, active: true },
        { companyId: company.id, code: '6800', name: 'Office Supplies', type: 'expense', subType: null, balance: 0, active: true },
        { companyId: company.id, code: '6900', name: 'Bank Fees', type: 'expense', subType: null, balance: 0, active: true },
      ],
    });

    const taxAccounts = await tx.chartOfAccount.findMany({
      where: { companyId: company.id, code: { in: ['2300', '2310'] } },
      select: { id: true, code: true },
    });
    const coa2300Id = taxAccounts.find((a) => a.code === '2300')?.id ?? null;
    const coa2310Id = taxAccounts.find((a) => a.code === '2310')?.id ?? null;

    const [chq, cc] = await Promise.all([
      tx.financialAccount.create({
        data: {
          companyId: company.id,
          name: 'QA Chequing (··1010)',
          kind: 'checking',
          institution: 'RBC',
          mask: '1010',
          currency: 'CAD',
          currentBalance: 15000,
          glAccountCode: '1010',
          syncStatus: 'manual',
        },
      }),
      tx.financialAccount.create({
        data: {
          companyId: company.id,
          name: 'QA Mastercard (··2100)',
          kind: 'creditcard',
          institution: 'RBC',
          mask: '2100',
          currency: 'CAD',
          currentBalance: 0,
          glAccountCode: '2100',
          syncStatus: 'manual',
        },
      }),
    ]);

    await tx.companyTaxConfiguration.create({
      data: {
        companyId: company.id,
        enabled: true,
        defaultPriceMode: 'inclusive',
        requireJurisdictionEvidence: false,
        gstHstOutputAccountId: coa2300Id,
        gstHstRecoverableAccountId: coa2310Id,
        configuredById: userId,
        configuredAt: now,
      },
    });

    await tx.companyTaxRegistration.create({
      data: {
        companyId: company.id,
        regime: 'gst_hst',
        registrationNumber: '999999999RT0001',
        province: 'AB',
        method: 'regular',
        filingFrequency: 'annual',
        validFrom: fyStart,
        active: true,
        reviewedById: userId,
        reviewedAt: now,
      },
    });

    await tx.journalEntry.create({
      data: {
        companyId: company.id,
        entryDate: fyStart,
        description: 'QA Sandbox opening capital',
        sourceType: 'manual',
        createdBy: userId,
        lines: {
          create: [
            { glAccountCode: '1010', description: 'Opening cash', debit: 15000, credit: 0 },
            { glAccountCode: '3000', description: 'Opening share capital', debit: 0, credit: 15000 },
          ],
        },
      },
    });

    await tx.transaction.createMany({
      data: [
        {
          companyId: company.id,
          financialAccountId: chq.id,
          date: now,
          description: 'INTERAC E-TRANSFER CUSTOMER PAYMENT',
          amount: 1050,
          currency: 'CAD',
          status: 'toreview',
          source: 'manual',
        },
        {
          companyId: company.id,
          financialAccountId: cc.id,
          date: now,
          description: 'BISTRO CLIENT LUNCH',
          amount: -105,
          currency: 'CAD',
          status: 'toreview',
          source: 'manual',
        },
        {
          companyId: company.id,
          financialAccountId: cc.id,
          date: now,
          description: 'STAPLES OFFICE SUPPLIES',
          amount: -52.5,
          currency: 'CAD',
          status: 'toreview',
          source: 'manual',
        },
        {
          companyId: company.id,
          financialAccountId: chq.id,
          date: now,
          description: 'MONTHLY ACCOUNT SERVICE FEE',
          amount: -15,
          currency: 'CAD',
          status: 'toreview',
          source: 'manual',
        },
      ],
    });

    await tx.bankRule.createMany({
      data: [
        {
          companyId: company.id,
          name: 'QA Staples Office Supplies',
          order: 1,
          op: 'contains',
          value: 'STAPLES',
          anyOf: [],
          scope: { accountIds: 'all', direction: 'out' },
          setCategoryCode: '6800',
          setTaxCode: 'GST5',
          setTaxRate: 5,
          setTaxInclusive: true,
          autoPost: false,
          enabled: true,
        },
        {
          companyId: company.id,
          name: 'QA Legacy Rule (Missing Tax Test)',
          order: 2,
          op: 'contains',
          value: 'BISTRO',
          anyOf: [],
          scope: { accountIds: 'all', direction: 'out' },
          setCategoryCode: '6700',
          setTaxCode: null,
          setTaxRate: null,
          setTaxInclusive: true,
          autoPost: false,
          enabled: true,
        },
      ],
    });

    await tx.auditLog.create({
      data: {
        companyId: company.id,
        userId,
        action: 'qa_sandbox.create',
        entityType: 'Company',
        entityId: company.id,
        metadata: { fictional: true, fiscalYear: 'Apr-Mar' },
      },
    });

    return company;
  }, SANDBOX_TX_OPTS);
}

/** GET /api/companies/qa-sandbox — check whether the caller has a QA sandbox company. */
export async function GET() {
  try {
    const session = await getServerSession();
    const userId = session?.user?.id;
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const existing = await findUserSandbox(userId);
    return NextResponse.json({
      data: existing
        ? { exists: true, companyId: existing.id, companyName: existing.name }
        : { exists: false, companyId: null, companyName: null },
    });
  } catch (err) {
    console.error('[qa-sandbox] GET error:', err);
    const { error, code } = formatSandboxError(err, 'Failed to check QA sandbox status');
    return NextResponse.json({ error, code }, { status: 500 });
  }
}

/** POST /api/companies/qa-sandbox — create or reset the caller's isolated QA sandbox company. */
export async function POST(req: NextRequest) {
  try {
    const session = await getServerSession();
    const userId = session?.user?.id;
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const reset = Boolean(body?.reset);

    const existing = await findUserSandbox(userId);
    if (existing && !reset) {
      const trialEndsAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
      await db.subscription.updateMany({
        where: { companyId: existing.id },
        data: { status: 'trialing', trialEndsAt },
      });
      return NextResponse.json({
        data: { companyId: existing.id, companyName: existing.name, created: false, reset: false },
      });
    }

    if (existing && reset) {
      if (existing.legalName !== QA_SANDBOX_LEGAL_NAME) {
        return NextResponse.json({ error: 'Refused: target company is not a QA sandbox.' }, { status: 403 });
      }
      await db.$transaction(async (tx: any) => {
        await purgeCompany(tx, existing.id);
      }, SANDBOX_TX_OPTS);
    }

    const created = await seedSandboxCompany(userId);
    return NextResponse.json(
      { data: { companyId: created.id, companyName: created.name, created: true, reset } },
      { status: 201 },
    );
  } catch (err) {
    console.error('[qa-sandbox] POST error:', err);
    const { error, code } = formatSandboxError(err, 'Failed to create QA sandbox company');
    return NextResponse.json({ error, code }, { status: 500 });
  }
}

/** DELETE /api/companies/qa-sandbox — safely delete ONLY the caller's fictional QA sandbox company. */
export async function DELETE() {
  try {
    const session = await getServerSession();
    const userId = session?.user?.id;
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const existing = await findUserSandbox(userId);
    if (!existing) {
      return NextResponse.json({ data: { deleted: false } });
    }
    if (existing.legalName !== QA_SANDBOX_LEGAL_NAME) {
      return NextResponse.json({ error: 'Refused: target company is not a QA sandbox.' }, { status: 403 });
    }

    await db.$transaction(async (tx: any) => {
      await purgeCompany(tx, existing.id);
    }, SANDBOX_TX_OPTS);
    return NextResponse.json({ data: { deleted: true, companyId: existing.id } });
  } catch (err) {
    console.error('[qa-sandbox] DELETE error:', err);
    const { error, code } = formatSandboxError(err, 'Failed to delete QA sandbox company');
    return NextResponse.json({ error, code }, { status: 500 });
  }
}
