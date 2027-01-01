import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireCompany } from '@/lib/api-helpers';
export const dynamic = 'force-dynamic';

// GET /api/plaid/connections — this company's feed connections and their
// provider accounts. Access tokens are never selected or returned.
export async function GET(req: NextRequest) {
  try {
    const session = await requireCompany(req);
    if (session.error) return session.error;

    const connections = await db.bankConnection.findMany({
      where: { companyId: session.companyId! },
      include: {
        accounts: { orderBy: { createdAt: 'asc' } },
        syncRuns: { orderBy: { startedAt: 'desc' }, take: 3 },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Compute true DB review & unreconciled counts across linked financial accounts
    // so Bank Feeds matches Banking & Dashboard instead of showing last-sync addedCount.
    const linkedIds = Array.from(
      new Set(
        connections.flatMap((c) =>
          c.accounts.map((a) => a.financialAccountId).filter((id): id is string => Boolean(id)),
        ),
      ),
    );
    const reviewByAccount = new Map<string, number>();
    const unreconciledByAccount = new Map<string, number>();
    if (linkedIds.length > 0) {
      const [reviewGroups, unreconciledGroups] = await Promise.all([
        db.transaction.groupBy({
          by: ['financialAccountId'],
          where: {
            companyId: session.companyId!,
            financialAccountId: { in: linkedIds },
            status: 'toreview',
          },
          _count: { _all: true },
        }),
        db.transaction.groupBy({
          by: ['financialAccountId'],
          where: {
            companyId: session.companyId!,
            financialAccountId: { in: linkedIds },
            reconciledAt: null,
            status: { not: 'excluded' },
          },
          _count: { _all: true },
        }),
      ]);
      for (const g of reviewGroups) reviewByAccount.set(g.financialAccountId, g._count._all);
      for (const g of unreconciledGroups) unreconciledByAccount.set(g.financialAccountId, g._count._all);
    }

    return NextResponse.json({
      data: connections.map((c) => {
        const acctIds = Array.from(
          new Set(c.accounts.map((a) => a.financialAccountId).filter((id): id is string => Boolean(id))),
        );
        const toReviewCount = acctIds.reduce((s, id) => s + (reviewByAccount.get(id) ?? 0), 0);
        const unreconciledCount = acctIds.reduce((s, id) => s + (unreconciledByAccount.get(id) ?? 0), 0);
        return {
          id: c.id,
          institutionId: c.institutionId,
          institutionName: c.institutionName,
          status: c.status,
          consentExpiresAt: c.consentExpiresAt,
          lastSyncAt: c.lastSyncAt,
          cadence: c.cadence,
          autoCategorize: c.autoCategorize,
          notifyOnFailure: c.notifyOnFailure,
          createdAt: c.createdAt,
          toReviewCount,
          unreconciledCount,
          accounts: c.accounts.map((a) => ({
            providerAccountId: a.providerAccountId,
            name: a.name,
            mask: a.mask,
            subtype: a.subtype,
            currency: a.currency,
            currentBalance: a.currentBalance,
            availableBalance: a.availableBalance,
            financialAccountId: a.financialAccountId,
            isFeeding: a.isFeeding,
          })),
          recentSyncs: c.syncRuns.map((r) => ({
            id: r.id,
            trigger: r.trigger,
            status: r.status,
            addedCount: r.addedCount,
            dedupedCount: r.dedupedCount,
            error: r.error,
            startedAt: r.startedAt,
            finishedAt: r.finishedAt,
          })),
        };
      }),
    });
  } catch (error) {
    console.error('GET /api/plaid/connections error:', error);
    return NextResponse.json({ error: 'Failed to load bank connections' }, { status: 500 });
  }
}
