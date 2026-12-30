import { NextRequest, NextResponse } from 'next/server';
import { requireCompany } from '@/lib/api-helpers';
import { assembleCashflowOutlook } from '@/lib/cashflow/server';
import {
  runCashflowStressMatrix,
  simulateCashflowScenario,
} from '@/lib/cashflow/scenarios';

export const dynamic = 'force-dynamic';

/**
 * GET /api/reports/cash-flow-outlook
 *
 * The 13-week cash-flow lookahead for the active company
 * (src/lib/cashflow/) plus a deterministic 3-tier CRA Remittance &
 * Liquidity Stress Matrix (Base, Conservative, Severe) and optional
 * custom what-if scenario parameters (`arSlipDays`, `arCollectionPct`,
 * `apDeferDays`, `safetyFloorCents`, `extraOutflowCents`, `extraOutflowDate`).
 */
export async function GET(req: NextRequest) {
  try {
    const { companyId, error } = await requireCompany(req);
    if (error) return error;

    const { searchParams } = new URL(req.url);
    const asOf = searchParams.get('asOf') ?? undefined;
    if (asOf !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
      return NextResponse.json({ error: 'asOf must be YYYY-MM-DD' }, { status: 400 });
    }

    const safetyFloorParam = searchParams.get('safetyFloorCents');
    const safetyFloorCents =
      safetyFloorParam !== null && Number.isFinite(Number(safetyFloorParam))
        ? Math.max(0, Math.round(Number(safetyFloorParam)))
        : 500_000;

    const { companyName, outlook } = await assembleCashflowOutlook(companyId, asOf);
    const stressMatrix = runCashflowStressMatrix(outlook, safetyFloorCents);

    const hasCustom =
      searchParams.has('arSlipDays') ||
      searchParams.has('arCollectionPct') ||
      searchParams.has('apDeferDays') ||
      searchParams.has('extraOutflowCents');

    const customScenario = hasCustom
      ? simulateCashflowScenario(outlook, {
          name: 'Custom Scenario',
          arSlipDays: Number(searchParams.get('arSlipDays') ?? 0),
          arCollectionPct: Number(searchParams.get('arCollectionPct') ?? 100),
          apDeferDays: Number(searchParams.get('apDeferDays') ?? 0),
          safetyFloorCents,
          extraOutflowCents: Number(searchParams.get('extraOutflowCents') ?? 0),
          extraOutflowDate: searchParams.get('extraOutflowDate'),
          extraOutflowLabel: searchParams.get('extraOutflowLabel'),
        })
      : null;

    return NextResponse.json({
      data: {
        companyName,
        ...outlook,
        stressMatrix,
        ...(customScenario ? { customScenario } : {}),
      },
    });
  } catch (error) {
    console.error('GET /api/reports/cash-flow-outlook error:', error);
    return NextResponse.json({ error: 'Failed to build the cash-flow outlook' }, { status: 500 });
  }
}
