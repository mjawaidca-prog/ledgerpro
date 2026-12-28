/**
 * Security/reliability audit fixes (Dec 28, 2026): cron/combo middleware
 * exemptions, header-spoof trust boundary, viewer RBAC denial, cron secret
 * timing-safe check, GL aggregation in Postgres.
 */
import { NextRequest } from 'next/server';
import * as fs from 'node:fs';
import * as path from 'node:path';

jest.mock('@/lib/db', () => ({
  db: {
    membership: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
    company: { findUnique: jest.fn() },
    journalLine: { groupBy: jest.fn() },
  },
}));
jest.mock('@/lib/auth', () => ({ getServerSession: jest.fn() }));

import { db } from '@/lib/db';
import { getServerSession } from '@/lib/auth';
import { requireCompany, verifyCronSecret } from '@/lib/api-helpers';
import { isPublicPath } from '@/middleware';
import { getGLActivity } from '@/lib/reporting';

const mockDb = db as any;
const mockSession = getServerSession as jest.Mock;

describe('middleware exemptions', () => {
  test('cron + combo paths are public (own secret auth)', () => {
    for (const p of ['/api/fx/sync-cron', '/api/import-reminders/check', '/api/plaid/sync-cron', '/api/webhooks/deliver-cron', '/api/combo/provision']) {
      expect(isPublicPath(p)).toBe(true);
    }
    expect(isPublicPath('/api/journal')).toBe(false);
  });
  test('vercel.json crons all match exempt paths', () => {
    const v = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'vercel.json'), 'utf8'));
    for (const c of v.crons) expect(isPublicPath(c.path)).toBe(true);
    expect(v.functions['src/app/api/plaid/sync-cron/route.ts'].maxDuration).toBe(60);
    expect(v.functions['src/app/api/webhooks/deliver-cron/route.ts'].maxDuration).toBe(60);
  });
});

describe('verifyCronSecret', () => {
  const OLD = process.env.CRON_SECRET;
  afterAll(() => { process.env.CRON_SECRET = OLD; });
  test('accepts exact bearer, rejects wrong/missing/unset', () => {
    process.env.CRON_SECRET = 's3cret-value';
    const ok = new NextRequest('http://x/api/fx/sync-cron', { headers: { authorization: 'Bearer s3cret-value' } });
    const bad = new NextRequest('http://x/api/fx/sync-cron', { headers: { authorization: 'Bearer s3cret-valuf' } });
    const none = new NextRequest('http://x/api/fx/sync-cron');
    expect(verifyCronSecret(ok)).toBe(true);
    expect(verifyCronSecret(bad)).toBe(false);
    expect(verifyCronSecret(none)).toBe(false);
    delete process.env.CRON_SECRET;
    expect(verifyCronSecret(ok)).toBe(false);
  });
});

describe('session trust boundary + RBAC', () => {
  beforeEach(() => jest.clearAllMocks());
  test('x-user-id spoof is ignored — session user wins', async () => {
    mockSession.mockResolvedValue({ user: { id: 'real-user', activeCompanyId: 'co1' } });
    mockDb.membership.findUnique.mockResolvedValue({ userId: 'real-user', companyId: 'co1', role: 'owner' });
    const req = new NextRequest('http://x/api/journal', { headers: { 'x-user-id': 'victim-user', 'x-company-id': 'co1' } });
    const r = await requireCompany(req);
    expect(r.error).toBeNull();
    expect(r.userId).toBe('real-user');
    expect(mockDb.membership.findUnique).toHaveBeenCalledWith({ where: { userId_companyId: { userId: 'real-user', companyId: 'co1' } } });
  });
  test('viewer denied on mutating roles', async () => {
    mockSession.mockResolvedValue({ user: { id: 'viewer1', activeCompanyId: 'co1' } });
    mockDb.membership.findUnique.mockResolvedValue({ userId: 'viewer1', companyId: 'co1', role: 'viewer' });
    const req = new NextRequest('http://x/api/journal', { method: 'POST' });
    const r = await requireCompany(req, { roles: ['owner', 'admin', 'bookkeeper'] });
    expect(r.error?.status).toBe(403);
  });
  test('no session = 401 even with spoofed headers', async () => {
    mockSession.mockResolvedValue(null);
    const req = new NextRequest('http://x/api/journal', { headers: { 'x-user-id': 'victim', 'x-company-id': 'co1' } });
    const r = await requireCompany(req);
    expect(r.error?.status).toBe(401);
  });
});

describe('getGLActivity aggregates in Postgres', () => {
  test('uses groupBy', async () => {
    mockDb.journalLine.groupBy.mockResolvedValue([
      { glAccountCode: '1010', _sum: { debit: '100.50', credit: '40.25' } },
    ]);
    const a = await getGLActivity('co1', { to: new Date('2026-12-31') });
    expect(mockDb.journalLine.groupBy).toHaveBeenCalledWith(expect.objectContaining({ by: ['glAccountCode'] }));
    expect(a['1010']).toEqual({ debits: 100.5, credits: 40.25 });
  });
});
