import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { db } from '@/lib/db';
import { assembleBooksHealth } from '@/lib/health/server';
import {
  rankClientPortfolio,
  type ClientPortfolioInput,
  type GstFilingFrequency,
} from '@/lib/accountant/practice-control';

export const dynamic = 'force-dynamic';

/**
 * GET /api/accountant/portfolio — firm-wide multi-client CPA Control Center.
 *
 * Loads every company the signed-in user belongs to, gathers live per-company
 * Books Health & CRA Tax Compliance scores, upcoming CRA GST/HST & T2 filing
 * deadlines, unreconciled bank counts, and overdue invoices, and returns them
 * deterministically ranked by urgency.
 */
export async function GET(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const asOf = searchParams.get('asOf') ?? new Date().toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
      return NextResponse.json({ error: 'asOf must be a YYYY-MM-DD date' }, { status: 400 });
    }

    const memberships = await db.membership.findMany({
      where: { userId: session.user.id },
      include: {
        company: {
          include: {
            subscriptions: {
              orderBy: { createdAt: 'desc' },
              take: 1,
              include: { plan: { select: { name: true } } },
            },
            _count: { select: { memberships: true } },
          },
        },
      },
      take: 40,
    });

    if (memberships.length === 0) {
      return NextResponse.json({ data: rankClientPortfolio([], asOf) });
    }

    const companyIds = memberships.map((m) => m.companyId);

    const [overdueGroups, unreconciledGroups, gstRegs, filedWorkpapers] = await Promise.all([
      db.invoice.groupBy({
        by: ['companyId'],
        where: { companyId: { in: companyIds }, status: 'overdue' },
        _count: { _all: true },
      }),
      db.transaction.groupBy({
        by: ['companyId'],
        where: { companyId: { in: companyIds }, status: { in: ['toreview', 'categorized'] } },
        _count: { _all: true },
      }),
      db.companyTaxRegistration.findMany({
        where: { companyId: { in: companyIds }, active: true, regime: 'gst_hst' },
        orderBy: { validFrom: 'desc' },
        select: { companyId: true, filingFrequency: true },
      }),
      db.taxReturnWorkpaper.findMany({
        where: { companyId: { in: companyIds }, regime: 'gst_hst', status: 'filed_recorded' },
        orderBy: { periodEnd: 'desc' },
        select: { companyId: true, periodEnd: true },
      }),
    ]);

    const overdueByCo = new Map(overdueGroups.map((g) => [g.companyId, g._count._all]));
    const unrecByCo = new Map(unreconciledGroups.map((g) => [g.companyId, g._count._all]));
    const gstFreqByCo = new Map<string, GstFilingFrequency>();
    for (const reg of gstRegs) {
      if (!gstFreqByCo.has(reg.companyId)) {
        const f = String(reg.filingFrequency).toLowerCase();
        if (f === 'monthly' || f === 'quarterly' || f === 'annual') {
          gstFreqByCo.set(reg.companyId, f);
        }
      }
    }
    const lastFiledByCo = new Map<string, string>();
    for (const wp of filedWorkpapers) {
      if (!lastFiledByCo.has(wp.companyId)) {
        lastFiledByCo.set(wp.companyId, wp.periodEnd.toISOString().slice(0, 10));
      }
    }

    // Run Books Health per company (bounded concurrency in chunks of 4 for PgBouncer safety)
    const inputs: ClientPortfolioInput[] = [];
    for (let i = 0; i < memberships.length; i += 4) {
      const slice = memberships.slice(i, i + 4);
      const chunkResults = await Promise.all(
        slice.map(async (m) => {
          const co = m.company;
          let attention = 0;
          let look = 0;
          let healthyChecks = 0;
          let craTaxFlags = 0;
          try {
            const health = await assembleBooksHealth(co.id, asOf);
            attention = health.report.summary.attention;
            look = health.report.summary.look;
            healthyChecks = health.report.summary.healthyChecks;
            const taxCheck = health.report.checks.find((c) => c.id === 'canadian_tax_compliance');
            craTaxFlags = taxCheck ? taxCheck.flags.length : 0;
          } catch {
            // Keep resilient if one client company has incomplete setup
          }

          const sub = co.subscriptions[0];
          const fyEnd = co.fiscalYearEnd ? co.fiscalYearEnd.toISOString().slice(0, 10) : null;

          return {
            companyId: co.id,
            companyName: co.name,
            province: co.province ?? null,
            role: m.role,
            planName: sub?.plan?.name ?? 'Free Trial',
            subscriptionStatus: sub?.status ?? 'trialing',
            memberCount: co._count.memberships,
            lastActivity: co.updatedAt ? co.updatedAt.toISOString() : null,
            fiscalYearEnd: fyEnd,
            gstFilingFrequency: gstFreqByCo.get(co.id) ?? null,
            lastFiledGstPeriodEnd: lastFiledByCo.get(co.id) ?? null,
            booksHealthNeedsAttention: attention,
            booksHealthWorthALook: look,
            booksHealthHealthy: healthyChecks,
            craTaxComplianceFlags: craTaxFlags,
            unreconciledCount: unrecByCo.get(co.id) ?? 0,
            overdueInvoices: overdueByCo.get(co.id) ?? 0,
          } satisfies ClientPortfolioInput;
        }),
      );
      inputs.push(...chunkResults);
    }

    return NextResponse.json({ data: rankClientPortfolio(inputs, asOf) });
  } catch (err) {
    console.error('GET /api/accountant/portfolio error:', err);
    return NextResponse.json({ error: 'Failed to load accountant portfolio' }, { status: 500 });
  }
}
