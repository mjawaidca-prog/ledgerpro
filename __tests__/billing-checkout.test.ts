/**
 * Annual checkout + tax-at-checkout (Dec 12, 2026 blockers):
 *  - annual ($290/$790/$1,990 = 10-for-12) was advertised with no
 *    checkout path; annual price IDs now come from
 *    STRIPE_PRICE_<PLAN>_ANNUAL env vars, monthly from the Plan row
 *    (env override wins so a corrected CAD price can be swapped in);
 *  - prices are before tax but checkout added no GST/HST: tax is now
 *    STRIPE_TAX_MODE-gated (off by default = nothing changes live;
 *    automatic = Stripe Tax province-correct GST/HST/PST/QST;
 *    manual = fixed txr_ rates). Either can be enabled by env only.
 * Stripe is mocked; no live prices are created or charged.
 */
import { NextRequest } from 'next/server';

const mockSessionsCreate = jest.fn();
const mockCustomersCreate = jest.fn();

jest.mock('stripe', () =>
  jest.fn().mockImplementation(() => ({
    checkout: { sessions: { create: mockSessionsCreate } },
    customers: { create: mockCustomersCreate },
  })),
);
jest.mock('@/lib/db', () => ({
  db: {
    plan: { findUnique: jest.fn() },
    subscription: { findFirst: jest.fn(), update: jest.fn() },
    company: { findUnique: jest.fn() },
    membership: { findFirst: jest.fn() },
  },
}));
jest.mock('@/lib/api-helpers', () => ({ requireCompany: jest.fn() }));

import { db } from '@/lib/db';
import { requireCompany } from '@/lib/api-helpers';
import {
  buildCheckoutSessionParams,
  parseBillingInterval,
  portalConfigurationParams,
  STRIPE_PORTAL_CONFIGURATION_ENV,
  resolveStripePriceId,
  resolveStripeTaxConfig,
  safeReturnUrl,
  stripePriceEnvVar,
} from '@/lib/billing';
import { POST } from '@/app/api/stripe/checkout/route';

const mockDb = db as any;
const mockRequireCompany = requireCompany as jest.Mock;

const PRO = { id: 'plan_pro', name: 'Pro', monthlyPrice: 79, annualPrice: 790, stripePriceId: 'price_pro_monthly_db' };

describe('price + interval resolution', () => {
  test('env var names', () => {
    expect(stripePriceEnvVar('plan_basic', 'year')).toBe('STRIPE_PRICE_BASIC_ANNUAL');
    expect(stripePriceEnvVar('plan_pro', 'month')).toBe('STRIPE_PRICE_PRO_MONTHLY');
    expect(stripePriceEnvVar('plan_enterprise', 'year')).toBe('STRIPE_PRICE_ENTERPRISE_ANNUAL');
  });

  test('monthly falls back to the Plan row; annual needs env; env override wins', () => {
    expect(resolveStripePriceId(PRO, 'month', {})).toBe('price_pro_monthly_db');
    expect(resolveStripePriceId(PRO, 'year', {})).toBeNull();
    expect(resolveStripePriceId(PRO, 'year', { STRIPE_PRICE_PRO_ANNUAL: 'price_pro_annual' }))
      .toBe('price_pro_annual');
    expect(resolveStripePriceId(PRO, 'month', { STRIPE_PRICE_PRO_MONTHLY: 'price_pro_cad_new' }))
      .toBe('price_pro_cad_new');
  });

  test('interval parsing', () => {
    expect(parseBillingInterval(undefined)).toBe('month');
    expect(parseBillingInterval('monthly')).toBe('month');
    expect(parseBillingInterval('year')).toBe('year');
    expect(parseBillingInterval('annual')).toBe('year');
    expect(parseBillingInterval('weekly')).toBeNull();
  });
});

describe('tax configuration', () => {
  test('off by default — deploying changes nothing live', () => {
    expect(resolveStripeTaxConfig({})).toEqual({ mode: 'off', manualTaxRateIds: [] });
    expect(resolveStripeTaxConfig({ STRIPE_TAX_MODE: 'off' }).mode).toBe('off');
  });

  test('automatic (Stripe Tax) and manual modes; misconfiguration is an error, never silent', () => {
    expect(resolveStripeTaxConfig({ STRIPE_TAX_MODE: 'automatic' }).mode).toBe('automatic');
    expect(resolveStripeTaxConfig({ STRIPE_TAX_MODE: 'manual', STRIPE_TAX_RATE_IDS: 'txr_a, txr_b' }))
      .toEqual({ mode: 'manual', manualTaxRateIds: ['txr_a', 'txr_b'] });
    expect(resolveStripeTaxConfig({ STRIPE_TAX_MODE: 'manual' }).error).toMatch(/STRIPE_TAX_RATE_IDS/);
    expect(resolveStripeTaxConfig({ STRIPE_TAX_MODE: 'banana' }).error).toMatch(/not recognised/);
  });

  const paramsFor = (tax: ReturnType<typeof resolveStripeTaxConfig>) =>
    buildCheckoutSessionParams({
      companyId: 'co_1', userId: 'u_1', plan: PRO, interval: 'year',
      priceId: 'price_pro_annual', stripeCustomerId: 'cus_1',
      successUrl: 'https://app.example/ok', cancelUrl: 'https://app.example/no', tax,
    });

  test('tax off: plain session, annual price, interval in metadata', () => {
    const p = paramsFor(resolveStripeTaxConfig({}));
    expect(p.line_items).toEqual([{ price: 'price_pro_annual', quantity: 1 }]);
    expect(p.automatic_tax).toBeUndefined();
    // app discriminator on BOTH session and subscription: LedgerPro
    // and Nexvar Pay share one Stripe account, so each side stamps
    // its own checkouts (combo = "nexvar-combo", ours = "ledgerpro").
    expect(p.metadata).toMatchObject({ app: 'ledgerpro', planId: 'plan_pro', billingInterval: 'year', companyId: 'co_1' });
    expect(p.subscription_data?.metadata).toMatchObject({ app: 'ledgerpro', planId: 'plan_pro', billingInterval: 'year' });
  });

  test('automatic: Stripe Tax on, address collected and saved to the customer', () => {
    const p = paramsFor(resolveStripeTaxConfig({ STRIPE_TAX_MODE: 'automatic' }));
    expect(p.automatic_tax).toEqual({ enabled: true });
    expect(p.customer_update).toEqual({ address: 'auto', name: 'auto' });
    expect(p.billing_address_collection).toBe('required');
    expect(p.line_items![0].tax_rates).toBeUndefined();
  });

  test('manual: fixed tax rates on the line item, never combined with automatic_tax', () => {
    const p = paramsFor(resolveStripeTaxConfig({ STRIPE_TAX_MODE: 'manual', STRIPE_TAX_RATE_IDS: 'txr_gst5' }));
    expect(p.line_items).toEqual([{ price: 'price_pro_annual', quantity: 1, tax_rates: ['txr_gst5'] }]);
    expect(p.automatic_tax).toBeUndefined();
  });

  test('return URLs: same-origin honoured, external falls back', () => {
    expect(safeReturnUrl('/settings/billing?x=1', 'FB', 'https://app.example'))
      .toBe('https://app.example/settings/billing?x=1');
    expect(safeReturnUrl('https://evil.example/phish', 'FB', 'https://app.example')).toBe('FB');
    expect(safeReturnUrl(undefined, 'FB', 'https://app.example')).toBe('FB');
  });
});

describe('POST /api/stripe/checkout — route (mock Stripe)', () => {
  const OLD_ENV = { ...process.env };
  const post = (body: any) =>
    POST(new NextRequest('http://localhost/api/stripe/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }));

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.STRIPE_SECRET_KEY = 'sk_test_mock';
    delete process.env.STRIPE_TAX_MODE;
    delete process.env.STRIPE_PRICE_PRO_ANNUAL;
    delete process.env.STRIPE_PRICE_PRO_MONTHLY;
    mockRequireCompany.mockResolvedValue({ companyId: 'co_1', userId: 'u_1', error: null });
    mockDb.plan.findUnique.mockResolvedValue(PRO);
    mockDb.subscription.findFirst.mockResolvedValue({
      id: 'sub_row', status: 'trialing', stripeSubscriptionId: null, stripeCustomerId: 'cus_1',
    });
    mockDb.company.findUnique.mockResolvedValue({ name: 'Prairie Peak' });
    mockDb.membership.findFirst.mockResolvedValue({ user: { email: 'owner@example.com' } });
    mockSessionsCreate.mockResolvedValue({ url: 'https://checkout.stripe.com/mock' });
  });
  afterAll(() => { process.env = OLD_ENV; });

  test('annual checkout session uses the env annual price', async () => {
    process.env.STRIPE_PRICE_PRO_ANNUAL = 'price_pro_annual';
    const res = await post({ planId: 'plan_pro', interval: 'year' });
    expect(res.status).toBe(200);
    expect((await res.json()).data.url).toBe('https://checkout.stripe.com/mock');
    const params = mockSessionsCreate.mock.calls[0][0];
    expect(params.line_items).toEqual([{ price: 'price_pro_annual', quantity: 1 }]);
    expect(params.metadata.app).toBe('ledgerpro');
    expect(params.subscription_data.metadata.app).toBe('ledgerpro');
    expect(params.metadata.billingInterval).toBe('year');
    expect(params.automatic_tax).toBeUndefined(); // tax still off by default
  });

  test('annual without env price is a clear 400 naming the env var, no session created', async () => {
    const res = await post({ planId: 'plan_pro', interval: 'year' });
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.code).toBe('price_not_configured');
    expect(json.error).toMatch(/STRIPE_PRICE_PRO_ANNUAL/);
    expect(mockSessionsCreate).not.toHaveBeenCalled();
  });

  test('monthly checkout still uses the Plan-row price (existing behaviour preserved)', async () => {
    const res = await post({ planId: 'plan_pro' });
    expect(res.status).toBe(200);
    expect(mockSessionsCreate.mock.calls[0][0].line_items)
      .toEqual([{ price: 'price_pro_monthly_db', quantity: 1 }]);
  });

  test('STRIPE_TAX_MODE=automatic adds automatic_tax to the live session params', async () => {
    process.env.STRIPE_TAX_MODE = 'automatic';
    const res = await post({ planId: 'plan_pro' });
    expect(res.status).toBe(200);
    const params = mockSessionsCreate.mock.calls[0][0];
    expect(params.automatic_tax).toEqual({ enabled: true });
    expect(params.billing_address_collection).toBe('required');
  });

  test('existing Stripe subscriber is sent to the portal instead of a second checkout', async () => {
    mockDb.subscription.findFirst.mockResolvedValue({
      id: 'sub_row', status: 'active', stripeSubscriptionId: 'sub_123', stripeCustomerId: 'cus_1',
    });
    const res = await post({ planId: 'plan_pro', interval: 'year' });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('portal_required');
    expect(mockSessionsCreate).not.toHaveBeenCalled();
  });

  test('Owner and free plans cannot be checked out; bad interval rejected; owner/admin only', async () => {
    mockDb.plan.findUnique.mockResolvedValue({ id: 'plan_owner', name: 'Owner', monthlyPrice: 0, annualPrice: 0 });
    expect((await post({ planId: 'plan_owner' })).status).toBe(403);

    mockDb.plan.findUnique.mockResolvedValue({ id: 'plan_free', name: 'Free Trial', monthlyPrice: 0, annualPrice: 0 });
    expect((await post({ planId: 'plan_free' })).status).toBe(400);

    mockDb.plan.findUnique.mockResolvedValue(PRO);
    expect((await post({ planId: 'plan_pro', interval: 'weekly' })).status).toBe(400);

    expect(mockRequireCompany).toHaveBeenCalledWith(expect.anything(), { roles: ['owner', 'admin'] });
    expect(mockSessionsCreate).not.toHaveBeenCalled();
  });
});

describe('portal configuration (separate LedgerPro/Pay portals)', () => {
  test('env var name', () => {
    expect(STRIPE_PORTAL_CONFIGURATION_ENV).toBe('STRIPE_PORTAL_CONFIGURATION_ID');
  });

  test('unset/blank env omits configuration (account default, as before)', () => {
    expect(portalConfigurationParams(undefined)).toEqual({});
    expect(portalConfigurationParams(null)).toEqual({});
    expect(portalConfigurationParams('')).toEqual({});
    expect(portalConfigurationParams('   ')).toEqual({});
  });

  test('set env passes the configuration ID (trimmed)', () => {
    expect(portalConfigurationParams('bpc_1AbC2dEf')).toEqual({
      configuration: 'bpc_1AbC2dEf',
    });
    expect(portalConfigurationParams('  bpc_1AbC2dEf  ')).toEqual({
      configuration: 'bpc_1AbC2dEf',
    });
  });

  test('malformed env throws instead of silently using the default portal', () => {
    expect(() => portalConfigurationParams('price_123')).toThrow(
      /STRIPE_PORTAL_CONFIGURATION_ID/,
    );
    expect(() => portalConfigurationParams('bpc_')).toThrow();
    expect(() => portalConfigurationParams('bpc_has space')).toThrow();
  });
});
