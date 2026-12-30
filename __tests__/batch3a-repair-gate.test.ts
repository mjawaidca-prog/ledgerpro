import { NextRequest, NextResponse } from 'next/server';

const mockRequireCompany = jest.fn();
jest.mock('@/lib/api-helpers', () => ({
  requireCompany: (...a: unknown[]) => mockRequireCompany(...a),
  closedPeriodGuard: jest.fn().mockResolvedValue(null),
  auditLog: jest.fn().mockResolvedValue(undefined),
}));

const mockCcFindMany = jest.fn();
jest.mock('@/lib/db', () => ({
  db: { financialAccount: { findMany: (...a: unknown[]) => mockCcFindMany(...a) } },
}));

import { GET, POST } from '@/app/api/repair/fix-credit-card-signs/route';

const getReq = () => new NextRequest('http://localhost/api/repair/fix-credit-card-signs');
const postReq = () =>
  new NextRequest('http://localhost/api/repair/fix-credit-card-signs', {
    method: 'POST',
    body: JSON.stringify({ confirm: true }),
    headers: { 'content-type': 'application/json' },
  });

describe('Batch 3A legacy repair route gate', () => {
  const original = process.env.ENABLE_LEGACY_REPAIR_ROUTES;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.ENABLE_LEGACY_REPAIR_ROUTES;
  });

  afterAll(() => {
    if (original === undefined) delete process.env.ENABLE_LEGACY_REPAIR_ROUTES;
    else process.env.ENABLE_LEGACY_REPAIR_ROUTES = original;
  });

  test('GET and POST return 410 Gone when the flag is unset', async () => {
    const getRes = await GET(getReq());
    expect(getRes.status).toBe(410);
    expect((await getRes.json()).error).toMatch(/legacy repair route is disabled/i);

    const postRes = await POST(postReq());
    expect(postRes.status).toBe(410);
    expect((await postRes.json()).error).toMatch(/ENABLE_LEGACY_REPAIR_ROUTES=1/);

    // Gate runs before auth/DB work.
    expect(mockRequireCompany).not.toHaveBeenCalled();
    expect(mockCcFindMany).not.toHaveBeenCalled();
  });

  test('any value other than "1" keeps the route disabled', async () => {
    process.env.ENABLE_LEGACY_REPAIR_ROUTES = 'true';
    expect((await GET(getReq())).status).toBe(410);
    expect((await POST(postReq())).status).toBe(410);
  });

  test('when enabled, existing owner/admin auth still applies', async () => {
    process.env.ENABLE_LEGACY_REPAIR_ROUTES = '1';
    const authError = NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    mockRequireCompany.mockResolvedValue({ companyId: null, userId: null, error: authError });

    expect((await GET(getReq())).status).toBe(403);
    expect((await POST(postReq())).status).toBe(403);
    expect(mockRequireCompany).toHaveBeenCalledWith(expect.anything(), { roles: ['owner', 'admin'] });
  });

  test('when enabled and authorized, GET runs as before', async () => {
    process.env.ENABLE_LEGACY_REPAIR_ROUTES = '1';
    mockRequireCompany.mockResolvedValue({ companyId: 'co-1', userId: 'user-1', error: null });
    mockCcFindMany.mockResolvedValue([]);

    const res = await GET(getReq());
    expect(res.status).toBe(200);
    expect((await res.json()).data.affectedCount).toBe(0);
  });
});
