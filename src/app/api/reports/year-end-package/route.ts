import { NextRequest, NextResponse } from 'next/server';
import { requireCompany } from '@/lib/api-helpers';
import { assembleYearEndPackage } from '@/lib/year-end/server';
import { assembleBooksHealth } from '@/lib/health/server';
import { composeCraAuditBinder, formatCraBinderMarkdown } from '@/lib/year-end/audit-binder';

export const dynamic = 'force-dynamic';

/**
 * GET /api/reports/year-end-package?asOf=YYYY-MM-DD
 *
 * Runs the year-end pre-flight for the fiscal year containing `asOf`
 * (default: today) and returns the cover sheet as JSON for the
 * Year-End Package page.
 *
 * Supported download formats:
 *  - `format=package`: downloads `year-end-package/1` JSON bundle
 *  - `format=cra-binder`: downloads SHA-256 sealed `cra-audit-binder/1`
 *    JSON combining `year-end-package/1` + 11-check Books Health & CRA
 *    Tax Compliance Radar + reviewer dismissal audit trail
 *  - `format=cra-memo`: downloads printable Markdown CRA Audit Cover Memo
 */
export async function GET(req: NextRequest) {
  try {
    const { companyId, error } = await requireCompany(req);
    if (error) return error;

    const { searchParams } = new URL(req.url);
    const asOf = searchParams.get('asOf') ?? new Date().toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
      return NextResponse.json({ error: 'asOf must be a YYYY-MM-DD date' }, { status: 400 });
    }

    let assembled;
    try {
      assembled = await assembleYearEndPackage(companyId, asOf);
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to assemble year-end package';
      if (/business number|fiscal year start/i.test(message)) {
        return NextResponse.json({ error: message }, { status: 422 });
      }
      throw e;
    }

    const { fiscalYear, companyName, coverSheet, result } = assembled;
    const format = searchParams.get('format');

    if (format === 'package') {
      return NextResponse.json(result.payload, {
        headers: {
          'Content-Disposition': `attachment; filename="year-end-package-${fiscalYear.end}.json"`,
          'X-Year-End-Blocks': String(coverSheet.summary.block),
          'X-Year-End-Warnings': String(coverSheet.summary.warn),
        },
      });
    }

    if (format === 'cra-binder' || format === 'cra-memo') {
      const health = await assembleBooksHealth(companyId, fiscalYear.end);
      const binder = composeCraAuditBinder(assembled, health);
      if (format === 'cra-memo') {
        const md = formatCraBinderMarkdown(binder);
        return new NextResponse(md, {
          status: 200,
          headers: {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Disposition': `attachment; filename="cra-audit-memo-${fiscalYear.end}.md"`,
            'X-Binder-Seal': binder.binderSealSha256,
          },
        });
      }
      return NextResponse.json(binder, {
        headers: {
          'Content-Disposition': `attachment; filename="cra-audit-binder-${fiscalYear.end}.json"`,
          'X-Binder-Seal': binder.binderSealSha256,
          'X-Year-End-Blocks': String(coverSheet.summary.block),
          'X-Year-End-Warnings': String(coverSheet.summary.warn),
        },
      });
    }

    return NextResponse.json({
      data: {
        companyName,
        fiscalYear: { start: fiscalYear.start, end: fiscalYear.end, label: fiscalYear.label },
        coverSheet,
        packageHash: result.payload.hash,
      },
    });
  } catch (error) {
    console.error('GET /api/reports/year-end-package error:', error);
    return NextResponse.json({ error: 'Failed to generate year-end package' }, { status: 500 });
  }
}
