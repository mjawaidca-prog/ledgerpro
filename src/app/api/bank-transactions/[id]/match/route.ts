import { NextRequest, NextResponse } from 'next/server';
import { safeErrorResponse } from '@/lib/api/safe-error';
import { requireCompany, auditLog, closedPeriodGuard, accountLockedGuard } from '@/lib/api-helpers';
import { db } from '@/lib/db';
import { resolveRate } from '@/lib/fx/rate';
import { postInvoicePayment, postBillPayment, postJournalEntry } from '@/lib/journal';
import { postLoanPayment } from '@/lib/loans/server';
import { toCents } from '@/lib/loans/engine';

export const dynamic = 'force-dynamic';

/**
 * POST /api/bank-transactions/[id]/match — match a bank row to one or more
 * open documents and post the payments. Σ doc amounts must equal |tx.amount|
 * to the cent (or holdRemainder posts the excess as a payment on account,
 * or explicit `fee` records a netted merchant/wire fee deducted from an
 * inflow deposit: DR Bank/Merchant Fees, CR Bank, or explicit `loanPayment`
 * posts a balanced Principal/Interest split via postLoanPayment).
 * FX documents route through the FX settlement engine.
 */
export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const { companyId, userId, error } = await requireCompany(req, { requireOnboarding: true , roles: ['owner', 'admin', 'bookkeeper'] });
    if (error) return error;

    const body = await req.json();
    const docs: { type: 'invoice' | 'bill'; id: string; amount: number }[] = Array.isArray(body.docs) ? body.docs : [];
    const holdRemainder = Boolean(body.holdRemainder);
    const loanPaymentInput =
      body.loanPayment && typeof body.loanPayment === 'object' && typeof body.loanPayment.loanPaymentId === 'string' && body.loanPayment.loanPaymentId.trim()
        ? { loanPaymentId: body.loanPayment.loanPaymentId.trim() }
        : null;
    const feeInput =
      body.fee && typeof body.fee === 'object' && Number(body.fee.amount) > 0
        ? {
            amount: Math.round(Number(body.fee.amount) * 100) / 100,
            accountCode: typeof body.fee.accountCode === 'string' ? body.fee.accountCode.trim() : null,
            label: typeof body.fee.label === 'string' ? body.fee.label.trim().slice(0, 120) : 'Merchant / processing fee',
          }
        : null;

    const tx = await db.transaction.findUnique({
      where: { id: params.id, companyId },
      include: { account: { select: { id: true, glAccountCode: true, currency: true } } },
    });
    if (!tx) return NextResponse.json({ error: 'Transaction not found.' }, { status: 404 });
    if (tx.status === 'reconciled' && tx.matchRef) return NextResponse.json({ error: 'This row is already posted.' }, { status: 409 });

    const lockGuard = await accountLockedGuard(companyId, tx.financialAccountId, tx.date);
    if (lockGuard) return lockGuard;
    const periodGuard = await closedPeriodGuard(companyId, tx.date);
    if (periodGuard) return periodGuard;

    const company = await db.company.findUnique({ where: { id: companyId } });
    const homeCurrency = company?.currency ?? 'CAD';

    const docTotal = docs.reduce((s, d) => s + Number(d.amount), 0);
    const rowAmount = Math.abs(Number(tx.amount));

    if (loanPaymentInput) {
      if (Number(tx.amount) >= 0) {
        return NextResponse.json(
          { error: 'Loan payment matching applies only to bank outflow withdrawals.' },
          { status: 400 }
        );
      }
      if (!tx.account?.glAccountCode) {
        return NextResponse.json(
          { error: 'This bank account has no GL account mapped — link one in Banking before posting a loan split.' },
          { status: 400 }
        );
      }
      const posted = await postLoanPayment(companyId, loanPaymentInput.loanPaymentId, userId ?? undefined, {
        actualAmountCents: toCents(rowAmount),
        actualDate: tx.date.toISOString().slice(0, 10),
        paymentAccountCodeOverride: tx.account.glAccountCode,
      });

      await db.transaction.update({
        where: { id: params.id },
        data: {
          status: 'reconciled',
          matchRef: posted.journalEntryId,
          matchedDocs: [
            {
              type: 'loan_payment',
              id: loanPaymentInput.loanPaymentId,
              amount: rowAmount,
              principal: Math.round(posted.principalCents) / 100,
              interest: Math.round(posted.interestCents) / 100,
            },
          ] as any,
        },
      });

      await auditLog(
        companyId,
        userId,
        'bank_transaction.match_loan_payment',
        'transaction',
        params.id,
        undefined,
        {
          loanPaymentId: loanPaymentInput.loanPaymentId,
          journalEntryId: posted.journalEntryId,
          principalCents: posted.principalCents,
          interestCents: posted.interestCents,
          paidOff: posted.paidOff,
        },
      );

      return NextResponse.json({
        data: {
          matched: 1,
          entries: [posted.journalEntryId],
          loanPayment: {
            loanPaymentId: loanPaymentInput.loanPaymentId,
            principal: Math.round(posted.principalCents) / 100,
            interest: Math.round(posted.interestCents) / 100,
            closingBalance: Math.round(posted.closingBalanceCents) / 100,
            paidOff: posted.paidOff,
          },
        },
      });
    }

    let feeAccountCode: string | null = null;
    if (feeInput) {
      if (Number(tx.amount) <= 0 || docs.length === 0 || docs.some((d) => d.type !== 'invoice')) {
        return NextResponse.json(
          { error: 'Netted processor-fee matching applies only to inflow deposits settling open invoices.' },
          { status: 400 }
        );
      }
      if (tx.currency !== homeCurrency) {
        return NextResponse.json(
          { error: `Netted processor-fee posting currently requires home-currency (${homeCurrency}) bank accounts.` },
          { status: 400 }
        );
      }
      if (Math.abs((docTotal - feeInput.amount) - rowAmount) > 0.01) {
        return NextResponse.json(
          {
            error: `Gross invoices (${docTotal.toFixed(2)}) minus fee (${feeInput.amount.toFixed(2)}) must equal the bank deposit (${rowAmount.toFixed(2)}).`,
          },
          { status: 400 }
        );
      }
      // Resolve an active bank/merchant fee expense account for this company
      const expenseAccounts = await db.chartOfAccount.findMany({
        where: { companyId, type: 'expense', active: true },
        select: { code: true, name: true, gifiCode: true },
        orderBy: { code: 'asc' },
      });
      const resolvedFeeAcct =
        (feeInput.accountCode ? expenseAccounts.find((a) => a.code === feeInput.accountCode) : null) ??
        expenseAccounts.find((a) => a.code === '6900') ??
        expenseAccounts.find((a) => a.gifiCode === '8715') ??
        expenseAccounts.find((a) => /bank\s*(fee|charge)|merchant\s*fee|processing\s*fee/i.test(a.name));
      if (!resolvedFeeAcct) {
        return NextResponse.json(
          { error: 'No active Bank Fees or Merchant Fees expense account found. Create one in Chart of Accounts (e.g. 6900 Bank Fees) first.' },
          { status: 400 }
        );
      }
      feeAccountCode = resolvedFeeAcct.code;
    } else if (Math.abs(docTotal - rowAmount) > 0.01 && !holdRemainder) {
      return NextResponse.json(
        { error: `The selected documents total ${docTotal.toFixed(2)} against a deposit of ${rowAmount.toFixed(2)}. Tick another document or hold the remainder on account.` },
        { status: 400 }
      );
    }

    const entries: string[] = [];

    for (const doc of docs) {
      const docAmount = Number(doc.amount);
      if (doc.type === 'invoice') {
        const invoice = await db.invoice.findUnique({
          where: { id: doc.id, companyId },
          include: { customer: { select: { name: true, companyName: true } } },
        });
        if (!invoice || invoice.status === 'void') return NextResponse.json({ error: `Invoice ${doc.id} not found or voided.` }, { status: 400 });
        if (invoice.currency !== tx.currency) {
          return NextResponse.json({ error: 'Cross-currency settlement is not supported — the payment currency must match the document currency.' }, { status: 400 });
        }

        let settlementRate = 1;
        if (invoice.currency !== homeCurrency) {
          const resolved = await resolveRate(invoice.currency, homeCurrency, tx.date, 'daily');
          if (!resolved.rate) {
            return NextResponse.json(
              { error: `No ${invoice.currency} → ${homeCurrency} rate for ${tx.date.toISOString().slice(0, 10)}.` },
              { status: 400 }
            );
          }
          settlementRate = resolved.rate;
        }

        const entry = await postInvoicePayment({
          documentId: doc.id,
          counterpartyName: invoice.customer?.companyName || invoice.customer?.name || 'Customer',
          companyId,
          amountForeign: docAmount,
          currency: invoice.currency,
          invoiceRate: invoice.fxRate ? Number(invoice.fxRate) : 1,
          settlementRate,
          paymentDate: tx.date,
          paymentAccountCode: tx.account!.glAccountCode!,
          paymentAccountCurrency: tx.account!.currency,
          fxAccountCode: company?.realizedFxAccountCode ?? '4310',
          roundingAccountCode: company?.fxRoundingAccountCode ?? '4390',
          userId: userId ?? undefined,
          paymentAccountId: tx.account!.id,
        });
        entries.push(entry.id);
      } else {
        const bill = await db.bill.findUnique({
          where: { id: doc.id, companyId },
          include: { vendor: { select: { name: true, companyName: true } } },
        });
        if (!bill || bill.status === 'void') return NextResponse.json({ error: `Bill ${doc.id} not found or voided.` }, { status: 400 });

        let settlementRate = 1;
        if (bill.currency !== homeCurrency) {
          const resolved = await resolveRate(bill.currency, homeCurrency, tx.date, 'daily');
          if (!resolved.rate) {
            return NextResponse.json(
              { error: `No ${bill.currency} → ${homeCurrency} rate for ${tx.date.toISOString().slice(0, 10)}.` },
              { status: 400 }
            );
          }
          settlementRate = resolved.rate;
        }

        const entry = await postBillPayment({
          documentId: doc.id,
          counterpartyName: bill.vendor?.companyName || bill.vendor?.name || 'Vendor',
          companyId,
          amountForeign: docAmount,
          currency: bill.currency,
          invoiceRate: bill.fxRate ? Number(bill.fxRate) : 1,
          settlementRate,
          paymentDate: tx.date,
          paymentAccountCode: tx.account!.glAccountCode!,
          paymentAccountCurrency: tx.account!.currency,
          fxAccountCode: company?.realizedFxAccountCode ?? '4310',
          roundingAccountCode: company?.fxRoundingAccountCode ?? '4390',
          userId: userId ?? undefined,
          paymentAccountId: tx.account!.id,
        });
        entries.push(entry.id);
      }
    }

    if (feeInput && feeAccountCode) {
      const feeEntry = await postJournalEntry(
        {
          entryDate: tx.date,
          description: `${feeInput.label} — ${tx.description}`,
          sourceType: 'payment',
          sourceId: tx.id,
          createdBy: userId ?? undefined,
          lines: [
            {
              glAccountCode: feeAccountCode,
              debit: feeInput.amount,
              credit: 0,
              description: feeInput.label,
            },
            {
              glAccountCode: tx.account!.glAccountCode!,
              debit: 0,
              credit: feeInput.amount,
              description: `Fee deducted from deposit — ${tx.description}`,
            },
          ],
        },
        companyId,
      );
      entries.push(feeEntry.id);
    }

    await db.transaction.update({
      where: { id: params.id },
      data: {
        status: 'reconciled',
        matchRef: entries[entries.length - 1] ?? null,
        matchedDocs: docs as any,
      },
    });

    await auditLog(
      companyId,
      userId,
      'bank_transaction.match',
      'transaction',
      params.id,
      (feeInput && feeAccountCode
        ? { docs, fee: { amount: feeInput.amount, accountCode: feeAccountCode, label: feeInput.label } }
        : { docs }) as any,
    );

    return NextResponse.json({ data: { entries, matchedDocs: docs } }, { status: 201 });
  } catch (err: any) {
    console.error('POST /api/bank-transactions/[id]/match error:', err);
    return safeErrorResponse(err, 'Failed to match');
  }
}
