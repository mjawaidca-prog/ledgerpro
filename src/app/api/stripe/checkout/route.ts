import { NextRequest, NextResponse } from 'next/server';
import { safeErrorResponse } from '@/lib/api/safe-error';
import Stripe from 'stripe';
import { db } from '@/lib/db';
import { requireCompany } from '@/lib/api-helpers';
import { COMBO_PLAN_ID, isComboPlan, isOwnerPlan } from '@/lib/plans';
import {
  buildCheckoutSessionParams,
  isPaidPlan,
  parseBillingInterval,
  resolveStripePriceId,
  resolveStripeTaxConfig,
  safeReturnUrl,
  stripePriceEnvVar,
} from '@/lib/billing';
export const dynamic = 'force-dynamic';

function getStripe(): Stripe | null {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return null;
  return new Stripe(key);
}

// POST /api/stripe/checkout — start a Stripe Checkout subscription.
// Body: { planId, interval?: 'month'|'year' (default month),
//         successUrl?, cancelUrl? }
// Annual prices come from STRIPE_PRICE_<PLAN>_ANNUAL env vars (see
// docs/BILLING-BLOCKERS-CHECKLIST.md); tax follows STRIPE_TAX_MODE
// (off by default — deploying this changes nothing live).
// The plan is NOT applied here: the webhook applies it after payment.
export async function POST(req: NextRequest) {
  const stripe = getStripe();
  if (!stripe) {
    return NextResponse.json(
      { error: 'Stripe not configured — set STRIPE_SECRET_KEY' },
      { status: 500 }
    );
  }

  try {
    // Billing is an owner/admin action, not any member's.
    const { companyId, userId, error } = await requireCompany(req, { roles: ['owner', 'admin'] });
    if (error) return error;

    const body = await req.json().catch(() => null);
    const planId = body?.planId;
    if (!planId || typeof planId !== 'string') {
      return NextResponse.json({ error: 'planId is required' }, { status: 400 });
    }

    const interval = parseBillingInterval(body?.interval ?? body?.billingInterval);
    if (!interval) {
      return NextResponse.json(
        { error: 'interval must be "month" or "year".', code: 'invalid_interval' },
        { status: 400 },
      );
    }

    // The Combo bundle is checked out in Nexvar Pay (one subscription
    // for both apps); LedgerPro never sells plan_combo standalone.
    if (planId === COMBO_PLAN_ID) {
      return NextResponse.json(
        {
          error: 'The Books + Payroll Combo is purchased through Nexvar Pay, where one subscription covers both apps.',
          code: 'combo_checkout_via_nexvar_pay',
        },
        { status: 400 },
      );
    }

    const plan = await db.plan.findUnique({ where: { id: planId } });
    if (!plan) {
      return NextResponse.json({ error: 'Plan not found' }, { status: 404 });
    }

    if (isComboPlan(plan)) {
      return NextResponse.json(
        {
          error: 'The Books + Payroll Combo is purchased through Nexvar Pay, where one subscription covers both apps.',
          code: 'combo_checkout_via_nexvar_pay',
        },
        { status: 400 },
      );
    }
    // The Owner plan is a platform-admin comp grant, never a purchase.
    if (isOwnerPlan(plan)) {
      return NextResponse.json(
        {
          error: 'The Owner plan can only be assigned by a platform administrator.',
          code: 'owner_plan_platform_only',
        },
        { status: 403 },
      );
    }
    if (!isPaidPlan(plan)) {
      return NextResponse.json(
        { error: 'The free plan does not need checkout.', code: 'free_plan_no_checkout' },
        { status: 400 },
      );
    }

    const tax = resolveStripeTaxConfig();
    if (tax.error) {
      console.error('[stripe] Tax configuration error:', tax.error);
      return NextResponse.json(
        { error: 'Tax collection is misconfigured. Please contact support.', code: 'tax_config_error' },
        { status: 500 },
      );
    }

    const subscription = await db.subscription.findFirst({
      where: { companyId, status: { in: ['trialing', 'active', 'past_due', 'canceled'] } },
      orderBy: { createdAt: 'desc' },
    });

    // A live Stripe subscription must be changed in the portal, not by
    // a second Checkout — that would create a second subscription and
    // double-bill the company.
    if (
      subscription?.stripeSubscriptionId &&
      ['active', 'past_due'].includes(subscription.status)
    ) {
      return NextResponse.json(
        {
          error:
            'This company already has a Stripe subscription. Change plans in the billing portal so Stripe prorates the difference.',
          code: 'portal_required',
        },
        { status: 409 },
      );
    }


    const priceId = resolveStripePriceId(plan, interval);
    if (!priceId) {
      return NextResponse.json(
        {
          error:
            interval === 'year'
              ? `Annual billing is not configured for plan "${plan.name}" yet. Set ${stripePriceEnvVar(plan.id, 'year')} to the annual Stripe price ID.`
              : `No Stripe price configured for plan "${plan.name}". Set stripePriceId in the Plan record or ${stripePriceEnvVar(plan.id, 'month')}.`,
          code: 'price_not_configured',
        },
        { status: 400 },
      );
    }

    const company = await db.company.findUnique({
      where: { id: companyId },
      select: { name: true },
    });

    const membership = await db.membership.findFirst({
      where: { companyId, role: 'owner' },
      include: { user: { select: { email: true } } },
    });

    let stripeCustomerId = subscription?.stripeCustomerId || null;
    if (!stripeCustomerId) {
      const customer = await stripe.customers.create({
        email: membership?.user?.email || undefined,
        name: company?.name || undefined,
        metadata: { companyId },
      });
      stripeCustomerId = customer.id;
    }

    const appOrigin = process.env.NEXTAUTH_URL || 'http://localhost:3003';
    const session = await stripe.checkout.sessions.create(
      buildCheckoutSessionParams({
        companyId,
        userId: userId || '',
        plan,
        interval,
        priceId,
        stripeCustomerId,
        successUrl: safeReturnUrl(
          body?.successUrl,
          `${appOrigin}/settings/billing?checkout=success`,
          appOrigin,
        ),
        cancelUrl: safeReturnUrl(
          body?.cancelUrl,
          `${appOrigin}/settings/billing?checkout=canceled`,
          appOrigin,
        ),
        tax,
      }),
    );

    if (!subscription?.stripeCustomerId && subscription) {
      await db.subscription.update({
        where: { id: subscription.id },
        data: { stripeCustomerId },
      });
    }

    return NextResponse.json({ data: { url: session.url } });
  } catch (error: any) {
    console.error('[stripe] Checkout session error:', error);
    return safeErrorResponse(error, 'Failed to create checkout session');
  }
}
