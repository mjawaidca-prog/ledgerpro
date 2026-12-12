import { NextRequest, NextResponse } from 'next/server';
import Stripe from 'stripe';
import { db } from '@/lib/db';
import { isPaidPlan, knownStripePriceIds, planForStripePriceId } from '@/lib/billing';
import { COMBO_PLAN_ID, isComboPlan, isOwnerPlan } from '@/lib/plans';
import { isComboMetadata, subscriptionNoLongerCombo } from '@/lib/combo';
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

        // Combo checkouts are billed by Nexvar Pay on the shared
        // Stripe account, so this endpoint sees them too. Provisioning
        // (POST /api/combo/provision, called by Pay) owns applying
        // plan_combo — ignore here, never reject or misapply (the
        // session's companyId is a Nexvar Pay company, not ours).
        if (isComboMetadata(session.metadata)) {
          console.log('[stripe] Combo checkout completed; provisioning owns it:', session.id);
          break;
        }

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

        // plan_combo is never granted by a LedgerPro checkout either:
        // it has no LedgerPro Stripe price, so the strict price check
        // below could not vouch for it. Only provisioning assigns it.
        if (!plan || isOwnerPlan(plan) || isComboPlan(plan) || !isPaidPlan(plan)) {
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
        const syncPlan =
          plan && isPaidPlan(plan) && !isOwnerPlan(plan) && !isComboPlan(plan)
            ? { planId: plan.id }
            : {};

        // Combo subscriptions are matched by the stripeSubscriptionId
        // provisioning stored. While the subscription is still the
        // combo, only status/period sync (its prices are Pay catalog
        // prices, unknown here). If it was switched on the Pay side to
        // a standalone plan — metadata restamped, combo price lookup
        // keys gone, or a LedgerPro plan price now on it — the bundle
        // is over: drop to the free plan, same as a deletion.
        const stored = await db.subscription.findFirst({
          where: { stripeSubscriptionId: sub.id },
          select: { id: true, planId: true },
        });
        if (stored?.planId === COMBO_PLAN_ID) {
          const switchedAway =
            subscriptionNoLongerCombo(sub) ||
            (plan !== null && isPaidPlan(plan) && !isComboPlan(plan));
          if (switchedAway) {
            const freePlan = await db.plan.findFirst({ where: { name: 'Free Trial' } });
            await db.subscription.updateMany({
              where: { stripeSubscriptionId: sub.id },
              data: {
                status: 'canceled',
                canceledAt: new Date(),
                ...(freePlan ? { planId: freePlan.id } : {}),
              },
            });
            console.log('[stripe] Combo subscription switched away; dropped to free:', sub.id);
            break;
          }
          await db.subscription.updateMany({
            where: { stripeSubscriptionId: sub.id },
            data: {
              status,
              ...periodDates(sub),
              canceledAt: sub.cancel_at ? new Date(sub.cancel_at * 1000) : status === 'canceled' ? new Date() : null,
            },
          });
          break;
        }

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
        // leaving a canceled company on Pro/Enterprise (or Combo)
        // limits forever. Combo cancels land here too — matched by
        // the stored stripeSubscriptionId, one cancel stops both apps.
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
