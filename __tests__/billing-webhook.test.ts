/**
 * Stripe webhook granting rules (Dec 12, 2026): the webhook is the
 * only place a paid plan is applied after Checkout, so it must grant
 * exactly what was paid for — no 'plan_pro' default on unrecognised
 * checkouts, no grant on unpaid sessions, price/plan mismatch
 * rejected — while the normal checkout→upgrade, portal change, and
 * cancel→free paths keep working. Stripe + DB are mocked.
 */
import { NextRequest } from 'next/server';

const mockConstructEvent = jest.fn();
const mockRetrieveSub = jest.fn();

jest.mock('stripe', () =>
  jest.fn().mockImplementation(() => ({
    webhooks: { constructEvent: mockConstructEvent },
    subscriptions: { retrieve: mockRetrieveSub },
  })),
);
jest.mock('@/lib/db', () => ({
  db: {
    plan: { findMany: jest.fn(), findFirst: jest.fn() },
    subscription: { findFirst: jest.fn(), update: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
  },
}));

import { db } from '@/lib/db';
import { POST } from '@/app/api/stripe/webhook/route';

const mockDb = db as any;
const OLD_ENV = { ...process.env };

const PLANS = [
  { id: 'plan_free', name: 'Free Trial', monthlyPrice: 0, annualPrice: 0, stripePriceId: null },
  { id: 'plan_basic', name: 'Basic', monthlyPrice: 29, annualPrice: 290, stripePriceId: 'price_basic_m' },
  { id: 'plan_pro', name: 'Pro', monthlyPrice: 79, annualPrice: 790, stripePriceId: 'price_pro_m' },
  { id: 'plan_owner', name: 'Owner', monthlyPrice: 0, annualPrice: 0, stripePriceId: null },
];

const post = () =>
  POST(new NextRequest('http://localhost/api/stripe/webhook', {
    method: 'POST',
    headers: { 'stripe-signature': 'sig_mock' },
    body: '{}',
  }));

const checkoutEvent = (over: any = {}) => ({
  type: 'checkout.session.completed',
  data: {
    object: {
      id: 'cs_1', subscription: 'sub_new', customer: 'cus_1',
      client_reference_id: 'co_1', payment_status: 'paid',
      metadata: { companyId: 'co_1', planId: 'plan_pro', billingInterval: 'year' },
      ...over,
    },
  },
});

const stripeSub = (priceId: string) => ({
  id: 'sub_new', status: 'active', metadata: {},
  current_period_start: 1765000000, current_period_end: 1796536000,
  items: { data: [{ price: { id: priceId, metadata: {} } }] },
});

beforeEach(() => {
  jest.clearAllMocks();
  process.env.STRIPE_SECRET_KEY = 'sk_test_mock';
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_mock';
  process.env.STRIPE_PRICE_PRO_ANNUAL = 'price_pro_annual';
  mockDb.plan.findMany.mockResolvedValue(PLANS);
  mockDb.plan.findFirst.mockResolvedValue(PLANS[0]);
  mockDb.subscription.findFirst.mockResolvedValue({
    id: 'sub_row', companyId: 'co_1', planId: 'plan_free', status: 'trialing', stripeCustomerId: 'cus_1',
  });
  mockDb.subscription.update.mockResolvedValue({});
  mockDb.subscription.create.mockResolvedValue({});
  mockDb.subscription.updateMany.mockResolvedValue({ count: 1 });
});
afterAll(() => { process.env = OLD_ENV; });

test('annual checkout completion upgrades trial → Pro and records the Stripe ids', async () => {
  mockConstructEvent.mockReturnValue(checkoutEvent());
  mockRetrieveSub.mockResolvedValue(stripeSub('price_pro_annual'));
  const res = await post();
  expect(res.status).toBe(200);
  expect(mockDb.subscription.update).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: 'sub_row' },
    data: expect.objectContaining({
      planId: 'plan_pro', status: 'active',
      stripeSubscriptionId: 'sub_new', stripeCustomerId: 'cus_1', trialEndsAt: null,
    }),
  }));
});

test('unpaid checkout session grants nothing', async () => {
  mockConstructEvent.mockReturnValue(checkoutEvent({ payment_status: 'unpaid' }));
  const res = await post();
  expect(res.status).toBe(200);
  expect(mockDb.subscription.update).not.toHaveBeenCalled();
  expect(mockDb.subscription.create).not.toHaveBeenCalled();
});

test('unknown plan grants nothing (no plan_pro default)', async () => {
  mockConstructEvent.mockReturnValue(checkoutEvent({
    metadata: { companyId: 'co_1', planId: 'plan_nope' },
  }));
  mockRetrieveSub.mockResolvedValue(stripeSub('price_unknown'));
  await post();
  expect(mockDb.subscription.update).not.toHaveBeenCalled();
  expect(mockDb.subscription.create).not.toHaveBeenCalled();
});

test('paid price that does not match the claimed plan grants nothing', async () => {
  // Metadata claims Pro but the customer actually paid the Basic price.
  mockConstructEvent.mockReturnValue(checkoutEvent());
  mockRetrieveSub.mockResolvedValue(stripeSub('price_basic_m'));
  await post();
  expect(mockDb.subscription.update).not.toHaveBeenCalled();
});

test('Owner plan can never be granted by webhook', async () => {
  mockConstructEvent.mockReturnValue(checkoutEvent({
    metadata: { companyId: 'co_1', planId: 'plan_owner' },
  }));
  mockRetrieveSub.mockResolvedValue(stripeSub('price_pro_m'));
  await post();
  expect(mockDb.subscription.update).not.toHaveBeenCalled();
});

test('portal plan change syncs plan from the new price', async () => {
  mockConstructEvent.mockReturnValue({
    type: 'customer.subscription.updated',
    data: { object: { ...stripeSub('price_basic_m'), id: 'sub_123' } },
  });
  await post();
  expect(mockDb.subscription.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { stripeSubscriptionId: 'sub_123' },
    data: expect.objectContaining({ status: 'active', planId: 'plan_basic' }),
  }));
});

test('subscription deletion cancels and drops the company to the free plan', async () => {
  mockConstructEvent.mockReturnValue({
    type: 'customer.subscription.deleted',
    data: { object: { id: 'sub_123' } },
  });
  await post();
  expect(mockDb.subscription.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { stripeSubscriptionId: 'sub_123' },
    data: expect.objectContaining({ status: 'canceled', planId: 'plan_free' }),
  }));
});

test('bad signature is rejected before any DB write', async () => {
  mockConstructEvent.mockImplementation(() => { throw new Error('bad sig'); });
  const res = await post();
  expect(res.status).toBe(400);
  expect(mockDb.subscription.update).not.toHaveBeenCalled();
  expect(mockDb.subscription.updateMany).not.toHaveBeenCalled();
});
