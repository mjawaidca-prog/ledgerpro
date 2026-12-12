/**
 * Combo billing guards (Dec 12, 2026): plan_combo is hidden from
 * standalone purchase (plans list, checkout, self-serve plan switch;
 * platform-admin comp still allowed), combo checkout sessions on the
 * shared Stripe account are ignored by LedgerPro's webhook
 * (provisioning owns them), combo subscription updates sync status,
 * switching away / deleting drops the company to the free plan, and
 * LedgerPro's own strict checkout granting is untouched.
 */
import { NextRequest } from 'next/server';
import { decidePlanSwitch } from '@/lib/billing';

const FREE = { id: 'plan_free', name: 'Free Trial', monthlyPrice: 0, annualPrice: 0 };
const BASIC = { id: 'plan_basic', name: 'Basic', monthlyPrice: 29, annualPrice: 290 };
const COMBO = { id: 'plan_combo', name: 'Combo', monthlyPrice: 45, annualPrice: 450 };

describe('decidePlanSwitch — combo target', () => {
  test('self-serve switch to combo is forbidden', () => {
    const d = decidePlanSwitch({
      currentPlan: FREE, targetPlan: COMBO, currentStatus: 'trialing',
      stripeSubscriptionId: null, isPlatformAdmin: false,
    });
    expect(d.action).toBe('forbidden');
    expect(d.httpStatus).toBe(403);
    expect(d.code).toBe('combo_checkout_via_nexvar_pay');
    expect(d.update).toBeUndefined();
  });

  test('platform-admin comp onto combo still works', () => {
    const d = decidePlanSwitch({
      currentPlan: FREE, targetPlan: COMBO, currentStatus: 'trialing',
      stripeSubscriptionId: null, isPlatformAdmin: true,
    });
    expect(d.action).toBe('comp_grant');
    expect(d.update?.planId).toBe('plan_combo');
  });

  test('combo subscriber switching away with a live sub goes to the portal', () => {
    const d = decidePlanSwitch({
      currentPlan: COMBO, targetPlan: BASIC, currentStatus: 'active',
      stripeSubscriptionId: 'sub_combo_1', isPlatformAdmin: false,
    });
    expect(d.action).toBe('portal_required');
  });
});

// ── Routes (mocked db / stripe / session) ─────────────────────

const mockPlanFindMany = jest.fn();
const mockPlanFindFirst = jest.fn();
const mockPlanFindUnique = jest.fn();
const mockSubFindFirst = jest.fn();
const mockSubUpdate = jest.fn();
const mockSubCreate = jest.fn();
const mockSubUpdateMany = jest.fn();

jest.mock('@/lib/db', () => ({
  db: {
    plan: {
      findMany: (...a: unknown[]) => mockPlanFindMany(...a),
      findFirst: (...a: unknown[]) => mockPlanFindFirst(...a),
      findUnique: (...a: unknown[]) => mockPlanFindUnique(...a),
    },
    subscription: {
      findFirst: (...a: unknown[]) => mockSubFindFirst(...a),
      update: (...a: unknown[]) => mockSubUpdate(...a),
      create: (...a: unknown[]) => mockSubCreate(...a),
      updateMany: (...a: unknown[]) => mockSubUpdateMany(...a),
    },
  },
}));

const mockRequirePlatformAdmin = jest.fn();
jest.mock('@/lib/platform/auth', () => ({
  requirePlatformAdmin: (...a: unknown[]) => mockRequirePlatformAdmin(...a),
}));

jest.mock('@/lib/api-helpers', () => ({
  requireCompany: jest.fn().mockResolvedValue({ companyId: 'co_1', userId: 'user_1', error: null }),
  auditLog: jest.fn().mockResolvedValue(undefined),
}));

const mockConstructEvent = jest.fn();
const mockRetrieveSub = jest.fn();
jest.mock('stripe', () =>
  jest.fn().mockImplementation(() => ({
    webhooks: { constructEvent: mockConstructEvent },
    subscriptions: { retrieve: mockRetrieveSub },
    checkout: { sessions: { create: jest.fn() } },
    customers: { create: jest.fn() },
  })),
);

import { GET as listPlans } from '@/app/api/subscriptions/plans/route';
import { POST as checkout } from '@/app/api/stripe/checkout/route';
import { POST as webhook } from '@/app/api/stripe/webhook/route';

const PLANS = [
  { ...FREE, stripePriceId: null },
  { ...BASIC, stripePriceId: 'price_basic_m' },
  { id: 'plan_pro', name: 'Pro', monthlyPrice: 79, annualPrice: 790, stripePriceId: 'price_pro_m' },
  { ...COMBO, stripePriceId: null },
  { id: 'plan_owner', name: 'Owner', monthlyPrice: 0, annualPrice: 0, stripePriceId: null },
];

const OLD_ENV = { ...process.env };

beforeEach(() => {
  jest.clearAllMocks();
  process.env.STRIPE_SECRET_KEY = 'sk_test_mock';
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_mock';
  mockPlanFindMany.mockResolvedValue(PLANS);
  mockPlanFindFirst.mockResolvedValue(PLANS[0]);
  mockRequirePlatformAdmin.mockResolvedValue({ ctx: null });
  mockSubUpdate.mockResolvedValue({});
  mockSubCreate.mockResolvedValue({});
  mockSubUpdateMany.mockResolvedValue({ count: 1 });
});
afterAll(() => { process.env = OLD_ENV; });

test('plans list hides combo (and owner) from ordinary callers', async () => {
  const res = await listPlans(new NextRequest('http://localhost/api/subscriptions/plans'));
  const json = await res.json();
  const ids = json.data.map((p: any) => p.id);
  expect(ids).toContain('plan_basic');
  expect(ids).not.toContain('plan_combo');
  expect(ids).not.toContain('plan_owner');
});

test('checkout rejects plan_combo with combo_checkout_via_nexvar_pay', async () => {
  const res = await checkout(new NextRequest('http://localhost/api/stripe/checkout', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ planId: 'plan_combo' }),
  }));
  expect(res.status).toBe(400);
  expect((await res.json()).code).toBe('combo_checkout_via_nexvar_pay');
  expect(mockPlanFindUnique).not.toHaveBeenCalled();
});

// ── Webhook ───────────────────────────────────────────────────

const postWebhook = () =>
  webhook(new NextRequest('http://localhost/api/stripe/webhook', {
    method: 'POST',
    headers: { 'stripe-signature': 'sig_mock' },
    body: '{}',
  }));

test('combo checkout.session.completed is ignored (provisioning owns it)', async () => {
  mockConstructEvent.mockReturnValue({
    type: 'checkout.session.completed',
    data: { object: {
      id: 'cs_combo', subscription: 'sub_combo_1', customer: 'cus_1',
      client_reference_id: 'pay_company_1', payment_status: 'paid',
      metadata: { app: 'nexvar-combo', planId: 'combo', companyId: 'pay_company_1' },
    } },
  });
  const res = await postWebhook();
  expect(res.status).toBe(200);
  expect(mockRetrieveSub).not.toHaveBeenCalled();
  expect(mockSubUpdate).not.toHaveBeenCalled();
  expect(mockSubCreate).not.toHaveBeenCalled();
});

test('a LedgerPro checkout claiming plan_combo grants nothing', async () => {
  mockConstructEvent.mockReturnValue({
    type: 'checkout.session.completed',
    data: { object: {
      id: 'cs_1', subscription: 'sub_new', customer: 'cus_1',
      client_reference_id: 'co_1', payment_status: 'paid',
      metadata: { companyId: 'co_1', planId: 'plan_combo' },
    } },
  });
  mockRetrieveSub.mockResolvedValue({
    id: 'sub_new', status: 'active', metadata: {},
    current_period_start: 1765000000, current_period_end: 1796536000,
    items: { data: [{ price: { id: 'price_whatever', metadata: {} } }] },
  });
  const res = await postWebhook();
  expect(res.status).toBe(200);
  expect(mockSubUpdate).not.toHaveBeenCalled();
  expect(mockSubCreate).not.toHaveBeenCalled();
});

const comboUpdatedEvent = (over: Record<string, unknown> = {}) => ({
  type: 'customer.subscription.updated',
  data: { object: {
    id: 'sub_combo_1', status: 'active', cancel_at: null,
    metadata: { app: 'nexvar-combo', planId: 'combo', companyId: 'pay_company_1' },
    current_period_start: 1765000000, current_period_end: 1796536000,
    items: { data: [
      { price: { id: 'price_combo_base', lookup_key: 'nexvarpay_combo_base_month' } },
      { price: { id: 'price_combo_emp', lookup_key: 'nexvarpay_combo_employees_month' }, quantity: 3 },
    ] },
    ...over,
  } },
});

test('combo subscription.updated syncs status, keeps plan_combo', async () => {
  mockSubFindFirst.mockResolvedValue({ id: 'sub_row', planId: 'plan_combo' });
  mockConstructEvent.mockReturnValue(comboUpdatedEvent({ status: 'past_due' }));
  const res = await postWebhook();
  expect(res.status).toBe(200);
  expect(mockSubUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { stripeSubscriptionId: 'sub_combo_1' },
    data: expect.objectContaining({ status: 'past_due' }),
  }));
  expect(mockSubUpdateMany.mock.calls[0][0].data.planId).toBeUndefined();
});

test('combo switched to a standalone Pay plan drops to free', async () => {
  mockSubFindFirst.mockResolvedValue({ id: 'sub_row', planId: 'plan_combo' });
  mockConstructEvent.mockReturnValue(comboUpdatedEvent({
    metadata: { app: 'nexvar-pay', planId: 'growth', companyId: 'pay_company_1' },
    items: { data: [{ price: { id: 'price_growth', lookup_key: 'nexvarpay_growth_base_month' } }] },
  }));
  const res = await postWebhook();
  expect(res.status).toBe(200);
  expect(mockSubUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { stripeSubscriptionId: 'sub_combo_1' },
    data: expect.objectContaining({ status: 'canceled', planId: 'plan_free' }),
  }));
});

test('combo subscription.deleted drops to free (one cancel stops both)', async () => {
  mockConstructEvent.mockReturnValue({
    type: 'customer.subscription.deleted',
    data: { object: { id: 'sub_combo_1', status: 'canceled', metadata: { app: 'nexvar-combo' } } },
  });
  const res = await postWebhook();
  expect(res.status).toBe(200);
  expect(mockSubUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { stripeSubscriptionId: 'sub_combo_1' },
    data: expect.objectContaining({ status: 'canceled', planId: 'plan_free' }),
  }));
});

test('own-plan portal update still syncs the plan from price', async () => {
  mockSubFindFirst.mockResolvedValue({ id: 'sub_row', planId: 'plan_basic' });
  mockConstructEvent.mockReturnValue({
    type: 'customer.subscription.updated',
    data: { object: {
      id: 'sub_own_1', status: 'active', cancel_at: null, metadata: {},
      current_period_start: 1765000000, current_period_end: 1796536000,
      items: { data: [{ price: { id: 'price_pro_m' } }] },
    } },
  });
  const res = await postWebhook();
  expect(res.status).toBe(200);
  expect(mockSubUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { stripeSubscriptionId: 'sub_own_1' },
    data: expect.objectContaining({ status: 'active', planId: 'plan_pro' }),
  }));
});

test('own checkout stamped app=ledgerpro is granted normally (discriminator does not trip the combo guard)', async () => {
  mockSubFindFirst.mockResolvedValue({ id: 'sub_row', stripeCustomerId: 'cus_1' });
  mockConstructEvent.mockReturnValue({
    type: 'checkout.session.completed',
    data: { object: {
      id: 'cs_own', subscription: 'sub_own_new', customer: 'cus_1',
      client_reference_id: 'co_1', payment_status: 'paid',
      metadata: { app: 'ledgerpro', companyId: 'co_1', planId: 'plan_basic', billingInterval: 'month' },
    } },
  });
  mockRetrieveSub.mockResolvedValue({
    id: 'sub_own_new', status: 'active',
    metadata: { app: 'ledgerpro', companyId: 'co_1', planId: 'plan_basic' },
    current_period_start: 1765000000, current_period_end: 1796536000,
    items: { data: [{ price: { id: 'price_basic_m', metadata: {} } }] },
  });
  const res = await postWebhook();
  expect(res.status).toBe(200);
  expect(mockSubUpdate).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: 'sub_row' },
    data: expect.objectContaining({
      planId: 'plan_basic', status: 'active', stripeSubscriptionId: 'sub_own_new',
    }),
  }));
  expect(mockSubCreate).not.toHaveBeenCalled();
});
