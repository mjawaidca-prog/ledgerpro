import { NextRequest, NextResponse } from 'next/server';
import { safeErrorResponse } from '@/lib/api/safe-error';
import { db } from '@/lib/db';
import { requireCompany, closedPeriodGuard, auditLog } from '@/lib/api-helpers';
import { postTransactionToLedger } from '@/lib/journal';
import { postBankRow } from '@/lib/banking/posting';
import { buildBankingTaxStamp } from '@/lib/banking/tax-presets';
import { resolveRate } from '@/lib/fx/rate';
import { assertReviewedBankTaxAdapter, type LegacyBankTaxInput } from '@/lib/tax/bank-adapter';
import { assertNoFiledLock } from '@/lib/tax/filed-lock';
export const dynamic = 'force-dynamic';

// POST — post categorized bank transactions to the General Ledger
export async function POST(req: NextRequest) {
  try {
    const { companyId, userId, error } = await requireCompany(req, { requireOnboarding: true , roles: ['owner', 'admin', 'bookkeeper'] });
    if (error) return error;

    const body = await req.json();
    const {
      transactionIds,
      allowBlankTax = false,
      blankTaxOverrideReason,
    } = body as {
      transactionIds: string[];
      allowBlankTax?: boolean;
      blankTaxOverrideReason?: string;
    };

    if (!transactionIds?.length) {
      return NextResponse.json({ error: 'No transaction IDs provided' }, { status: 400 });
    }

    const transactions = await db.transaction.findMany({
      where: { id: { in: transactionIds }, companyId, status: 'categorized' },
      include: {
        account: { select: { glAccountCode: true, currency: true } },
        category: { select: { code: true, name: true, type: true } },
      },
    });

    const company = await db.company.findUnique({ where: { id: companyId }, select: { currency: true } });
    const homeCurrency = company?.currency ?? 'CAD';
    const reviewedTaxEnabled = Boolean((await db.companyTaxConfiguration.findUnique({ where: { companyId }, select: { enabled: true } }))?.enabled);

    if (transactions.length === 0) {
      return NextResponse.json({ error: 'No categorized transactions found' }, { status: 400 });
    }

    // Blank Tax Code Gate: operating income/expense transactions must carry an
    // explicit tax code (including Exempt / Zero-rated / Out-of-scope / No tax)
    // unless the user explicitly confirms an override with a reason.
    const missingTax = transactions.filter((tx) => {
      if (!tx.category || (tx.category.type !== 'income' && tx.category.type !== 'expense')) return false;
      const hasSplitsTax = Array.isArray(tx.splits) && tx.splits.some((s: any) => Boolean(s?.taxCode || s?.taxProvince));
      return !tx.taxCode && !hasSplitsTax;
    });
    if (missingTax.length > 0 && !allowBlankTax) {
      return NextResponse.json(
        {
          error: `${missingTax.length} operating revenue/expense transaction(s) have no Tax Code selected. Choose a GST/HST code or explicitly mark Exempt / Zero-rated / Out of scope before posting to GL.`,
          code: 'TAX_CODE_REQUIRED',
          missingTaxCount: missingTax.length,
          missingTaxIds: missingTax.map((t) => t.id),
        },
        { status: 422 },
      );
    }
    if (missingTax.length > 0 && allowBlankTax) {
      await auditLog(companyId, userId, 'tax.blank_code_override', 'transaction', undefined, {
        count: missingTax.length,
        transactionIds: missingTax.map((t) => t.id),
        reason: typeof blankTaxOverrideReason === 'string' && blankTaxOverrideReason.trim()
          ? blankTaxOverrideReason.trim()
          : 'User confirmed posting without tax code',
      } as any);
    }

    const posted: string[] = [];
    const skipped: string[] = [];
    const closedPeriod: string[] = [];
    const failed: { id: string; error: string }[] = [];

    for (const tx of transactions) {
      if (tx.status !== 'categorized' || !tx.category) {
        skipped.push(tx.id);
        continue;
      }

      // A transaction dated in a closed period can't be posted — the user needs
      // to either reopen the period or leave it uncategorized for a correcting entry.
      if (await closedPeriodGuard(companyId, tx.date)) {
        closedPeriod.push(tx.id);
        continue;
      }

      const glCode = tx.account?.glAccountCode;
      const existingSplits = Array.isArray(tx.splits) && tx.splits.length > 0
        ? (tx.splits as any[])
        : null;
      const derivedTaxSplits = !existingSplits && tx.taxCode
        ? buildBankingTaxStamp({
            taxCode: tx.taxCode,
            categoryCode: tx.category.code,
            amount: Number(tx.amount),
          }).splits
        : null;
      const effectiveSplits = existingSplits ?? derivedTaxSplits;

      // Tax-tagged / split rows go through postBankRow so GST/HST/ITC lines
      // post to the resolved tax accounts (2300/2310) and record universal tax snapshots.
      if (effectiveSplits && effectiveSplits.length > 0) {
        try {
          await postBankRow({
            row: {
              id: tx.id,
              companyId: tx.companyId,
              financialAccountId: tx.financialAccountId,
              date: tx.date,
              description: tx.description,
              amount: Number(tx.amount),
              currency: tx.currency || tx.account?.currency || homeCurrency,
              fxRate: tx.fxRate,
              amountHome: tx.amountHome,
              splits: effectiveSplits as any,
              categoryId: tx.categoryId,
              account: tx.account,
              category: tx.category,
            },
            companyId,
            homeCurrency,
            userId,
          });
          posted.push(tx.id);
        } catch (txError: any) {
          failed.push({ id: tx.id, error: txError?.message || 'Failed to post' });
        }
        continue;
      }

      // FX: rows in a foreign-currency account need the rate for THEIR OWN
      // date (never the import date), frozen per row at posting.
      const rowCurrency = tx.currency || tx.account?.currency || 'CAD';
      let fxRate: number | null = null;
      let amountHome: number | undefined;
      if (rowCurrency !== homeCurrency) {
        const resolved = await resolveRate(rowCurrency, homeCurrency, tx.date, 'daily');
        fxRate = resolved.rate;
        if (!fxRate) {
          failed.push({ id: tx.id, error: `No ${rowCurrency} → ${homeCurrency} rate for ${tx.date.toISOString().slice(0, 10)}. Add one in Settings › FX Rates, then post again.` });
          continue;
        }
        amountHome = Math.round(Math.abs(Number(tx.amount)) * fxRate * 100) / 100;
      }

      try {
        await assertNoFiledLock({
          companyId: companyId!,
          date: tx.date,
          lines: [
            { accountCode: tx.category.code },
            ...(glCode ? [{ accountCode: glCode }] : []),
          ],
        });
        assertReviewedBankTaxAdapter({ reviewedTaxEnabled, row: { taxCode: tx.taxCode, taxRate: Number(tx.taxRate ?? 0), taxAmount: Number(tx.taxAmount ?? 0) }, splits: Array.isArray(tx.splits) ? tx.splits as LegacyBankTaxInput[] : null });
        const entry = await postTransactionToLedger(
          {
            id: tx.id,
            date: tx.date,
            description: tx.description,
            amount: Number(tx.amount),
            currency: rowCurrency,
            fxRate: fxRate ?? undefined,
            amountHome,
          },
          glCode ?? undefined,
          tx.category.code,
          companyId
        );

        // Mark transaction as reconciled — freezing the per-row rate.
        await db.transaction.update({
          where: { id: tx.id },
          data: {
            status: 'reconciled',
            matchRef: entry.id,
            currency: rowCurrency,
            fxRate: fxRate,
            amountHome: amountHome,
          },
        });

        // Update financial account balance
        if (glCode) {
          const finAcct = await db.financialAccount.findFirst({ where: { glAccountCode: glCode, companyId: tx.companyId } });
          if (finAcct) {
            await db.financialAccount.update({
              where: { id: finAcct.id },
              data: { currentBalance: { increment: Number(tx.amount) } },
            });
          }
        }

        posted.push(tx.id);
      } catch (txError: any) {
        // A single transaction's linked account being unresolved shouldn't
        // block the rest of the batch from posting.
        failed.push({ id: tx.id, error: txError.message || 'Failed to post' });
      }
    }

    await auditLog(companyId, userId, 'transaction.post_gl', 'transaction', undefined, { postedIds: posted, skippedIds: skipped, closedPeriodIds: closedPeriod, failedIds: failed.map((f) => f.id) });

    return NextResponse.json({
      data: {
        posted: posted.length, skipped: skipped.length, closedPeriod: closedPeriod.length, failed: failed.length,
        postedIds: posted, skippedIds: skipped, closedPeriodIds: closedPeriod, failedTransactions: failed,
      },
    });
  } catch (error: any) {
    console.error('POST /api/transactions/post-gl error:', error);
    return safeErrorResponse(error, 'Failed to post to GL');
  }
}
