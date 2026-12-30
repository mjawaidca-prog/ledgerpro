import { NextRequest, NextResponse } from 'next/server';
import { authenticateApiRequest } from '@/lib/api/auth';
import { assembleBooksHealth } from '@/lib/health/server';
import { parseLocalDate } from '@/lib/reporting';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/reports/books-health?asOf=YYYY-MM-DD — deterministic 11-check
 * Books Health & Canadian CRA Tax Compliance Radar report.
 */
export async function GET(req: NextRequest) {
  const { context, error } = await authenticateApiRequest(req, {
    permission: 'read',
    rateScope: 'report',
  });
  if (error) return error;

  const { searchParams } = new URL(req.url);
  const asOfRaw = searchParams.get('asOf');
  if (asOfRaw) {
    const parsed = parseLocalDate(asOfRaw);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOfRaw) || Number.isNaN(parsed.getTime())) {
      return NextResponse.json(
        { error: { code: 'invalid_parameter', message: 'asOf must be a valid date (YYYY-MM-DD).' } },
        { status: 400 },
      );
    }
  }

  const health = await assembleBooksHealth(context!.companyId, asOfRaw ?? undefined);
  return NextResponse.json({
    data: {
      companyName: health.companyName,
      report: health.report,
      dismissedCount: health.dismissed.length,
      meta: {
        asOf: asOfRaw ?? new Date().toISOString().slice(0, 10),
        tenantScoped: true,
        readOnly: true,
      },
    },
  });
}
