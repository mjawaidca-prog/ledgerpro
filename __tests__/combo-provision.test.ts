/**
 * Combo provisioning endpoint (Dec 12, 2026): POST /api/combo/provision
 * is called by Nexvar Pay after a combo checkout. It must be
 * secret-gated, idempotent by stripeSubscriptionId (key returned
 * once), refuse to overwrite a company billed elsewhere, and
 * create/find the owner + company on plan_combo with a write_posting
 * payroll-sync key. DB, company creation, and email are mocked.
 */
import { NextRequest } from 'next/server';

const mockSubFindFirst = jest.fn();
const mockSubUpdate = jest.fn();
const mockSubCreate = jest.fn();
const mockPlanFindUnique = jest.fn();
const mockUserFindFirst = jest.fn();
const mockUserCreate = jest.fn();
const mockMembershipFindMany = jest.fn();
const mockCompanyUpdate = jest.fn();
const mockApiKeyCreate = jest.fn();

const mockTx = {
  subscription: {
    findFirst: (...a: unknown[]) => mockSubFindFirst(...a),
    update: (...a: unknown[]) => mockSubUpdate(...a),
    create: (...a: unknown[]) => mockSubCreate(...a),
  },
  plan: { findUnique: (...a: unknown[]) => mockPlanFindUnique(...a) },
  user: {
    findFirst: (...a: unknown[]) => mockUserFindFirst(...a),
    create: (...a: unknown[]) => mockUserCreate(...a),
  },
  membership: { findMany: (...a: unknown[]) => mockMembershipFindMany(...a) },
  company: { update: (...a: unknown[]) => mockCompanyUpdate(...a) },
  apiKey: { create: (...a: unknown[]) => mockApiKeyCreate(...a) },
};

jest.mock('@/lib/db', () => ({
  db: { $transaction: async (cb: (tx: unknown) => unknown) => cb(mockTx) },
}));

const mockCreateCompany = jest.fn();
jest.mock('@/lib/create-company', () => ({
  createCompanyForUser: (...a: unknown[]) => mockCreateCompany(...a),
}));

const mockSendPasswordReset = jest.fn();
jest.mock('@/lib/email', () => ({
  sendPasswordReset: (...a: unknown[]) => mockSendPasswordReset(...a),
}));

jest.mock('@/lib/api-helpers', () => ({
  auditLog: jest.fn().mockResolvedValue(undefined),
}));

import { POST } from '@/app/api/combo/provision/route';

const OLD_ENV = { ...process.env };
const SECRET = 'combo-test-secret-value';

const body = (over: Record<string, unknown> = {}) => ({
  stripeSubscriptionId: 'sub_combo_1',
  stripeCustomerId: 'cus_combo_1',
  ownerEmail: 'Owner@Example.com',
  ownerName: 'Olivia Owner',
  companyName: 'Olivia Consulting Inc.',
  businessNumber: '123456789',
  planId: 'combo',
  status: 'active',
  ...over,
});

const post = (payload: unknown, secret: string | null = SECRET) =>
  POST(new NextRequest('http://localhost/api/combo/provision', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(secret ? { 'x-combo-secret': secret } : {}),
    },
    body: JSON.stringify(payload),
  }));

beforeEach(() => {
  jest.clearAllMocks();
  mockSubFindFirst.mockReset();
  process.env.COMBO_PROVISIONING_SECRET = SECRET;
  // Default: nothing provisioned yet, combo plan exists, brand-new
  // user + company.
  mockSubFindFirst
    .mockResolvedValueOnce(null) // idempotency check
    .mockResolvedValue({ // current subscription of the company
      id: 'sub_row_trial', planId: 'plan_free', status: 'trialing',
      stripeSubscriptionId: null, stripeCustomerId: null,
      plan: { id: 'plan_free', name: 'Free Trial', monthlyPrice: 0 },
    });
  mockPlanFindUnique.mockResolvedValue({ id: 'plan_combo', name: 'Combo' });
  mockUserFindFirst.mockResolvedValue(null);
  mockUserCreate.mockImplementation(async ({ data }: any) => ({ id: 'user_new', email: data.email }));
  mockMembershipFindMany.mockResolvedValue([]);
  mockCreateCompany.mockResolvedValue({ id: 'co_new' });
  mockSubUpdate.mockResolvedValue({});
  mockSubCreate.mockResolvedValue({});
  mockCompanyUpdate.mockResolvedValue({});
  mockApiKeyCreate.mockResolvedValue({ id: 'key_new' });
  mockSendPasswordReset.mockResolvedValue({ success: true });
});
afterAll(() => { process.env = OLD_ENV; });

test('unset secret disables the endpoint (503)', async () => {
  delete process.env.COMBO_PROVISIONING_SECRET;
  const res = await post(body());
  expect(res.status).toBe(503);
  expect((await res.json()).error).toBe('combo_provisioning_disabled');
});

test('wrong or missing secret is 401 and touches nothing', async () => {
  expect((await post(body(), 'wrong-secret')).status).toBe(401);
  expect((await post(body(), null)).status).toBe(401);
  expect(mockApiKeyCreate).not.toHaveBeenCalled();
});

test('invalid body is 400', async () => {
  expect((await post(body({ ownerEmail: 'not-an-email' }))).status).toBe(400);
  expect((await post(body({ stripeSubscriptionId: '' }))).status).toBe(400);
  expect((await post(body({ planId: 'growth' }))).status).toBe(400);
});

test('new customer: user + company created, plan_combo assigned, key minted once', async () => {
  const res = await post(body());
  expect(res.status).toBe(200);
  const json = await res.json();
  expect(json.ledgerproCompanyId).toBe('co_new');
  expect(json.apiKey).toMatch(/^lp_live_[0-9a-f]{32}$/);
  expect(json.created).toEqual({ user: true, company: true });
  expect(json.emailSent).toBe(true);

  // User stored normalized, with a hashed set-password token.
  const userData = mockUserCreate.mock.calls[0][0].data;
  expect(userData.email).toBe('owner@example.com');
  expect(userData.passwordHash).toBeTruthy();
  expect(userData.passwordResetTokenHash).toMatch(/^[0-9a-f]{64}$/);
  expect(mockSendPasswordReset).toHaveBeenCalledWith(
    'owner@example.com',
    expect.stringContaining('/reset-password?token='),
  );

  // Subscription row moved onto plan_combo with the Stripe ids.
  expect(mockSubUpdate).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({
      planId: 'plan_combo', status: 'active',
      stripeSubscriptionId: 'sub_combo_1', stripeCustomerId: 'cus_combo_1',
      trialEndsAt: null,
    }),
  }));
  // API switch on + BN recorded; key is write_posting-only, hash only.
  expect(mockCompanyUpdate).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ apiAccessEnabled: true, businessNumber: '123456789' }),
  }));
  const keyData = mockApiKeyCreate.mock.calls[0][0].data;
  expect(keyData.permissions).toEqual(['write_posting']);
  expect(keyData.name).toBe('Nexvar Pay payroll sync');
  expect(keyData.keyHash).toMatch(/^[0-9a-f]{64}$/);
  expect(JSON.stringify(keyData)).not.toContain(json.apiKey.slice('lp_live_'.length));
});

test('existing owner with one trial company: adopted, no email, no new company', async () => {
  mockUserFindFirst.mockResolvedValue({ id: 'user_1', email: 'owner@example.com' });
  mockMembershipFindMany.mockResolvedValue([
    { company: { id: 'co_existing', businessNumber: '123456789' } },
  ]);
  const res = await post(body());
  const json = await res.json();
  expect(res.status).toBe(200);
  expect(json.ledgerproCompanyId).toBe('co_existing');
  expect(json.created).toEqual({ user: false, company: false });
  expect(json.emailSent).toBe(false);
  expect(mockCreateCompany).not.toHaveBeenCalled();
  expect(mockSendPasswordReset).not.toHaveBeenCalled();
});

test('business number picks the matching company among several', async () => {
  mockUserFindFirst.mockResolvedValue({ id: 'user_1', email: 'owner@example.com' });
  mockMembershipFindMany.mockResolvedValue([
    { company: { id: 'co_other', businessNumber: '987654321' } },
    { company: { id: 'co_match', businessNumber: '123 456 789' } },
  ]);
  const json = await (await post(body())).json();
  expect(json.ledgerproCompanyId).toBe('co_match');
  expect(mockCreateCompany).not.toHaveBeenCalled();
});

test('idempotent replay returns the company and NO apiKey', async () => {
  mockSubFindFirst.mockReset();
  mockSubFindFirst.mockResolvedValue({ companyId: 'co_existing' });
  const res = await post(body());
  const json = await res.json();
  expect(res.status).toBe(200);
  expect(json).toEqual({ ledgerproCompanyId: 'co_existing', alreadyProvisioned: true });
  expect(json.apiKey).toBeUndefined();
  expect(mockApiKeyCreate).not.toHaveBeenCalled();
  expect(mockUserCreate).not.toHaveBeenCalled();
});

test('conflict: company already on a different live Stripe subscription', async () => {
  mockUserFindFirst.mockResolvedValue({ id: 'user_1', email: 'owner@example.com' });
  mockMembershipFindMany.mockResolvedValue([
    { company: { id: 'co_existing', businessNumber: '123456789' } },
  ]);
  mockSubFindFirst.mockReset();
  mockSubFindFirst
    .mockResolvedValueOnce(null)
    .mockResolvedValue({
      id: 'sub_row_pro', planId: 'plan_pro', status: 'active',
      stripeSubscriptionId: 'sub_other', stripeCustomerId: 'cus_other',
      plan: { id: 'plan_pro', name: 'Pro', monthlyPrice: 79 },
    });
  const res = await post(body());
  expect(res.status).toBe(409);
  expect((await res.json()).error).toBe('existing_subscription');
  expect(mockApiKeyCreate).not.toHaveBeenCalled();
  expect(mockSubUpdate).not.toHaveBeenCalled();
});

test('conflict: comp/Owner grant is never silently replaced by combo', async () => {
  mockUserFindFirst.mockResolvedValue({ id: 'user_1', email: 'owner@example.com' });
  mockMembershipFindMany.mockResolvedValue([
    { company: { id: 'co_existing', businessNumber: '123456789' } },
  ]);
  mockSubFindFirst.mockReset();
  mockSubFindFirst
    .mockResolvedValueOnce(null)
    .mockResolvedValue({
      id: 'sub_row_owner', planId: 'plan_owner', status: 'active',
      stripeSubscriptionId: null, stripeCustomerId: null,
      plan: { id: 'plan_owner', name: 'Owner', monthlyPrice: 0 },
    });
  const res = await post(body());
  expect(res.status).toBe(409);
  expect(mockSubUpdate).not.toHaveBeenCalled();
});

test('missing plan_combo row is a clear 503 (migration not applied)', async () => {
  mockPlanFindUnique.mockResolvedValue(null);
  const res = await post(body());
  expect(res.status).toBe(503);
  expect((await res.json()).error).toBe('combo_plan_not_configured');
  expect(mockUserCreate).not.toHaveBeenCalled();
});

test('set-password email failure is non-fatal and flagged', async () => {
  mockSendPasswordReset.mockRejectedValue(new Error('mailer down'));
  const res = await post(body());
  const json = await res.json();
  expect(res.status).toBe(200);
  expect(json.emailSent).toBe(false);
  expect(json.apiKey).toMatch(/^lp_live_/);
});
