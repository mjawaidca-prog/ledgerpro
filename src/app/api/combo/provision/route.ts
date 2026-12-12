import { NextRequest, NextResponse } from 'next/server';
import { createHash, randomBytes } from 'node:crypto';
import { hash } from 'bcryptjs';
import { db } from '@/lib/db';
import { auditLog } from '@/lib/api-helpers';
import { generateApiKeyToken } from '@/lib/api-keys';
import { createCompanyForUser } from '@/lib/create-company';
import { sendPasswordReset } from '@/lib/email';
import { COMBO_PLAN_ID, isOwnerPlan } from '@/lib/plans';
import {
  COMBO_PAY_PLAN_IDS,
  comboSecretMatches,
  comboSubscriptionStatus,
  normalizeBusinessNumber,
  normalizeComboEmail,
} from '@/lib/combo';
export const dynamic = 'force-dynamic';

// POST /api/combo/provision — LedgerPro side of the LedgerPro + Nexvar
// Pay Combo (Dec 12, 2026). Nexvar Pay is the combo checkout/billing
// system of record; after a combo checkout completes there, Pay calls
// this endpoint (shared secret) so the customer gets their LedgerPro
// company on plan_combo with payroll sync already connected — no
// manual API-key paste.
//
// Contract (COMBO-SPEC Pay §5 / LedgerPro §3):
//   header x-combo-secret: COMBO_PROVISIONING_SECRET (same value both
//     apps; unset here => 503, feature off)
//   body { stripeSubscriptionId, stripeCustomerId, ownerEmail,
//          ownerName, companyName, businessNumber, planId, status }
//   200 { ledgerproCompanyId, apiKey, created: { user, company },
//         emailSent }            — apiKey returned exactly once
//   200 { ledgerproCompanyId, alreadyProvisioned: true }
//                                 — idempotent replay, NO apiKey
//   409 { error: 'existing_subscription' }
//                                 — company already billed elsewhere;
//                                   never overwrite / double-bill
//
// The minted key is write_posting-only; the v1 pipeline scopes
// payrollSync companies to the three payroll-sync routes regardless.

const SET_PASSWORD_TOKEN_DAYS = 7;

type ProvisionResult =
  | { kind: 'already'; companyId: string }
  | { kind: 'conflict' }
  | { kind: 'plan_missing' }
  | {
      kind: 'provisioned';
      companyId: string;
      userId: string;
      apiKey: string;
      createdUser: boolean;
      createdCompany: boolean;
    };

export async function POST(req: NextRequest) {
  const expectedSecret = process.env.COMBO_PROVISIONING_SECRET;
  if (!expectedSecret) {
    return NextResponse.json({ error: 'combo_provisioning_disabled' }, { status: 503 });
  }
  if (!comboSecretMatches(req.headers.get('x-combo-secret'), expectedSecret)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const stripeSubscriptionId =
    typeof body?.stripeSubscriptionId === 'string' ? body.stripeSubscriptionId.trim() : '';
  const stripeCustomerId =
    typeof body?.stripeCustomerId === 'string' && body.stripeCustomerId.trim()
      ? body.stripeCustomerId.trim()
      : null;
  const ownerEmail = normalizeComboEmail(body?.ownerEmail);
  const ownerName = typeof body?.ownerName === 'string' ? body.ownerName.trim() : '';
  const companyName = typeof body?.companyName === 'string' ? body.companyName.trim() : '';
  const businessNumber = normalizeBusinessNumber(body?.businessNumber);
  const payPlanId = typeof body?.planId === 'string' ? body.planId : null;
  const status = comboSubscriptionStatus(
    typeof body?.status === 'string' ? body.status : undefined,
  );

  if (!stripeSubscriptionId || !ownerEmail) {
    return NextResponse.json(
      { error: 'invalid_request', message: 'stripeSubscriptionId and a valid ownerEmail are required.' },
      { status: 400 },
    );
  }
  if (payPlanId && !(COMBO_PAY_PLAN_IDS as readonly string[]).includes(payPlanId)) {
    return NextResponse.json(
      { error: 'invalid_request', message: 'planId must be "combo" or "combo_partner".' },
      { status: 400 },
    );
  }

  // Set-password token for a brand-new user, generated up front so the
  // hash can be stored in the same transaction that creates the user;
  // the email itself is sent after commit (failure is non-fatal).
  const setPasswordToken = randomBytes(32).toString('hex');
  const randomPasswordHash = await hash(randomBytes(32).toString('hex'), 12);

  let result: ProvisionResult;
  try {
    result = await db.$transaction(async (tx): Promise<ProvisionResult> => {
      // Idempotency: this Stripe subscription already provisioned.
      // Return the company, never a second key.
      const already = await tx.subscription.findFirst({
        where: { stripeSubscriptionId },
        select: { companyId: true },
      });
      if (already) return { kind: 'already', companyId: already.companyId };

      const comboPlan = await tx.plan.findUnique({ where: { id: COMBO_PLAN_ID } });
      if (!comboPlan) return { kind: 'plan_missing' };

      // Find or create the owner (same email in both apps).
      let user = await tx.user.findFirst({
        where: { email: { equals: ownerEmail, mode: 'insensitive' } },
        select: { id: true, email: true },
      });
      let createdUser = false;
      if (!user) {
        user = await tx.user.create({
          data: {
            name: ownerName || ownerEmail.split('@')[0],
            email: ownerEmail,
            // Unusable random password; the customer sets their own via
            // the emailed set-password (reset) link.
            passwordHash: randomPasswordHash,
            emailVerified: new Date(),
            passwordResetTokenHash: createHash('sha256').update(setPasswordToken).digest('hex'),
            passwordResetExpiresAt: new Date(
              Date.now() + SET_PASSWORD_TOKEN_DAYS * 24 * 60 * 60 * 1000,
            ),
          },
          select: { id: true, email: true },
        });
        createdUser = true;
      }

      // Find the company: owner's company matching the business number,
      // else their single owned company (adopting it when it has no BN
      // yet), else create one. A BN that matches nothing while the
      // owner already has companies means a different business — create.
      const owned = await tx.membership.findMany({
        where: { userId: user.id, role: 'owner' },
        include: { company: { select: { id: true, businessNumber: true } } },
        orderBy: { createdAt: 'asc' },
      });
      let company: { id: string; businessNumber: string | null } | null = null;
      if (businessNumber) {
        company =
          owned.find(
            (m) => normalizeBusinessNumber(m.company.businessNumber) === businessNumber,
          )?.company ?? null;
        if (!company && owned.length === 1 && !owned[0].company.businessNumber) {
          company = owned[0].company;
        }
      } else if (owned.length === 1) {
        company = owned[0].company;
      }

      let createdCompany = false;
      if (!company) {
        const created = await createCompanyForUser(
          tx,
          user.id,
          companyName || ownerName || 'My Company',
        );
        company = { id: created.id, businessNumber: null };
        createdCompany = true;
      }

      // Conflict guard: never overwrite a company that is already
      // billed on a different live Stripe subscription (double-bill),
      // nor silently replace an Owner/comp grant with the combo.
      const current = await tx.subscription.findFirst({
        where: { companyId: company.id },
        include: { plan: { select: { id: true, name: true, monthlyPrice: true } } },
        orderBy: { createdAt: 'desc' },
      });
      if (current && !createdCompany) {
        const liveStripe =
          !!current.stripeSubscriptionId &&
          current.stripeSubscriptionId !== stripeSubscriptionId &&
          ['active', 'past_due', 'trialing'].includes(current.status);
        const compGrant =
          !current.stripeSubscriptionId &&
          current.status === 'active' &&
          (isOwnerPlan(current.plan) || Number(current.plan.monthlyPrice) > 0);
        if (liveStripe || compGrant) return { kind: 'conflict' };
      }

      const now = new Date();
      const periodEnd = new Date(now);
      periodEnd.setMonth(periodEnd.getMonth() + 1);
      const subData = {
        planId: COMBO_PLAN_ID,
        status,
        stripeSubscriptionId,
        stripeCustomerId: stripeCustomerId ?? current?.stripeCustomerId ?? null,
        currentPeriodStart: now,
        currentPeriodEnd: periodEnd,
        trialEndsAt: null,
        canceledAt: status === 'canceled' ? now : null,
      };
      if (current) {
        await tx.subscription.update({ where: { id: current.id }, data: subData });
      } else {
        await tx.subscription.create({ data: { ...subData, companyId: company.id } });
      }

      await tx.company.update({
        where: { id: company.id },
        data: {
          apiAccessEnabled: true,
          ...(businessNumber && !company.businessNumber ? { businessNumber } : {}),
        },
      });

      const { token, prefix, hash: keyHash } = generateApiKeyToken();
      await tx.apiKey.create({
        data: {
          companyId: company.id,
          name: 'Nexvar Pay payroll sync',
          keyPrefix: prefix,
          keyHash,
          permissions: ['write_posting'],
          createdById: user.id,
        },
      });

      return {
        kind: 'provisioned',
        companyId: company.id,
        userId: user.id,
        apiKey: token,
        createdUser,
        createdCompany,
      };
    });
  } catch (error) {
    console.error('[combo] Provisioning failed:', error);
    return NextResponse.json({ error: 'provisioning_failed' }, { status: 500 });
  }

  if (result.kind === 'already') {
    return NextResponse.json({
      ledgerproCompanyId: result.companyId,
      alreadyProvisioned: true,
    });
  }
  if (result.kind === 'conflict') {
    return NextResponse.json({ error: 'existing_subscription' }, { status: 409 });
  }
  if (result.kind === 'plan_missing') {
    console.error('[combo] plan_combo row missing — combo migration not applied?');
    return NextResponse.json({ error: 'combo_plan_not_configured' }, { status: 503 });
  }

  // New users get a set-password email (the existing reset flow).
  // Failure is non-fatal: provisioning stands, Pay surfaces emailSent.
  let emailSent = false;
  if (result.createdUser) {
    try {
      const base = process.env.NEXTAUTH_URL ?? 'https://ledgerpro.nexvarlab.com';
      await sendPasswordReset(ownerEmail, `${base}/reset-password?token=${setPasswordToken}`);
      emailSent = true;
    } catch (error) {
      console.error('[combo] Set-password email failed:', error);
      emailSent = false;
    }
  }

  await auditLog(result.companyId, result.userId, 'combo.provision', 'subscription', undefined, undefined, {
    stripeSubscriptionId,
    payPlanId,
    createdUser: result.createdUser,
    createdCompany: result.createdCompany,
    emailSent,
  });

  return NextResponse.json({
    ledgerproCompanyId: result.companyId,
    apiKey: result.apiKey,
    created: { user: result.createdUser, company: result.createdCompany },
    emailSent,
  });
}
