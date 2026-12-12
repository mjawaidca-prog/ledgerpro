import { NextRequest, NextResponse } from 'next/server';
import Stripe from 'stripe';
import { db } from '@/lib/db';
import { isPaidPlan, knownStripePriceIds, planForStripePriceId } from '@/lib/billing';
import { isOwnerPlan } from '@/lib/plans';
export const dynamic = 'force-dynamic';

function getStripe(): Stripe | null {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return null;
  return new Stripe(key);
}

const periodDates = (sub: any) => ({
  // Newer Stripe API versions carry the period on the subscription
  // item, older ones on the subscription itself — read either.
  currentPeriodStart: new Date(
    (sub.current_period_start || sub.items?.data?.[0]?.current_period_start || 0) * 1000,
  ),
  currentPeriodEnd: new Date(
    (sub.current_period_end || sub.items?.data?.[0]?.current_period_end || 0) * 1000,
  ),
});

// POST /api/stripe/webhook — the ONLY place a paid plan is applied
// after checkout (plus portal changes/cancels syncing back).
// Signature-verified; plan resolution is strict (Dec 12, 2026):
// the old 'plan_pro' fallback granted Pro on any unrecognised
// checkout, and the price actually paid was never checked against
// the plan being granted.
export async function POST(req: NextRequest) {
  const stripe = getStripe();
  if (!stripe) {
    return NextResponse.json({ error: 'Stripe not configured — set STRIPE_SECRET_KEY' }, { status: 500 });
  }

  const body = await req.text();
  const sig = req.headers.get('stripe-signature') || '';
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET || '';

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(body, sig, webhookSecret);
  } catch (err: any) {
    console.error('[stripe] Webhook signature verification failed:', err.message);
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as any;
        const subscriptionId = session.subscription as string;
        const companyId = session.metadata?.companyId || session.client_reference_id;

        // A completed session with unpaid status (async payment
        // methods) has not paid yet — checkout.session.async_payment_
        // succeeded / subscription events will settle it. Never grant
        // a paid plan on an unpaid session.
        if (session.payment_status && !['paid', 'no_payment_required'].includes(session.payment_status)) {
          console.log('[stripe] Checkout completed but unpaid, not granting plan:', session.id, session.payment_status);
          break;
        }
        if (!companyId || !subscriptionId) break;

        const sub: any = await stripe.subscriptions.retrieve(subscriptionId);
        const paidPriceId: string | null = sub.items?.data?.[0]?.price?.id ?? null;
        const plans = await db.plan.findMany();

        // Plan from the metadata WE set at checkout, else from the
        // price actually paid. No default: an unrecognised checkout
        // grants nothing.
        const claimedPlanId =
          session.metadata?.planId || sub.metadata?.planId || sub.items?.data?.[0]?.price?.metadata?.planId;
        const plan =
          plans.find((p) => p.id === claimedPlanId) ??
          planForStripePriceId(plans, paidPriceId);

        if (!plan || isOwnerPlan(plan) || !isPaidPlan(plan)) {
          console.error('[stripe] Checkout for unknown/non-paid plan, not granting:', claimedPlanId, paidPriceId);
          break;
        }
        // If we know this plan's price IDs, the price paid must be one
        // of them (monthly DB/env or annual env).
        const known = knownStripePriceIds(plan);
        if (paidPriceId && known.length > 0 && !known.includes(paidPriceId)) {
          console.error('[stripe] Paid price does not match claimed plan, not granting:', plan.id, paidPriceId);
          break;
        }

        const existing = await db.subscription.findFirst({
          where: { companyId, status: { in: ['trialing', 'active', 'past_due', 'canceled'] } },
          orderBy: { createdAt: 'desc' },
        });

        const subData = {
          planId: plan.id,
          status: 'active' as const,
          stripeSubscriptionId: subscriptionId,
          stripeCustomerId: (session.customer as string) || existing?.stripeCustomerId || undefined,
          ...periodDates(sub),
          trialEndsAt: null,
          canceledAt: null,
        };

        if (existing) {
          await db.subscription.update({ where: { id: existing.id }, data: subData });
          console.log('[stripe] Subscription upgraded:', companyId, existing.id, '→', plan.id);
        } else {
          await db.subscription.create({ data: { ...subData, companyId } });
          console.log('[stripe] Subscription created:', companyId, plan.id);
        }
        break;
      }

      case 'customer.subscription.updated': {
        const sub: any = event.data.object;
        const status: any =
          sub.status === 'active' ? 'active'
          : sub.status === 'past_due' || sub.status === 'unpaid' ? 'past_due'
          : sub.status === 'canceled' || sub.status === 'incomplete_expired' ? 'canceled'
          : 'trialing';

        // Portal plan changes arrive here: sync the plan from the
        // subscription's current price when it is a known price.
        const plans = await db.plan.findMany();
        const plan = planForStripePriceId(plans, sub.items?.data?.[0]?.price?.id);
        const syncPlan = plan && isPaidPlan(plan) && !isOwnerPlan(plan) ? { planId: plan.id } : {};

        await db.subscription.updateMany({
          where: { stripeSubscriptionId: sub.id },
          data: {
            status,
            ...syncPlan,
            ...periodDates(sub),
            // cancel_at_period_end keeps access until period end; the
            // deleted event then finalises the downgrade.
            canceledAt: sub.cancel_at ? new Date(sub.cancel_at * 1000) : status === 'canceled' ? new Date() : null,
          },
        });
        break;
      }

      case 'customer.subscription.deleted': {
        const sub: any = event.data.object;
        // Paid period is over: drop to the free plan's caps instead of
        // leaving a canceled company on Pro/Enterprise limits forever.
        // Comp/Owner companies have no Stripe subscription and are
        // never touched by this.
        const freePlan = await db.plan.findFirst({ where: { name: 'Free Trial' } });
        await db.subscription.updateMany({
          where: { stripeSubscriptionId: sub.id },
          data: {
            status: 'canceled',
            canceledAt: new Date(),
            ...(freePlan ? { planId: freePlan.id } : {}),
          },
        });
        break;
      }
    }

    return NextResponse.json({ received: true });
  } catch (error) {
    console.error('[stripe] Webhook handler error:', error);
    return NextResponse.json({ error: 'Webhook handler failed' }, { status: 500 });
  }
}
