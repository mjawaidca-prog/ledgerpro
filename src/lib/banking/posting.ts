/**
 * Single bank-row posting — shared by the review queue's Categorize/Split
 * CTAs and (indirectly) the legacy post-gl flow. Handles per-row FX rate
 * resolution for foreign-currency accounts (rate frozen at the row's date,
 * never the import date) and split postings.
 */

import { db } from '@/lib/db';
import { Prisma } from '@prisma/client';
import { resolveRate } from '@/lib/fx/rate';
import { buildPostingLines, computeSplitTaxes, round2 } from './splits';
import { postJournalEntry, postTransactionToLedger } from '@/lib/journal';
import { assertReviewedBankTaxAdapter } from '@/lib/tax/bank-adapter';
import { ensureSimpleTaxAccounts } from '@/lib/tax/accounts';
import { assertNoFiledLock } from '@/lib/tax/filed-lock';
import { recordTaxSnapshots, type UniversalTaxSnapshotPayload, type UniversalTaxSourceKind } from '@/lib/tax/universal-snapshot';
import { getBankingTaxPreset } from './tax-presets';

export interface BankRow {
  id: string;
  companyId: string;
  financialAccountId: string;
  date: Date;
  description: string;
  amount: number;
  currency: string;
  fxRate: Prisma.Decimal | null;
  amountHome: Prisma.Decimal | null;
  splits: { categoryCode: string; amount: number; taxCode: string | null; taxRate: number | null; taxInclusive: boolean; memo?: string; taxProvince?: string | null; taxRecoverable?: boolean; taxRecoveryPercent?: number | null }[] | null;
  categoryId: string | null;
  account: { glAccountCode: string | null; currency: string } | null;
  category: { code: string; name: string } | null;
}

/**
 * Post a single bank row. With splits → multi-line posting via
 * buildPostingLines; otherwise the existing postTransactionToLedger path.
 * Returns the created journal entry id.
 */
export async function postBankRow(opts: {
  row: BankRow;
  companyId: string;
  homeCurrency: string;
  userId?: string | null;
  sourceKind?: UniversalTaxSourceKind;
}): Promise<string> {
  const { row, companyId, homeCurrency } = opts;

  const reviewedTaxEnabled = Boolean((await db.companyTaxConfiguration.findUnique({ where: { companyId }, select: { enabled: true } }))?.enabled);
  const storedTax = reviewedTaxEnabled ? await db.transaction.findFirst({
    where: { id: row.id, companyId },
    select: { taxCode: true, taxRate: true, taxAmount: true },
  }) : null;
  assertReviewedBankTaxAdapter({
    reviewedTaxEnabled,
    row: storedTax ? { taxCode: storedTax.taxCode, taxRate: Number(storedTax.taxRate ?? 0), taxAmount: Number(storedTax.taxAmount ?? 0) } : {},
    splits: row.splits,
  });

  const glCode = row.account?.glAccountCode;
  if (!glCode) {
    throw new Error("The row's bank account has no linked GL account code. Link it in Chart of Accounts before posting.");
  }

  // Filed-period hard lock: a row dated inside a filed GST/HST period
  // may not post if it would change the filed figures — i.e. any split
  // carries a tax spec (province/rate/code, incl. the stamp a
  // categorization rule leaves via buildRuleTaxSplit) or any posting
  // line (split category, single category, bank leg) lands on a resolved
  // tax account. Plain tax-neutral rows in the period still post.
  await assertNoFiledLock({
    companyId,
    date: row.date,
    lines: [
      { accountCode: glCode },
      ...(row.category ? [{ accountCode: row.category.code }] : []),
      ...(row.splits ?? []).map((s) => ({
        accountCode: s.categoryCode,
        hasTaxSpec: Boolean(s.taxProvince || s.taxRate || s.taxCode),
      })),
    ],
  });

  // Splits path — one journal entry with one line per split + routed tax
  // lines (Phase 1: purchase GST/HST → ITC recoverable account, sales tax →
  // output account, PST/RST collected → PST payable; never all to 2300).
  if (row.splits && row.splits.length > 0) {
    const direction = row.amount > 0 ? 'in' : 'out';
    const computed = computeSplitTaxes(row.splits, direction);
    const taxAccounts = await ensureSimpleTaxAccounts(companyId, {
      recoverable: computed.some((c) => c.tax.recoverableGstHst > 0),
      pstPayable: computed.some((c) => c.tax.outputPstRst > 0),
      qstOutput: computed.some((c) => c.tax.outputQst > 0),
      qstRecoverable: computed.some((c) => c.tax.recoverableQst > 0),
    });
    const isFx = row.currency !== homeCurrency;
    let fxRate: number | null = null;
    if (isFx) {
      const resolved = await resolveRate(row.currency, homeCurrency, row.date, 'daily');
      fxRate = resolved.rate;
      if (!fxRate) {
        throw new Error(`No ${row.currency} → ${homeCurrency} rate for ${row.date.toISOString().slice(0, 10)}. Add one in Settings › FX Rates, then post again.`);
      }
    }

    const lines = buildPostingLines({
      splits: computed.map((c) => ({ categoryCode: c.categoryCode, net: c.net, taxAmount: c.taxAmount, taxCode: c.taxCode, tax: c.tax })),
      direction,
      taxAccounts,
      bankAccountCode: glCode,
      total: Math.abs(Number(row.amount)),
      description: row.description,
      currency: isFx ? row.currency : undefined,
      fxRate: fxRate ?? undefined,
      amountForeign: isFx ? Math.abs(Number(row.amount)) : undefined,
    });

    const entry = await postJournalEntry(
      {
        entryDate: row.date,
        description: row.description,
        sourceType: 'payment',
        sourceId: row.id,
        lines,
      },
      companyId
    );

    const rateMult = fxRate ?? 1;
    const snapshots: UniversalTaxSnapshotPayload[] = computed
      .filter((c) => Boolean(c.taxCode) || c.taxAmount > 0)
      .map((c) => {
        const preset = getBankingTaxPreset(c.taxCode);
        const recPct = c.taxRecoveryPercent ?? (c.taxRecoverable === false ? 0 : 100);
        const recoverableTax = direction === 'out' ? round2((c.tax.recoverableGstHst + c.tax.recoverableQst) * rateMult) : 0;
        const nonrecoverableTax = direction === 'out' ? round2(c.tax.nonrecoverable * rateMult) : 0;
        const taxAmount = direction === 'in'
          ? round2((c.tax.outputGstHst + c.tax.outputQst + c.tax.outputPstRst) * rateMult)
          : round2(c.taxAmount * rateMult);
        return {
          version: 1,
          sourceKind: opts.sourceKind ?? 'bank_row',
          sourceId: row.id,
          entryId: entry.id,
          date: row.date.toISOString().slice(0, 10),
          direction: direction === 'in' ? 'sale' : 'purchase',
          description: c.memo || row.description,
          taxCode: c.taxCode || (c.taxProvince ? `TAX_${c.taxProvince}` : 'TAX'),
          treatment: preset?.treatment && preset.treatment !== 'unset' ? preset.treatment : 'taxable',
          priceMode: c.taxInclusive ? 'inclusive' : 'exclusive',
          province: c.taxProvince ?? preset?.province ?? null,
          taxableBase: round2(c.net * rateMult),
          rate: preset?.ratePct ?? Number(c.taxRate ?? 0),
          taxAmount,
          recoverableTax,
          nonrecoverableTax,
          recoveryPercent: recPct,
          reviewed: false,
        };
      });
    await recordTaxSnapshots({ companyId, userId: opts.userId ?? null, snapshots });

    await db.transaction.update({
      where: { id: row.id },
      data: {
        status: 'reconciled',
        matchRef: entry.id,
        fxRate: fxRate !== null ? new Prisma.Decimal(fxRate) : null,
        amountHome: isFx ? new Prisma.Decimal(round2(Math.abs(Number(row.amount)) * (fxRate ?? 1))) : null,
      },
    });

    return entry.id;
  }

  // Single-category path — existing logic with FX resolution at the row date.
  if (!row.category) {
    throw new Error('Choose a category before posting.');
  }

  const isFx = row.currency !== homeCurrency;
  let fxRate: number | null = null;
  let amountHome: number | undefined;
  if (isFx) {
    const resolved = await resolveRate(row.currency, homeCurrency, row.date, 'daily');
    fxRate = resolved.rate;
    if (!fxRate) {
      throw new Error(`No ${row.currency} → ${homeCurrency} rate for ${row.date.toISOString().slice(0, 10)}. Add one in Settings › FX Rates, then post again.`);
    }
    amountHome = round2(Math.abs(Number(row.amount)) * fxRate);
  }

  const entry = await postTransactionToLedger(
    {
      id: row.id,
      date: row.date,
      description: row.description,
      amount: Number(row.amount),
      currency: row.currency,
      fxRate: fxRate ?? undefined,
      amountHome,
    },
    glCode,
    row.category.code,
    companyId
  );

  await db.transaction.update({
    where: { id: row.id },
    data: {
      status: 'reconciled',
      matchRef: entry.id,
      fxRate: fxRate !== null ? new Prisma.Decimal(fxRate) : null,
      amountHome: amountHome !== undefined ? new Prisma.Decimal(amountHome) : null,
    },
  });

  return entry.id;
}
