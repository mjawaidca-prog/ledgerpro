/**
 * Plan-switch hole fix (Dec 12, 2026): a company owner/admin could
 * PUT /api/subscriptions with any non-Owner planId and upgrade for
 * free. These tests pin the replacement rules in lib/billing and at
 * the route: paid plans only via Checkout/portal (webhook applies),
 * comp grants only by platform admin, safe free downgrade, and
 * existing paying/comped companies untouched.
 */
import { NextRequest } from 'next/server';

jest.mock('@/lib/db', () => ({
  db: {
    plan: { findUnique: jest.fn() },
    subscription: { findFirst: jest.fn(), update: jest.fn() },
  },
}));
jest.mock('@/lib/api-helpers', () => ({
  requireCompany: jest.fn(),
  auditLog: jest.fn(async () => {}),
}));
jest.mock('@/lib/platform/auth', () => ({
  requirePlatformAdmin: jest.fn(),
}));

import { db } from '@/lib/db';
import { requireCompany } from '@/lib/api-helpers';
import { requirePlatformAdmin } from '@/lib/platform/auth';
import { billingSwitchRoute, decidePlanSwitch } from '@/lib/billing';
import { PUT } from '@/app/api/subscriptions/route';

const mockDb = db as any;
const mockRequireCompany = requireCompany as jest.Mock;
const mockRequirePlatformAdmin = requirePlatformAdmin as jest.Mock;

const FREE = { id: 'plan_free', name: 'Free Trial', monthlyPrice: 0, annualPrice: 0, stripePriceId: null };
const BASIC = { id: 'plan_basic', name: 'Basic', monthlyPrice: 29, annualPrice: 290, stripePriceId: 'price_basic_m' };
const PRO = { id: 'plan_pro', name: 'Pro', monthlyPrice: 79, annualPrice: 790, stripePriceId: 'price_pro_m' };
const ENTERPRISE = { id: 'plan_enterprise', name: 'Enterprise', monthlyPrice: 199, annualPrice: 1990, stripePriceId: 'price_ent_m' };
const OWNER = { id: 'plan_owner', name: 'Owner', monthlyPrice: 0, annualPrice: 0, stripePriceId: null };

describe('decidePlanSwitch — pure rules', () => {
  const base = { currentStatus: 'trialing', stripeSubscriptionId: null, isPlatformAdmin: false };

  test('trial company cannot self-upgrade to a paid plan', () => {
    const d = decidePlanSwitch({ ...base, currentPlan: FREE, targetPlan: PRO });
    expect(d.action).toBe('checkout_required');
    expect(d.httpStatus).toBe(403);
    expect(d.update).toBeUndefined();
  });

  test('free/active comp company cannot self-upgrade either', () => {
    const d = decidePlanSwitch({ ...base, currentStatus: 'active', currentPlan: BASIC, targetPlan: ENTERPRISE });
    expect(d.action).toBe('checkout_required');
    expect(d.update).toBeUndefined();
  });

  test('paying Stripe customer changing paid plans goes to the portal (no double-bill)', () => {
    for (const target of [ENTERPRISE, BASIC]) {
      const d = decidePlanSwitch({
        currentPlan: PRO, targetPlan: target, currentStatus: 'active',
        stripeSubscriptionId: 'sub_123', isPlatformAdmin: false,
      });
      expect(d.action).toBe('portal_required');
      expect(d.httpStatus).toBe(409);
      expect(d.update).toBeUndefined();
    }
  });

  test('paying Stripe customer cannot drop to free directly while billing continues', () => {
    const d = decidePlanSwitch({
      currentPlan: PRO, targetPlan: FREE, currentStatus: 'active',
      stripeSubscriptionId: 'sub_123', isPlatformAdmin: false,
    });
    expect(d.action).toBe('portal_required');
    expect(d.update).toBeUndefined();
  });

  test('downgrade to free with no Stripe subscription is direct and cancels', () => {
    const d = decidePlanSwitch({
      currentPlan: PRO, targetPlan: FREE, currentStatus: 'active',
      stripeSubscriptionId: null, isPlatformAdmin: false,
    });
    expect(d.action).toBe('direct');
    expect(d.update).toMatchObject({ planId: 'plan_free', status: 'canceled', trialEndsAt: null });
    expect(d.update!.canceledAt).toBeInstanceOf(Date);
  });

  test('canceled Stripe subscription no longer blocks a direct free downgrade or a fresh checkout', () => {
    const down = decidePlanSwitch({
      currentPlan: PRO, targetPlan: FREE, currentStatus: 'canceled',
      stripeSubscriptionId: 'sub_old', isPlatformAdmin: false,
    });
    expect(down.action).toBe('direct');
    const up = decidePlanSwitch({
      currentPlan: FREE, targetPlan: BASIC, currentStatus: 'canceled',
      stripeSubscriptionId: 'sub_old', isPlatformAdmin: false,
    });
    expect(up.action).toBe('checkout_required');
  });

  test('Owner plan is forbidden for company owners/admins', () => {
    const d = decidePlanSwitch({ ...base, currentPlan: FREE, targetPlan: OWNER });
    expect(d.action).toBe('forbidden');
    expect(d.httpStatus).toBe(403);
  });

  test('platform-admin comp grant works for Owner and paid plans, activating the company', () => {
    for (const target of [OWNER, PRO]) {
      const d = decidePlanSwitch({
        currentPlan: FREE, targetPlan: target, currentStatus: 'trialing',
        stripeSubscriptionId: null, isPlatformAdmin: true,
      });
      expect(d.action).toBe('comp_grant');
      expect(d.update).toMatchObject({ planId: target.id, status: 'active', trialEndsAt: null, canceledAt: null });
    }
  });

  test('comp grant over a live Stripe subscription warns that billing continues', () => {
    const d = decidePlanSwitch({
      currentPlan: PRO, targetPlan: OWNER, currentStatus: 'active',
      stripeSubscriptionId: 'sub_123', isPlatformAdmin: true,
    });
    expect(d.action).toBe('comp_grant');
    expect(d.stripeWarning).toMatch(/keep billing/);
  });

  // Dec 26, 2026 regression: the Billing page sent every non-free
  // plan to Stripe Checkout, which rejects Owner unconditionally —
  // a platform admin with 2FA could see the Owner card but never
  // assign it. Owner/free must route to PUT /api/subscriptions.
  test('billing page routes Owner and free direct, paid plans to checkout', () => {
    expect(billingSwitchRoute(OWNER)).toBe('direct');
    expect(billingSwitchRoute({ id: 'plan_whatever', name: 'Owner' })).toBe('direct');
    expect(billingSwitchRoute(FREE)).toBe('direct');
    for (const paid of [BASIC, PRO, ENTERPRISE]) {
      expect(billingSwitchRoute(paid)).toBe('checkout');
    }
  });

  test('same plan is a no-op', () => {
    const d = decidePlanSwitch({ ...base, currentPlan: PRO, targetPlan: PRO });
    expect(d.action).toBe('noop');
    expect(d.update).toBeUndefined();
  });
});

describe('PUT /api/subscriptions — route enforcement', () => {
  const put = (planId: string) =>
    PUT(new NextRequest('http://localhost/api/subscriptions', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ planId }),
    }));

  beforeEach(() => {
    jest.clearAllMocks();
    mockRequireCompany.mockResolvedValue({ companyId: 'co_1', userId: 'u_1', error: null });
    mockRequirePlatformAdmin.mockResolvedValue({ ctx: null, error: new Response(null, { status: 403 }) });
    mockDb.subscription.update.mockImplementation(async ({ data }: any) => ({
      id: 'sub_row', companyId: 'co_1', ...data,
      plan: [FREE, BASIC, PRO, OWNER].find((p) => p.id === data.planId),
    }));
  });

  const currentSub = (plan: any, over: any = {}) => ({
    id: 'sub_row', companyId: 'co_1', planId: plan.id, plan,
    status: 'trialing', stripeSubscriptionId: null, stripeCustomerId: null, ...over,
  });

  test('owner cannot self-upgrade trial → Pro without payment (the original hole)', async () => {
    mockDb.plan.findUnique.mockResolvedValue(PRO);
    mockDb.subscription.findFirst.mockResolvedValue(currentSub(FREE));
    const res = await put('plan_pro');
    expect(res.status).toBe(403);
    const json = await res.json();
    expect(json.code).toBe('checkout_required');
    expect(mockDb.subscription.update).not.toHaveBeenCalled();
  });

  test('owner cannot self-assign the Owner plan', async () => {
    mockDb.plan.findUnique.mockResolvedValue(OWNER);
    mockDb.subscription.findFirst.mockResolvedValue(currentSub(FREE));
    const res = await put('plan_owner');
    expect(res.status).toBe(403);
    expect(mockDb.subscription.update).not.toHaveBeenCalled();
  });

  test('platform-admin comp grant still works (Owner $0 plan)', async () => {
    mockRequirePlatformAdmin.mockResolvedValue({ ctx: { userId: 'admin_1' }, error: null });
    mockDb.plan.findUnique.mockResolvedValue(OWNER);
    mockDb.subscription.findFirst.mockResolvedValue(currentSub(FREE));
    const res = await put('plan_owner');
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.code).toBe('comp_grant');
    expect(mockDb.subscription.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ planId: 'plan_owner', status: 'active', trialEndsAt: null }),
    }));
  });

  test('platform-admin can comp a paid plan (partner/client comp)', async () => {
    mockRequirePlatformAdmin.mockResolvedValue({ ctx: { userId: 'admin_1' }, error: null });
    mockDb.plan.findUnique.mockResolvedValue(PRO);
    mockDb.subscription.findFirst.mockResolvedValue(currentSub(FREE));
    const res = await put('plan_pro');
    expect(res.status).toBe(200);
    expect(mockDb.subscription.update).toHaveBeenCalled();
  });

  test('paying customer switching plans is sent to the portal, DB untouched', async () => {
    mockDb.plan.findUnique.mockResolvedValue(BASIC);
    mockDb.subscription.findFirst.mockResolvedValue(
      currentSub(PRO, { status: 'active', stripeSubscriptionId: 'sub_123' }),
    );
    const res = await put('plan_basic');
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('portal_required');
    expect(mockDb.subscription.update).not.toHaveBeenCalled();
  });

  test('safe downgrade: comped Pro → free applies directly and cancels', async () => {
    mockDb.plan.findUnique.mockResolvedValue(FREE);
    mockDb.subscription.findFirst.mockResolvedValue(currentSub(PRO, { status: 'active' }));
    const res = await put('plan_free');
    expect(res.status).toBe(200);
    expect(mockDb.subscription.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ planId: 'plan_free', status: 'canceled' }),
    }));
    // No platform-admin lookup needed for an ordinary downgrade.
    expect(mockRequirePlatformAdmin).not.toHaveBeenCalled();
  });
});
