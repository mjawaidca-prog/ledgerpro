import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { authenticateApiRequest } from '@/lib/api/auth';
import { buildGifiSummary } from '@/lib/api/gifi-summary';
import { parseLocalDate, formatReportPeriod } from '@/lib/reporting';
import { reportMeta } from '@/lib/api/serialize';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/reports/gifi-summary?asOf=YYYY-MM-DD — CRA T2 GIFI-grouped
 * trial balance rollup for Nexvar Tax and Canadian corporate tax software.
 */
export async function GET(req: NextRequest) {
  const { context, error } = await authenticateApiRequest(req, {
    permission: 'read',
    rateScope: 'report',
  });
  if (error) return error;

  const { searchParams } = new URL(req.url);
  const asOfRaw = searchParams.get('asOf') ?? new Date().toISOString().slice(0, 10);
  const asOf = parseLocalDate(asOfRaw);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOfRaw) || Number.isNaN(asOf.getTime())) {
    return NextResponse.json(
      { error: { code: 'invalid_parameter', message: 'asOf must be a valid date (YYYY-MM-DD).' } },
      { status: 400 },
    );
  }

  const [company, report] = await Promise.all([
    db.company.findUniqueOrThrow({ where: { id: context!.companyId }, select: { currency: true } }),
    buildGifiSummary(context!.companyId, asOf),
  ]);

  return NextResponse.json({
    data: {
      ...report,
      meta: reportMeta({
        periodLabel: formatReportPeriod('point-in-time', asOf),
        to: asOf,
        currency: company.currency,
      }),
    },
  });
}
