/**
 * Universal Tax-Engine Snapshot & Manual-Journal Control-Account Gate.
 *
 * Every tax-affecting posting — bank row, bulk categorize, bank rule,
 * statement import, and manual journal — records an immutable structured
 * `tax.snapshot` audit record linked to its JournalEntry, storing:
 *   - sourceKind, sourceId, entryId, date
 *   - taxCode, treatment, priceMode (inclusive / exclusive), province
 *   - taxableBase, rate, taxAmount, recoverableTax, nonrecoverableTax, recoveryPercent
 *   - vendorTaxNumber, hasAttachment, overrideReason, reviewed
 *
 * `gst-return-service.ts` merges these snapshots with `DocumentLineTaxSnapshot`
 * (invoices/bills) so GST/HST Return Lines 103 & 106 always have full
 * document-level detail instead of falling back to `REVIEW / GL ONLY`.
 */
import { db } from '@/lib/db';
import type { GstEngineDocument } from './gst-worksheet';
import type { JournalLineWithTax } from './journal-tax';
import type { ResolvedTaxAccounts } from './simple';

export type UniversalTaxSourceKind =
  | 'bank_row'
  | 'bank_rule'
  | 'statement_import'
  | 'manual_journal';

export interface UniversalTaxSnapshotPayload {
  version: 1;
  sourceKind: UniversalTaxSourceKind;
  sourceId: string;
  entryId: string;
  date: string; // YYYY-MM-DD
  direction: 'sale' | 'purchase';
  description: string;
  taxCode: string;
  treatment: 'taxable' | 'zero_rated' | 'exempt' | 'out_of_scope';
  priceMode: 'inclusive' | 'exclusive';
  province: string | null;
  taxableBase: number;
  rate: number;
  taxAmount: number;
  recoverableTax: number;
  nonrecoverableTax: number;
  recoveryPercent: number;
  registrationNumber?: string | null;
  overrideReason?: string | null;
  vendorTaxNumber?: string | null;
  hasAttachment?: boolean;
  reviewed: boolean;
}

export async function recordTaxSnapshots(input: {
  companyId: string;
  userId?: string | null;
  snapshots: UniversalTaxSnapshotPayload[];
}): Promise<void> {
  if (!input.snapshots.length) return;
  const auditDelegate = (db as unknown as {
    auditLog?: { createMany?: (args: unknown) => Promise<unknown>; create?: (args: unknown) => Promise<unknown> };
  }).auditLog;
  if (!auditDelegate) return;

  const rows = input.snapshots.map((s) => ({
    companyId: input.companyId,
    userId: input.userId ?? null,
    action: 'tax.snapshot',
    entityType: 'JournalEntry',
    entityId: s.entryId,
    details: s as unknown as Record<string, unknown>,
  }));

  if (auditDelegate.createMany) {
    await auditDelegate.createMany({ data: rows });
  } else if (auditDelegate.create) {
    for (const r of rows) {
      await auditDelegate.create({ data: r });
    }
  }
}

export async function loadUniversalTaxSnapshots(
  companyId: string,
  periodStart: string,
  periodEnd: string,
): Promise<{
  outputTax: number;
  recoverableTax: number;
  snapshotCount: number;
  documents: GstEngineDocument[];
}> {
  const auditDelegate = (db as unknown as {
    auditLog?: { findMany?: (args: unknown) => Promise<{ id: string; entityId: string | null; details: unknown }[]> };
  }).auditLog;
  if (!auditDelegate?.findMany) {
    return { outputTax: 0, recoverableTax: 0, snapshotCount: 0, documents: [] };
  }

  const logs = await auditDelegate.findMany({
    where: { companyId, action: 'tax.snapshot' },
    select: { id: true, entityId: true, details: true },
    orderBy: { createdAt: 'asc' },
  });

  const entryIds = [
    ...new Set(
      logs
        .map((l) => l.entityId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    ),
  ];

  // Exclude snapshots whose journal entry was voided.
  const voidedEntryIds = new Set<string>();
  if (entryIds.length > 0 && db.journalEntry?.findMany) {
    const entries = await db.journalEntry.findMany({
      where: { companyId, id: { in: entryIds }, voidedAt: { not: null } },
      select: { id: true },
    });
    for (const e of entries) voidedEntryIds.add(e.id);
  }

  const minor = (n: number) => Math.round(n * 100);
  const major = (n: number) => n / 100;

  let outputMinor = 0;
  let recoverableMinor = 0;
  let snapshotCount = 0;
  const documents: GstEngineDocument[] = [];

  for (const log of logs) {
    const d = log.details as Partial<UniversalTaxSnapshotPayload> | null;
    if (!d || typeof d.date !== 'string') continue;
    if (d.date < periodStart || d.date > periodEnd) continue;
    if (d.entryId && voidedEntryIds.has(d.entryId)) continue;

    const dir = d.direction === 'sale' ? 'sale' : 'purchase';
    const taxAmt = Number(d.taxAmount) || 0;
    const recAmt = Number(d.recoverableTax) || 0;
    const included = d.treatment === 'taxable' && (dir === 'sale' ? taxAmt !== 0 : recAmt !== 0);

    if (included) {
      snapshotCount += 1;
      if (dir === 'sale') outputMinor += minor(taxAmt);
      else recoverableMinor += minor(recAmt);
    }

    const sourceLabel =
      d.sourceKind === 'manual_journal'
        ? `Manual journal (${(d.entryId || '').slice(-6)})`
        : d.sourceKind === 'bank_rule'
          ? `Bank rule (${(d.sourceId || '').slice(-6)})`
          : d.sourceKind === 'statement_import'
            ? `Import tx (${(d.sourceId || '').slice(-6)})`
            : `Bank tx (${(d.sourceId || '').slice(-6)})`;

    documents.push({
      id: `univ-${log.id}`,
      date: d.date,
      direction: dir,
      source: d.description ? `${sourceLabel} — ${d.description}` : sourceLabel,
      taxCode: d.taxCode || 'UNSPECIFIED',
      treatment: d.treatment || 'taxable',
      taxableBase: Number(d.taxableBase) || 0,
      taxAmount: dir === 'sale' ? taxAmt : recAmt,
      included,
      reason: included
        ? `Included — ${d.sourceKind || 'posting'} tax snapshot (${d.priceMode || 'inclusive'}${d.recoveryPercent != null && d.recoveryPercent < 100 ? `, ${d.recoveryPercent}% ITC` : ''})`
        : `Excluded — ${d.treatment || 'non-taxable'} (${d.taxCode || '0%'})`,
    });
  }

  return {
    outputTax: major(outputMinor),
    recoverableTax: major(recoverableMinor),
    snapshotCount,
    documents,
  };
}

export interface ManualJournalLineInput extends JournalLineWithTax {
  taxDetail?: {
    taxCode: string;
    taxableBase: number;
    province?: string | null;
    recoveryPercent?: number | null;
    overrideReason?: string | null;
  } | null;
}

/**
 * Pure guard for manual journal entries hitting tax control accounts (2300/2310/etc.).
 * Prevents uncorroborated `REVIEW / GL ONLY` tax postings by requiring either:
 *   1. A `tax` spec on at least one line (so the engine expands & snapshots automatically), OR
 *   2. Explicit `taxDetail: { taxCode, taxableBase }` on every line touching a tax control account.
 */
export function validateManualJournalTaxControlLines(
  lines: ManualJournalLineInput[],
  taxAccounts: ResolvedTaxAccounts,
): { ok: true } | { ok: false; message: string; missingAccounts: string[] } {
  if (lines.some((l) => Boolean(l.tax))) {
    return { ok: true };
  }

  const controlCodes = new Set(
    [
      taxAccounts.output,
      taxAccounts.recoverable,
      taxAccounts.qstOutput,
      taxAccounts.qstRecoverable,
      taxAccounts.pstPayable,
      '2300',
      '2310',
    ].filter(Boolean),
  );

  const missingAccounts: string[] = [];
  for (const l of lines) {
    if (!controlCodes.has(l.glAccountCode)) continue;
    const hasDetail = Boolean(
      l.taxDetail &&
      typeof l.taxDetail.taxCode === 'string' &&
      l.taxDetail.taxCode.trim().length > 0 &&
      Number.isFinite(Number(l.taxDetail.taxableBase)) &&
      Number(l.taxDetail.taxableBase) >= 0,
    );
    if (!hasDetail) {
      missingAccounts.push(l.glAccountCode);
    }
  }

  if (missingAccounts.length > 0) {
    const uniq = [...new Set(missingAccounts)].join(', ');
    return {
      ok: false,
      missingAccounts: [...new Set(missingAccounts)],
      message: `Direct manual postings to tax control account (${uniq}) require a Tax Code and Taxable Base (or use line-level Tax Expansion) so the GST/HST return retains full document detail.`,
    };
  }

  return { ok: true };
}
