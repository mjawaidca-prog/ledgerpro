import { NextRequest, NextResponse } from 'next/server';
import { safeErrorResponse } from '@/lib/api/safe-error';
import Stripe from 'stripe';
import { db } from '@/lib/db';
import { requireCompany } from '@/lib/api-helpers';
import {
  portalConfigurationParams,
  STRIPE_PORTAL_CONFIGURATION_ENV,
} from '@/lib/billing';
import { COMBO_PLAN_ID } from '@/lib/plans';
export const dynamic = 'force-dynamic';

function getStripe(): Stripe | null {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return null;
  return new Stripe(key);
}

export async function POST(req: NextRequest) {
  const stripe = getStripe();
  if (!stripe) {
    return NextResponse.json(
      { error: 'Stripe not configured — set STRIPE_SECRET_KEY' },
      { status: 500 }
    );
  }

  try {
    const { companyId, error } = await requireCompany(req, { roles: ['owner', 'admin'] });
    if (error) return error;

    const body = await req.json();
    const returnUrl = body.returnUrl || `${process.env.NEXTAUTH_URL || 'http://localhost:3003'}/settings/billing`;

    // Get the subscription with stripeCustomerId
    const subscription = await db.subscription.findFirst({
      where: { companyId, status: { in: ['trialing', 'active', 'past_due'] } },
      orderBy: { createdAt: 'desc' },
    });

    // Combo guard: the Books + Payroll Combo subscription is billed
    // by Nexvar Pay (one shared Stripe subscription for both apps).
    // LedgerPro's portal configuration has plan-switching ON, so a
    // combo customer opening it here could switch the shared
    // subscription onto a LedgerPro price and desync Nexvar Pay
    // (per-employee pricing, combo flags). Billing for the combo is
    // managed in Nexvar Pay only — never hand out this portal.
    if (subscription?.planId === COMBO_PLAN_ID) {
      const message =
        'Your Books + Payroll Combo billing is managed in Nexvar Pay, where one subscription covers both apps. Please manage your plan, payment method, or cancellation in Nexvar Pay.';
      return NextResponse.json(
        {
          error: 'combo_managed_via_nexvar_pay',
          code: 'combo_managed_via_nexvar_pay',
          message,
        },
        { status: 403 }
      );
    }

    if (!subscription?.stripeCustomerId) {
      return NextResponse.json(
        { error: 'No Stripe customer found. Please upgrade to a paid plan first.' },
        { status: 400 }
      );
    }

    // Product-specific portal configuration (plan-switching ON for
    // LedgerPro; Nexvar Pay uses its own with switching OFF). Unset
    // env = account-default configuration, as before.
    const portalSession = await stripe.billingPortal.sessions.create({
      customer: subscription.stripeCustomerId,
      return_url: returnUrl,
      ...portalConfigurationParams(
        process.env[STRIPE_PORTAL_CONFIGURATION_ENV],
      ),
    });

    return NextResponse.json({ data: { url: portalSession.url } });
  } catch (error: any) {
    console.error('[stripe] Portal session error:', error);
    return safeErrorResponse(error, 'Failed to create portal session');
  }
}
