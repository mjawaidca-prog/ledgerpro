/**
 * Stripe billing portal guard (Dec 12, 2026 combo gap): LedgerPro's
 * portal configuration has plan-switching ON. A Books + Payroll
 * Combo customer (plan_combo, billed by Nexvar Pay on the shared
 * Stripe subscription) POSTing directly to /api/stripe/portal must
 * NOT receive that portal — switching the shared subscription onto
 * a LedgerPro price would desync Nexvar Pay. Combo billing is
 * managed in Nexvar Pay. Non-combo behaviour is unchanged.
 * Stripe is mocked; no live portal sessions are created.
 */
import { NextRequest } from 'next/server';

const mockPortalCreate = jest.fn();

jest.mock('stripe', () =>
  jest.fn().mockImplementation(() => ({
    billingPortal: { sessions: { create: mockPortalCreate } },
  })),
);
jest.mock('@/lib/db', () => ({
  db: {
    subscription: { findFirst: jest.fn() },
  },
}));
jest.mock('@/lib/api-helpers', () => ({ requireCompany: jest.fn() }));

import { db } from '@/lib/db';
import { requireCompany } from '@/lib/api-helpers';
import { POST } from '@/app/api/stripe/portal/route';

const mockDb = db as any;
const mockRequireCompany = requireCompany as jest.Mock;

describe('POST /api/stripe/portal — combo guard', () => {
  const OLD_ENV = { ...process.env };
  const post = (body: any = {}) =>
    POST(new NextRequest('http://localhost/api/stripe/portal', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }));

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.STRIPE_SECRET_KEY = 'sk_test_mock';
    delete process.env.STRIPE_PORTAL_CONFIGURATION_ID;
    mockRequireCompany.mockResolvedValue({ companyId: 'co_1', userId: 'u_1', error: null });
    mockPortalCreate.mockResolvedValue({ url: 'https://billing.stripe.com/mock' });
  });
  afterAll(() => { process.env = OLD_ENV; });

  test('combo customer is rejected 403 combo_managed_via_nexvar_pay, no portal session created', async () => {
    mockDb.subscription.findFirst.mockResolvedValue({
      id: 'sub_row', planId: 'plan_combo', status: 'active',
      stripeSubscriptionId: 'sub_combo_1', stripeCustomerId: 'cus_1',
    });
    const res = await post();
    expect(res.status).toBe(403);
    const json = await res.json();
    expect(json.error).toBe('combo_managed_via_nexvar_pay');
    expect(json.code).toBe('combo_managed_via_nexvar_pay');
    expect(json.message).toMatch(/managed in Nexvar Pay/);
    expect(mockPortalCreate).not.toHaveBeenCalled();
  });

  test('combo guard fires even without a Stripe customer id on file (never falls through)', async () => {
    mockDb.subscription.findFirst.mockResolvedValue({
      id: 'sub_row', planId: 'plan_combo', status: 'past_due',
      stripeSubscriptionId: 'sub_combo_1', stripeCustomerId: null,
    });
    const res = await post();
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('combo_managed_via_nexvar_pay');
    expect(mockPortalCreate).not.toHaveBeenCalled();
  });

  test('non-combo subscriber still gets a portal session (unchanged)', async () => {
    mockDb.subscription.findFirst.mockResolvedValue({
      id: 'sub_row', planId: 'plan_pro', status: 'active',
      stripeSubscriptionId: 'sub_own_1', stripeCustomerId: 'cus_1',
    });
    const res = await post({ returnUrl: 'https://app.example/settings/billing' });
    expect(res.status).toBe(200);
    expect((await res.json()).data.url).toBe('https://billing.stripe.com/mock');
    expect(mockPortalCreate).toHaveBeenCalledWith({
      customer: 'cus_1',
      return_url: 'https://app.example/settings/billing',
    });
  });

  test('non-combo with portal configuration env passes it through (unchanged)', async () => {
    process.env.STRIPE_PORTAL_CONFIGURATION_ID = 'bpc_1AbC2dEf';
    mockDb.subscription.findFirst.mockResolvedValue({
      id: 'sub_row', planId: 'plan_basic', status: 'active',
      stripeSubscriptionId: 'sub_own_1', stripeCustomerId: 'cus_1',
    });
    const res = await post();
    expect(res.status).toBe(200);
    expect(mockPortalCreate).toHaveBeenCalledWith(
      expect.objectContaining({ customer: 'cus_1', configuration: 'bpc_1AbC2dEf' }),
    );
  });

  test('no Stripe customer is still the existing 400 (unchanged)', async () => {
    mockDb.subscription.findFirst.mockResolvedValue({
      id: 'sub_row', planId: 'plan_free', status: 'trialing',
      stripeSubscriptionId: null, stripeCustomerId: null,
    });
    const res = await post();
    expect(res.status).toBe(400);
    expect(mockPortalCreate).not.toHaveBeenCalled();
  });
});
