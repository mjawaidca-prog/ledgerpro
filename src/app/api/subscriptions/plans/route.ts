import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requirePlatformAdmin } from '@/lib/platform/auth';
import { isHiddenPlan } from '@/lib/plans';
export const dynamic = 'force-dynamic';

// GET /api/subscriptions/plans — list all available subscription plans
// Public endpoint (no auth required — needed for signup page).
// The internal Owner plan is platform-only and the Combo plan is sold
// only through Nexvar Pay: both are filtered out for everyone except
// platform admins, so public/ordinary callers never see them as
// standalone purchase options. (A combo subscriber's current plan
// still renders via GET /api/subscriptions.)
export async function GET(_req: NextRequest) {
  try {
    const allPlans = await db.plan.findMany({
      orderBy: { monthlyPrice: 'asc' },
      select: {
        id: true,
        name: true,
        monthlyPrice: true,
        annualPrice: true,
        maxUsers: true,
        maxCompanies: true,
        maxTransactions: true,
        maxBankAccounts: true,
        csvExport: true,
        pdfReports: true,
        bankFeeds: true,
        customReports: true,
        prioritySupport: true,
        whiteLabel: true,
      },
    });

    // Optional admin check: never errors the public path — non-admins and
    // anonymous callers simply get the public catalogue.
    const { ctx: admin } = await requirePlatformAdmin();
    const plans = admin ? allPlans : allPlans.filter((p) => !isHiddenPlan(p));

    return NextResponse.json({ data: plans });
  } catch (error) {
    console.error('GET /api/subscriptions/plans error:', error);
    return NextResponse.json({ error: 'Failed to fetch plans' }, { status: 500 });
  }
}
