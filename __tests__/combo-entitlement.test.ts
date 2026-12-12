/**
 * Combo entitlement scoping (Dec 12, 2026): plan_combo carries
 * payrollSync without apiAccess. Its keys may reach ONLY
 * GET /api/v1/accounts, POST /api/v1/journal-entries and
 * POST /api/v1/journal-entries/[id]/void; every other v1 route is
 * 403 payroll_sync_only. Key creation is allowed with the scope forced
 * to write_posting, the company switch can be enabled, and payroll
 * status treats the company as entitled. Full-API plans are unchanged.
 */
import { NextRequest } from 'next/server';
import {
  comboSecretMatches,
  isComboMetadata,
  isPayrollSyncAllowedRequest,
  subscriptionNoLongerCombo,
} from '@/lib/combo';
import { hashApiKey } from '@/lib/api-keys';

describe('isPayrollSyncAllowedRequest', () => {
  test.each([
    ['GET', '/api/v1/accounts'],
    ['POST', '/api/v1/journal-entries'],
    ['POST', '/api/v1/journal-entries/je_123/void'],
  ])('allows %s %s', (method, path) => {
    expect(isPayrollSyncAllowedRequest(method, path)).toBe(true);
  });

  test.each([
    ['GET', '/api/v1/journal-entries'],
    ['GET', '/api/v1/journal-entries/je_123'],
    ['POST', '/api/v1/accounts'],
    ['GET', '/api/v1/company'],
    ['GET', '/api/v1/contacts'],
    ['POST', '/api/v1/invoices'],
    ['POST', '/api/v1/invoices/inv_1/post'],
    ['GET', '/api/v1/reports/profit-loss'],
    ['POST', '/api/v1/journal-entries/je_123/void/extra'],
    ['DELETE', '/api/v1/journal-entries/je_123/void'],
    ['GET', '/api/v1'],
  ])('denies %s %s', (method, path) => {
    expect(isPayrollSyncAllowedRequest(method, path)).toBe(false);
  });
});

describe('combo helpers', () => {
  test('secret compare is exact and empty never matches', () => {
    expect(comboSecretMatches('s3cret-value', 's3cret-value')).toBe(true);
    expect(comboSecretMatches('s3cret-value', 's3cret-valuf')).toBe(false);
    expect(comboSecretMatches('', '')).toBe(false);
    expect(comboSecretMatches(null, 'x')).toBe(false);
    expect(comboSecretMatches('x', undefined)).toBe(false);
  });

  test('combo metadata discriminator', () => {
    expect(isComboMetadata({ app: 'nexvar-combo' })).toBe(true);
    expect(isComboMetadata({ app: 'ledgerpro' })).toBe(false);
    expect(isComboMetadata(null)).toBe(false);
    expect(isComboMetadata(undefined)).toBe(false);
  });

  test('still-combo subscription updates are not "switched away"', () => {
    expect(subscriptionNoLongerCombo({
      metadata: { app: 'nexvar-combo', planId: 'combo' },
      items: { data: [
        { price: { lookup_key: 'nexvarpay_combo_base_month' } },
        { price: { lookup_key: 'nexvarpay_combo_employees_month' } },
      ] },
    })).toBe(false);
    // Bare status update, no signals at all.
    expect(subscriptionNoLongerCombo({ metadata: {}, items: { data: [{ price: {} }] } })).toBe(false);
  });

  test('switched-away signals: restamped metadata or standalone prices', () => {
    expect(subscriptionNoLongerCombo({ metadata: { app: 'nexvar-pay', planId: 'growth' } })).toBe(true);
    expect(subscriptionNoLongerCombo({ metadata: { planId: 'growth' } })).toBe(true);
    expect(subscriptionNoLongerCombo({
      metadata: { app: 'nexvar-combo', planId: 'combo' },
      items: { data: [{ price: { lookup_key: 'nexvarpay_growth_base_month' } }] },
    })).toBe(true);
  });
});

// ── v1 auth pipeline + key management (mocked db) ─────────────

const mockApiKeyFindUnique = jest.fn();
const mockApiKeyUpdate = jest.fn();
const mockApiKeyCreate = jest.fn();
const mockApiKeyFindMany = jest.fn();
const mockRateUpsert = jest.fn();
const mockSubscriptionFindFirst = jest.fn();
const mockCompanyFindUnique = jest.fn();
const mockCompanyUpdate = jest.fn();
const mockJournalCount = jest.fn();
const mockJournalFindFirst = jest.fn();

jest.mock('@/lib/db', () => ({
  db: {
    apiKey: {
      findUnique: (...a: unknown[]) => mockApiKeyFindUnique(...a),
      update: (...a: unknown[]) => mockApiKeyUpdate(...a),
      create: (...a: unknown[]) => mockApiKeyCreate(...a),
      findMany: (...a: unknown[]) => mockApiKeyFindMany(...a),
    },
    apiRateCounter: { upsert: (...a: unknown[]) => mockRateUpsert(...a) },
    subscription: { findFirst: (...a: unknown[]) => mockSubscriptionFindFirst(...a) },
    company: {
      findUnique: (...a: unknown[]) => mockCompanyFindUnique(...a),
      update: (...a: unknown[]) => mockCompanyUpdate(...a),
    },
    journalEntry: {
      count: (...a: unknown[]) => mockJournalCount(...a),
      findFirst: (...a: unknown[]) => mockJournalFindFirst(...a),
    },
  },
}));

const mockRequireCompany = jest.fn();
jest.mock('@/lib/api-helpers', () => ({
  requireCompany: (...a: unknown[]) => mockRequireCompany(...a),
  auditLog: jest.fn().mockResolvedValue(undefined),
}));

import { authenticateApiRequest } from '@/lib/api/auth';
import { POST as createKey } from '@/app/api/keys/route';
import { POST as setAccess } from '@/app/api/keys/access/route';
import { GET as payrollStatus } from '@/app/api/payroll/status/route';

const token = 'lp_live_0123456789abcdef0123456789abcdef';
const comboKey = {
  id: 'key-combo',
  name: 'Nexvar Pay payroll sync',
  companyId: 'company-combo',
  permissions: ['write_posting'],
  keyHash: hashApiKey(token),
  expiresAt: null,
  revokedAt: null,
  company: {
    apiAccessEnabled: true,
    subscriptions: [{ plan: { apiAccess: false, payrollSync: true } }],
  },
};

const v1Req = (method: string, path: string) =>
  new NextRequest(`http://localhost${path}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
  });

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.LEDGERPRO_API_DISABLED;
  mockApiKeyFindUnique.mockResolvedValue(comboKey);
  mockApiKeyUpdate.mockResolvedValue({});
  mockRateUpsert.mockResolvedValue({ count: 1 });
  mockRequireCompany.mockResolvedValue({ companyId: 'company-combo', userId: 'owner-1', error: null });
  mockSubscriptionFindFirst.mockResolvedValue({ plan: { apiAccess: false, payrollSync: true } });
  mockCompanyFindUnique.mockResolvedValue({ apiAccessEnabled: true });
  mockCompanyUpdate.mockResolvedValue({});
  mockJournalCount.mockResolvedValue(0);
});

describe('authenticateApiRequest — payroll-sync-only plan', () => {
  test('GET accounts allowed even though the key is write_posting-only', async () => {
    const res = await authenticateApiRequest(v1Req('GET', '/api/v1/accounts'), { permission: 'read' });
    expect(res.error).toBeNull();
    expect(res.context?.payrollSyncOnly).toBe(true);
  });

  test('POST journal-entries and void allowed', async () => {
    expect((await authenticateApiRequest(v1Req('POST', '/api/v1/journal-entries'), { permission: 'write_posting' })).error).toBeNull();
    expect((await authenticateApiRequest(v1Req('POST', '/api/v1/journal-entries/je_9/void'), { permission: 'write_posting' })).error).toBeNull();
  });

  test.each([
    ['GET', '/api/v1/company'],
    ['GET', '/api/v1/journal-entries'],
    ['GET', '/api/v1/reports/balance-sheet'],
    ['POST', '/api/v1/invoices'],
  ])('%s %s is 403 payroll_sync_only', async (method, path) => {
    const res = await authenticateApiRequest(v1Req(method, path), { permission: 'read' });
    expect(res.error?.status).toBe(403);
    expect(await res.error!.json()).toMatchObject({ error: { code: 'payroll_sync_only' } });
  });

  test('plan with neither entitlement still gets api_plan_required', async () => {
    mockApiKeyFindUnique.mockResolvedValue({
      ...comboKey,
      company: { apiAccessEnabled: true, subscriptions: [{ plan: { apiAccess: false, payrollSync: false } }] },
    });
    const res = await authenticateApiRequest(v1Req('GET', '/api/v1/accounts'), { permission: 'read' });
    expect(res.error?.status).toBe(403);
    expect(await res.error!.json()).toMatchObject({ error: { code: 'api_plan_required' } });
  });

  test('full-API plan is not payrollSyncOnly and keeps permission checks', async () => {
    mockApiKeyFindUnique.mockResolvedValue({
      ...comboKey,
      permissions: ['read'],
      company: { apiAccessEnabled: true, subscriptions: [{ plan: { apiAccess: true, payrollSync: false } }] },
    });
    const ok = await authenticateApiRequest(v1Req('GET', '/api/v1/company'), { permission: 'read' });
    expect(ok.error).toBeNull();
    expect(ok.context?.payrollSyncOnly).toBe(false);
    const denied = await authenticateApiRequest(v1Req('POST', '/api/v1/journal-entries'), { permission: 'write_posting' });
    expect(denied.error?.status).toBe(403);
    expect(await denied.error!.json()).toMatchObject({ error: { code: 'insufficient_permissions' } });
  });
});

describe('key management — combo company', () => {
  const jsonReq = (path: string, body: unknown) =>
    new NextRequest(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  test('key creation forces write_posting scope', async () => {
    mockApiKeyCreate.mockImplementation(async ({ data }: any) => ({
      id: 'key-new', name: data.name, keyPrefix: data.keyPrefix,
      permissions: data.permissions, expiresAt: null, lastUsedAt: null,
      requestCount: 0, revokedAt: null, createdAt: new Date(),
    }));
    const res = await createKey(jsonReq('/api/keys', { name: 'Sync', permissions: ['read', 'write_draft'] }));
    expect(res.status).toBe(201);
    expect(mockApiKeyCreate.mock.calls[0][0].data.permissions).toEqual(['write_posting']);
  });

  test('company API switch can be enabled', async () => {
    const res = await setAccess(jsonReq('/api/keys/access', { enabled: true }));
    expect(res.status).toBe(200);
    expect(mockCompanyUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ data: { apiAccessEnabled: true } }),
    );
  });

  test('payroll status reports the company as entitled', async () => {
    mockApiKeyFindMany.mockResolvedValue([{
      id: 'key-combo', name: 'Nexvar Pay payroll sync', keyPrefix: 'lp_live_01234567',
      permissions: ['write_posting'], lastUsedAt: null, requestCount: 0, createdAt: new Date(),
    }]);
    const res = await payrollStatus(new NextRequest('http://localhost/api/payroll/status'));
    const body = await res.json();
    expect(body.data.planApiAccess).toBe(true);
    expect(body.data.payrollSync).toBe(true);
    expect(body.data.state).toBe('key_ready');
  });
});
