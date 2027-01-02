import { NextRequest, NextResponse } from 'next/server';
import { requireCompany, auditLog } from '@/lib/api-helpers';
import { db } from '@/lib/db';
import { getBankingTaxPreset } from '@/lib/banking/tax-presets';
import { recordTaxSnapshots } from '@/lib/tax/universal-snapshot';
import { safeErrorResponse } from '@/lib/api/safe-error';

export const dynamic = 'force-dynamic';

/**
 * POST /api/reports/gst-hst-return/annotate
 *
 * Audit-only historical GL-only tax line annotation tool.
 * Records a verified `tax.snapshot` AuditLog entry linked to an existing posted
 * JournalEntry (storing taxCode, taxableBase, and accountant review reason)
 * WITHOUT modifying or rewriting the historical posted JournalEntry/JournalLine.
 */
export async function POST(req: NextRequest) {
  try {
    const { companyId, userId, error } = await requireCompany(req, {
      roles: ['owner', 'admin', 'bookkeeper'],
    });
    if (error) return error;

    const body = await req.json().catch(() => ({}));
    const entryId = typeof body.entryId === 'string' ? body.entryId.trim() : '';
    const taxCode = typeof body.taxCode === 'string' ? body.taxCode.trim() : '';
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    const direction = body.direction === 'purchase' ? 'purchase' : 'sale';
    const taxableBase = Number(body.taxableBase);
    const taxAmount = Number(body.taxAmount);

    if (!entryId) {
      return NextResponse.json({ error: 'Journal entry ID is required.' }, { status: 400 });
    }
    if (!taxCode) {
      return NextResponse.json({ error: 'Tax Code is required.' }, { status: 400 });
    }
    if (!Number.isFinite(taxableBase) || taxableBase < 0) {
      return NextResponse.json({ error: 'Taxable Base must be a non-negative number.' }, { status: 400 });
    }
    if (!Number.isFinite(taxAmount)) {
      return NextResponse.json({ error: 'Tax amount is invalid.' }, { status: 400 });
    }
    if (reason.length < 3) {
      return NextResponse.json(
        { error: 'Please provide a brief review reason (at least 3 characters) explaining the taxable base.' },
        { status: 400 },
      );
    }

    const entry = await db.journalEntry.findFirst({
      where: { id: entryId, companyId },
      select: { id: true, entryDate: true, description: true },
    });
    if (!entry) {
      return NextResponse.json({ error: 'Journal entry not found in this company.' }, { status: 404 });
    }

    const preset = getBankingTaxPreset(taxCode);
    const rate = preset?.ratePct ?? 0;
    const treatment =
      taxCode === 'ZERO_RATED'
        ? 'zero_rated'
        : taxCode === 'EXEMPT'
          ? 'exempt'
          : taxCode === 'OUT_OF_SCOPE' || taxCode === 'NO_TAX'
            ? 'out_of_scope'
            : 'taxable';

    const absTax = Math.abs(taxAmount);
    const recoverableTax = direction === 'purchase' && treatment === 'taxable' ? absTax : 0;

    await recordTaxSnapshots({
      companyId,
      userId,
      snapshots: [
        {
          version: 1,
          sourceKind: 'manual_journal',
          sourceId: entry.id,
          entryId: entry.id,
          date: entry.entryDate.toISOString().slice(0, 10),
          direction,
          description: entry.description || `Historical JE ${entry.id.slice(-6)}`,
          taxCode,
          treatment,
          priceMode: 'exclusive',
          province: preset?.province ?? null,
          taxableBase: Math.round(taxableBase * 100) / 100,
          rate,
          taxAmount: Math.round(absTax * 100) / 100,
          recoverableTax: Math.round(recoverableTax * 100) / 100,
          nonrecoverableTax: 0,
          recoveryPercent: direction === 'purchase' && treatment === 'taxable' ? 100 : 0,
          overrideReason: reason,
          reviewed: true,
        },
      ],
    });

    await auditLog(companyId, userId, 'tax.gl_only_annotated', 'JournalEntry', entry.id, {
      taxCode,
      taxableBase,
      taxAmount,
      direction,
      reason,
      historicalJeUntouched: true,
    } as any);

    return NextResponse.json({ data: { annotated: true, entryId: entry.id } }, { status: 201 });
  } catch (err) {
    return safeErrorResponse(err, 'Failed to annotate historical tax line');
  }
}
