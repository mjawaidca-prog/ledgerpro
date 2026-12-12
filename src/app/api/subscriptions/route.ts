import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireCompany, auditLog } from '@/lib/api-helpers';
import { requirePlatformAdmin } from '@/lib/platform/auth';
import { decidePlanSwitch, isPaidPlan } from '@/lib/billing';
import { isComboPlan, isOwnerPlan } from '@/lib/plans';
export const dynamic = 'force-dynamic';

// GET /api/subscriptions — get current subscription for the company
export async function GET(req: NextRequest) {
  try {
    const { companyId, error } = await requireCompany(req);
    if (error) return error;

    const subscription = await db.subscription.findFirst({
      where: { companyId, status: { in: ['trialing', 'active', 'past_due'] } },
      include: { plan: true },
      orderBy: { createdAt: 'desc' },
    });

    return NextResponse.json({ data: subscription });
  } catch (error) {
    console.error('GET /api/subscriptions error:', error);
    return NextResponse.json({ error: 'Failed to fetch subscription' }, { status: 500 });
  }
}

// PUT /api/subscriptions — switch plan
//
// SECURITY (Dec 12, 2026): this endpoint previously applied ANY
// non-Owner plan directly, so a company owner/admin could upgrade
// themselves to Pro/Enterprise for free with one API call. Now the
// decision lives in lib/billing.decidePlanSwitch:
//   - paid target, no live Stripe sub  -> 403 checkout_required
//   - paid/free target, live Stripe sub -> 409 portal_required
//     (change/cancel on the existing subscription; no double-billing,
//     no paying for a plan already left)
//   - free target, no live Stripe sub   -> direct downgrade/cancel
//   - platform admin                    -> explicit comp grant
//     (the Owner $0 plan and partner/client comps keep working)
// The paid plan itself is applied by the Stripe webhook after payment.
export async function PUT(req: NextRequest) {
  try {
    const { companyId, userId, error } = await requireCompany(req, { requireOnboarding: true, roles: ['owner', 'admin'] });
    if (error) return error;

    const body = await req.json().catch(() => null);
    const planId = body?.planId;

    if (!planId || typeof planId !== 'string') {
      return NextResponse.json({ error: 'planId is required' }, { status: 400 });
    }

    const plan = await db.plan.findUnique({ where: { id: planId } });
    if (!plan) {
      return NextResponse.json({ error: 'Plan not found' }, { status: 404 });
    }

    const current = await db.subscription.findFirst({
      where: { companyId, status: { in: ['trialing', 'active', 'past_due', 'canceled'] } },
      include: { plan: true },
      orderBy: { createdAt: 'desc' },
    });

    if (!current) {
      return NextResponse.json({ error: 'No active subscription found' }, { status: 404 });
    }

    // Only pay the platform-admin lookup when it could change the
    // outcome: a paid/Owner target (comp grant) — ordinary free
    // downgrades and same-plan no-ops never need it.
    let isPlatformAdmin = false;
    if (current.planId !== planId && (isPaidPlan(plan) || isOwnerPlan(plan) || isComboPlan(plan))) {
      const { ctx } = await requirePlatformAdmin();
      isPlatformAdmin = !!ctx;
    }

    const decision = decidePlanSwitch({
      currentPlan: current.plan,
      targetPlan: plan,
      currentStatus: current.status,
      stripeSubscriptionId: current.stripeSubscriptionId,
      isPlatformAdmin,
    });

    if (decision.action === 'noop') {
      return NextResponse.json({
        data: { ...current, plan },
        message: decision.message,
        code: decision.code,
      });
    }

    if (!decision.update) {
      return NextResponse.json(
        { error: decision.message, code: decision.code },
        { status: decision.httpStatus },
      );
    }

    const updated = await db.subscription.update({
      where: { id: current.id },
      data: decision.update,
      include: { plan: true },
    });

    await auditLog(companyId, userId, 'subscription.update', 'subscription', current.id, {
      previousPlan: current.planId,
      newPlan: planId,
      planName: plan.name,
      action: decision.action,
      compGrant: decision.action === 'comp_grant',
    });

    return NextResponse.json({
      data: updated,
      message: decision.message,
      code: decision.code,
      ...(decision.stripeWarning ? { warning: decision.stripeWarning } : {}),
    });
  } catch (error) {
    console.error('PUT /api/subscriptions error:', error);
    return NextResponse.json({ error: 'Failed to update subscription' }, { status: 500 });
  }
}
