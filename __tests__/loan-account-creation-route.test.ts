import { NextRequest } from 'next/server';

const mockFinancialAccountCreate = jest.fn();
const mockFinancialAccountFindFirst = jest.fn();
const mockChartOfAccountFindFirst = jest.fn();
const mockChartOfAccountFindMany = jest.fn();
const mockChartOfAccountCreateMany = jest.fn();
const mockCompanyFindUnique = jest.fn();
const mockConnectionFindFirst = jest.fn();
const mockConnectionUpdate = jest.fn();
const mockFeedAccountFindFirst = jest.fn();
const mockFeedAccountUpdate = jest.fn();

jest.mock('@/lib/db', () => ({
  db: {
    $transaction: async function (fn: any) { return fn(this); },
    $queryRaw: jest.fn().mockResolvedValue([]),
    company: {
      findUnique: (...a: unknown[]) => mockCompanyFindUnique(...a),
    },
    chartOfAccount: {
      findFirst: (...a: unknown[]) => mockChartOfAccountFindFirst(...a),
      findMany: (...a: unknown[]) => mockChartOfAccountFindMany(...a),
      createMany: (...a: unknown[]) => mockChartOfAccountCreateMany(...a),
    },
    financialAccount: {
      create: (...a: unknown[]) => mockFinancialAccountCreate(...a),
      findFirst: (...a: unknown[]) => mockFinancialAccountFindFirst(...a),
    },
    bankConnection: {
      findFirst: (...a: unknown[]) => mockConnectionFindFirst(...a),
      update: (...a: unknown[]) => mockConnectionUpdate(...a),
    },
    bankFeedAccount: {
      findFirst: (...a: unknown[]) => mockFeedAccountFindFirst(...a),
      update: (...a: unknown[]) => mockFeedAccountUpdate(...a),
    },
  },
}));

const mockRequireCompany = jest.fn();
const mockAuditLog = jest.fn();
jest.mock('@/lib/api-helpers', () => ({
  requireCompany: (...a: unknown[]) => mockRequireCompany(...a),
  auditLog: (...a: unknown[]) => mockAuditLog(...a),
}));

import { POST as createAccountRoute } from '@/app/api/accounts/route';
import { PATCH as mapAccountsRoute } from '@/app/api/plaid/connections/[id]/accounts/route';

function makeCreateReq(body: unknown) {
  return new NextRequest('http://localhost/api/accounts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function makeMapReq(body: unknown) {
  return new NextRequest('http://localhost/api/plaid/connections/conn-1/accounts', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/accounts — loan financial account creation & error reporting', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRequireCompany.mockResolvedValue({ companyId: 'co-test', userId: 'admin-1', error: null });
    mockCompanyFindUnique.mockResolvedValue({ businessType: 'corporation', industry: null });
    mockChartOfAccountFindMany.mockResolvedValue([
      { code: '2500', name: 'Loans Payable' },
      { code: '2510', name: 'Volume Rebates Payable' },
      { code: '2520', name: 'Tips Payable' },
    ]);
    mockChartOfAccountCreateMany.mockResolvedValue({ count: 0 });
    mockChartOfAccountFindFirst.mockResolvedValue({ code: '2500', name: 'Loans Payable', type: 'liability' });
    mockFinancialAccountCreate.mockImplementation(async ({ data }: any) => ({ id: 'fa-loan-1', ...data }));
  });

  test('creates a CAD RBC loan account and defaults GL link to 2500 Loans Payable (never 2510/2520)', async () => {
    const res = await createAccountRoute(
      makeCreateReq({ name: 'Jackson Loan 7001', kind: 'loan', currency: 'CAD', institution: 'RBC' }),
    );
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.data.kind).toBe('loan');
    expect(json.data.currency).toBe('CAD');
    expect(json.data.institution).toBe('RBC');
    expect(json.data.glAccountCode).toBe('2500');
  });

  test('creates a loan account with institution OTHER and explicit liability GL code', async () => {
    const res = await createAccountRoute(
      makeCreateReq({
        name: 'RBC Jackson Loan 7001',
        kind: 'loan',
        currency: 'CAD',
        institution: 'OTHER',
        glAccountCode: '2500',
      }),
    );
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.data.institution).toBe('OTHER');
    expect(json.data.glAccountCode).toBe('2500');
  });

  test('rejects invalid account kind with clear 400 error and code', async () => {
    const res = await createAccountRoute(
      makeCreateReq({ name: 'Bad Account', kind: 'mortgage_invalid', currency: 'CAD', institution: 'RBC' }),
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.code).toBe('INVALID_ACCOUNT_KIND');
    expect(json.error).toMatch(/invalid/i);
  });

  test('rejects invalid institution with clear 400 error and code', async () => {
    const res = await createAccountRoute(
      makeCreateReq({ name: 'Loan', kind: 'loan', currency: 'CAD', institution: 'FAKE_BANK' }),
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.code).toBe('INVALID_INSTITUTION');
  });

  test('rejects linking a loan account to an asset GL code', async () => {
    mockChartOfAccountFindFirst.mockResolvedValue({ code: '1010', name: 'Checking', type: 'asset' });
    const res = await createAccountRoute(
      makeCreateReq({ name: 'Loan', kind: 'loan', currency: 'CAD', institution: 'RBC', glAccountCode: '1010' }),
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.code).toBe('GL_ACCOUNT_TYPE_MISMATCH');
    expect(json.error).toMatch(/Liability GL account/i);
  });

  test('surfaces DB_ENUM_MISSING_LOAN when Postgres AccountKind enum lacks loan value', async () => {
    mockFinancialAccountCreate.mockRejectedValue(
      new Error('Invalid `prisma.financialAccount.create()` invocation: invalid input value for enum "AccountKind": "loan"'),
    );
    const res = await createAccountRoute(
      makeCreateReq({ name: 'Jackson Loan 7001', kind: 'loan', currency: 'CAD', institution: 'RBC' }),
    );
    expect(res.status).toBe(500);
    const json = await res.json();
    expect(json.code).toBe('DB_ENUM_MISSING_LOAN');
    expect(json.error).toMatch(/20261230180000_loan_account_kind/);
  });

  test('surfaces DB_UNIQUE_CONFLICT with safe target field names on P2002', async () => {
    mockFinancialAccountCreate.mockRejectedValue({
      code: 'P2002',
      message: 'Unique constraint failed',
      meta: { target: ['companyId', 'name'] },
    });
    const res = await createAccountRoute(
      makeCreateReq({ name: 'Dup Loan', kind: 'loan', currency: 'CAD', institution: 'RBC' }),
    );
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.code).toBe('DB_UNIQUE_CONFLICT');
    expect(json.error).toMatch(/companyId, name/);
  });
});

describe('PATCH /api/plaid/connections/[id]/accounts — loan subtype enforcement', () => {
  const baseConnection = {
    id: 'conn-1',
    companyId: 'co-test',
    transactionsCursor: null,
    accounts: [
      { providerAccountId: 'pa-9734', subtype: 'checking', currency: 'CAD', isFeeding: true, financialAccountId: 'fa-9734' },
      { providerAccountId: 'pa-4526', subtype: 'credit card', currency: 'CAD', isFeeding: true, financialAccountId: 'fa-4526' },
      { providerAccountId: 'pa-7001', subtype: 'loan', currency: 'CAD', isFeeding: false, financialAccountId: null },
    ],
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockRequireCompany.mockResolvedValue({ companyId: 'co-test', userId: 'admin-1', error: null });
    mockConnectionFindFirst.mockResolvedValue(baseConnection);
    mockFeedAccountFindFirst.mockResolvedValue(null);
    mockFeedAccountUpdate.mockResolvedValue({});
  });

  test('allows mapping Plaid loan account to a loan-kind financial account and preserves existing mappings', async () => {
    mockFinancialAccountFindFirst.mockImplementation(async ({ where }: any) => {
      if (where.id === 'fa-7001') return { id: 'fa-7001', currency: 'CAD', kind: 'loan', name: 'Jackson Loan 7001' };
      if (where.id === 'fa-9734') return { id: 'fa-9734', currency: 'CAD', kind: 'checking', name: 'Current 9734' };
      if (where.id === 'fa-4526') return { id: 'fa-4526', currency: 'CAD', kind: 'creditcard', name: 'Mastercard 4526' };
      return null;
    });

    const res = await mapAccountsRoute(
      makeMapReq({
        accounts: [
          { providerAccountId: 'pa-9734', is_feeding: true, financialAccountId: 'fa-9734' },
          { providerAccountId: 'pa-4526', is_feeding: true, financialAccountId: 'fa-4526' },
          { providerAccountId: 'pa-7001', is_feeding: true, financialAccountId: 'fa-7001' },
        ],
      }),
      { params: { id: 'conn-1' } },
    );

    expect(res.status).toBe(200);
    expect(mockFeedAccountUpdate).toHaveBeenCalledTimes(3);
  });

  test('rejects mapping Plaid loan account to cash, checking, or creditcard financial account', async () => {
    for (const badKind of ['cash', 'checking', 'creditcard']) {
      mockFinancialAccountFindFirst.mockResolvedValue({ id: 'fa-bad', currency: 'CAD', kind: badKind, name: 'Bad' });
      const res = await mapAccountsRoute(
        makeMapReq({
          accounts: [{ providerAccountId: 'pa-7001', is_feeding: true, financialAccountId: 'fa-bad' }],
        }),
        { params: { id: 'conn-1' } },
      );
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.fields['pa-7001']).toMatch(/Loan liability account/i);
    }
  });

  test('rejects mapping normal bank (checking) account to a loan-kind financial account', async () => {
    mockFinancialAccountFindFirst.mockResolvedValue({ id: 'fa-7001', currency: 'CAD', kind: 'loan', name: 'Loan' });
    const res = await mapAccountsRoute(
      makeMapReq({
        accounts: [{ providerAccountId: 'pa-9734', is_feeding: true, financialAccountId: 'fa-7001' }],
      }),
      { params: { id: 'conn-1' } },
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.fields['pa-9734']).toMatch(/asset account, not a loan/i);
  });

  test('adds previously unlinked Plaid loan account on an already-synced connection and resets cursor for safe dedupe replay', async () => {
    mockConnectionFindFirst.mockResolvedValue({
      id: 'conn-1',
      companyId: 'co-test',
      transactionsCursor: 'cursor-dec-28',
      accounts: [
        { providerAccountId: 'pa-9734', subtype: 'checking', currency: 'CAD', isFeeding: true, financialAccountId: 'fa-9734' },
        { providerAccountId: 'pa-1243', subtype: 'checking', currency: 'CAD', isFeeding: true, financialAccountId: 'fa-1243' },
        { providerAccountId: 'pa-4526', subtype: 'credit card', currency: 'CAD', isFeeding: true, financialAccountId: 'fa-4526' },
        { providerAccountId: 'pa-7001', subtype: 'loan', currency: 'CAD', isFeeding: false, financialAccountId: null },
      ],
    });
    mockFinancialAccountFindFirst.mockImplementation(async ({ where }: any) => {
      if (where.id === 'fa-9734') return { id: 'fa-9734', currency: 'CAD', kind: 'checking', name: 'Current 9734' };
      if (where.id === 'fa-1243') return { id: 'fa-1243', currency: 'CAD', kind: 'checking', name: 'Current 1243' };
      if (where.id === 'fa-4526') return { id: 'fa-4526', currency: 'CAD', kind: 'creditcard', name: 'Mastercard 4526' };
      if (where.id === 'fa-7001') return { id: 'fa-7001', currency: 'CAD', kind: 'loan', name: 'Jackson Loan 7001' };
      return null;
    });
    mockConnectionUpdate.mockResolvedValue({});

    const res = await mapAccountsRoute(
      makeMapReq({
        accounts: [
          { providerAccountId: 'pa-9734', is_feeding: true, financialAccountId: 'fa-9734' },
          { providerAccountId: 'pa-1243', is_feeding: true, financialAccountId: 'fa-1243' },
          { providerAccountId: 'pa-4526', is_feeding: true, financialAccountId: 'fa-4526' },
          { providerAccountId: 'pa-7001', is_feeding: true, financialAccountId: 'fa-7001' },
        ],
      }),
      { params: { id: 'conn-1' } },
    );

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data).toEqual({ mapped: 4, cursorReset: true, addedAccounts: 1 });
    expect(mockFeedAccountUpdate).toHaveBeenCalledTimes(4);
    expect(mockConnectionUpdate).toHaveBeenCalledWith({
      where: { id: 'conn-1' },
      data: { transactionsCursor: null },
    });
  });

  test('does not reset cursor when saving unchanged existing mappings on a synced connection', async () => {
    mockConnectionFindFirst.mockResolvedValue({
      id: 'conn-1',
      companyId: 'co-test',
      transactionsCursor: 'cursor-dec-28',
      accounts: [
        { providerAccountId: 'pa-9734', subtype: 'checking', currency: 'CAD', isFeeding: true, financialAccountId: 'fa-9734' },
        { providerAccountId: 'pa-7001', subtype: 'loan', currency: 'CAD', isFeeding: false, financialAccountId: null },
      ],
    });
    mockFinancialAccountFindFirst.mockResolvedValue({ id: 'fa-9734', currency: 'CAD', kind: 'checking', name: 'Current 9734' });

    const res = await mapAccountsRoute(
      makeMapReq({
        accounts: [
          { providerAccountId: 'pa-9734', is_feeding: true, financialAccountId: 'fa-9734' },
          { providerAccountId: 'pa-7001', is_feeding: false, financialAccountId: null },
        ],
      }),
      { params: { id: 'conn-1' } },
    );

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.cursorReset).toBe(false);
    expect(json.data.addedAccounts).toBe(0);
    expect(mockConnectionUpdate).not.toHaveBeenCalled();
  });

  test('still blocks repointing an already-feeding account on a synced connection without resetting cursor', async () => {
    mockConnectionFindFirst.mockResolvedValue({
      id: 'conn-1',
      companyId: 'co-test',
      transactionsCursor: 'cursor-dec-28',
      accounts: [
        { providerAccountId: 'pa-9734', subtype: 'checking', currency: 'CAD', isFeeding: true, financialAccountId: 'fa-9734' },
      ],
    });

    const res = await mapAccountsRoute(
      makeMapReq({
        accounts: [{ providerAccountId: 'pa-9734', is_feeding: true, financialAccountId: 'fa-other' }],
      }),
      { params: { id: 'conn-1' } },
    );

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.fields['pa-9734']).toMatch(/already feeding a different ledger account/i);
    expect(mockConnectionUpdate).not.toHaveBeenCalled();
  });
});
