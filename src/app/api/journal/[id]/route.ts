import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { Prisma } from '@prisma/client';
import { requireCompany, auditLog, closedPeriodGuard } from '@/lib/api-helpers';
import { voidJournalEntry, interCompanyLinkedEntryError, isInterCompanyLinkedEntryError } from '@/lib/journal';
import { assertNoFiledLock, isFiledPeriodLockedError } from '@/lib/tax/filed-lock';
export const dynamic = 'force-dynamic';

// GET — single journal entry with full line details
export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const { companyId, userId, error } = await requireCompany(req);
    if (error) return error;

    const entry = await db.journalEntry.findUnique({
      where: { id: params.id, companyId },
      include: {
        lines: {
          select: { id: true, glAccountCode: true, description: true, debit: true, credit: true },
          orderBy: [{ debit: 'desc' }, { credit: 'desc' }],
        },
      },
    });

    if (!entry) {
      return NextResponse.json({ error: 'Journal entry not found' }, { status: 404 });
    }

    // Get account names for each line
    const codes = [...new Set(entry.lines.map((l) => l.glAccountCode))];
    const accounts = await db.chartOfAccount.findMany({
      where: { code: { in: codes }, companyId },
      select: { code: true, name: true, type: true },
    });
    const acctMap = new Map(accounts.map((a) => [a.code, a]));

    const linesWithNames = entry.lines.map((l) => ({
      ...l,
      debit: Number(l.debit),
      credit: Number(l.credit),
      accountName: acctMap.get(l.glAccountCode)?.name || l.glAccountCode,
      accountType: acctMap.get(l.glAccountCode)?.type || 'unknown',
    }));

    return NextResponse.json({
      data: {
        ...entry,
        lines: linesWithNames,
        totalDebits: linesWithNames.reduce((s, l) => s + l.debit, 0),
        totalCredits: linesWithNames.reduce((s, l) => s + l.credit, 0),
      },
    });
  } catch (error) {
    console.error('GET /api/journal/[id] error:', error);
    return NextResponse.json({ error: 'Failed to fetch journal entry' }, { status: 500 });
  }
}

// PUT — update a manual journal entry (reverse old, post new)
export async function PUT(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const { companyId, userId, error } = await requireCompany(req, { requireOnboarding: true , roles: ['owner', 'admin', 'bookkeeper'] });
    if (error) return error;

    const body = await req.json();
    const { entryDate, description, lines } = body as {
      entryDate?: string;
      description?: string;
      lines?: { glAccountCode: string; description?: string; debit: number; credit: number }[];
    };

    const existing = await db.journalEntry.findUnique({
      where: { id: params.id, companyId },
      include: { lines: true },
    });

    if (!existing) {
      return NextResponse.json({ error: 'Journal entry not found' }, { status: 404 });
    }

    // Inter-company guard: one side of a linked pair can't be edited on its
    // own — both sides are amended together via Intercompany → Linked Entries.
    // (IC entries carry sourceType 'manual', so the check below can't catch them.)
    if (existing.interCompanyId != null) {
      const icError = await interCompanyLinkedEntryError(db, existing.interCompanyId);
      return NextResponse.json({ error: icError.message, code: icError.code }, { status: 409 });
    }

    if (existing.sourceType !== 'manual') {
      return NextResponse.json({ error: 'Only manual journal entries can be edited' }, { status: 403 });
    }

    if (existing.voidedAt) {
      return NextResponse.json({ error: 'This journal entry has been voided and cannot be edited' }, { status: 409 });
    }

    const oldDateGuard = await closedPeriodGuard(companyId, existing.entryDate);
    if (oldDateGuard) return oldDateGuard;

    if (entryDate) {
      const newDateGuard = await closedPeriodGuard(companyId, new Date(entryDate));
      if (newDateGuard) return newDateGuard;
    }

    const newLines = lines || existing.lines.map((l) => ({
      glAccountCode: l.glAccountCode,
      description: l.description || undefined,
      debit: Number(l.debit),
      credit: Number(l.credit),
    }));

    // Filed-period hard lock (EDIT): check BOTH sides — removing a
    // tax-affecting entry from a filed period changes the filed figures
    // just as much as adding one, so the stored entry (stored date +
    // stored lines, incl. any tax-expansion lines) and the replacement
    // (new date + new lines) are each guarded.
    try {
      await assertNoFiledLock({
        companyId: companyId!,
        date: existing.entryDate,
        lines: existing.lines.map((l) => ({ accountCode: l.glAccountCode })),
      });
      await assertNoFiledLock({
        companyId: companyId!,
        date: entryDate ? new Date(entryDate) : existing.entryDate,
        lines: newLines.map((l) => ({ accountCode: l.glAccountCode, hasTaxSpec: Boolean((l as { tax?: unknown }).tax) })),
      });
    } catch (e) {
      if (isFiledPeriodLockedError(e)) return NextResponse.json({ error: (e as Error).message, code: 'filed_period_locked' }, { status: 409 });
      throw e;
    }

    // Validate balance
    const totalDebit = newLines.reduce((s, l) => s + l.debit, 0);
    const totalCredit = newLines.reduce((s, l) => s + l.credit, 0);
    if (Math.abs(totalDebit - totalCredit) > 0.02) {
      return NextResponse.json({ error: `Not balanced: D=${totalDebit.toFixed(2)} C=${totalCredit.toFixed(2)}` }, { status: 400 });
    }

    // Reverse old entry's balance effects
    for (const line of existing.lines) {
      const acct = await db.chartOfAccount.findFirst({ where: { code: line.glAccountCode, companyId } });
      if (!acct) continue;
      const net = Number(line.debit) - Number(line.credit);
      const balanceChange = (acct.type === 'asset' || acct.type === 'expense') ? -net : net;
      await db.chartOfAccount.update({
        where: { id: acct.id },
        data: { balance: { increment: new Prisma.Decimal(balanceChange) } },
      });
      if (acct.parentCode) {
        await db.chartOfAccount.updateMany({
          where: { code: acct.parentCode, companyId },
          data: { balance: { increment: new Prisma.Decimal(balanceChange) } },
        });
      }
    }

    // Delete old lines and update entry
    await db.journalLine.deleteMany({ where: { journalEntryId: params.id } });
    await db.journalEntry.update({
      where: { id: params.id },
      data: {
        entryDate: entryDate ? new Date(entryDate) : undefined,
        description: description || undefined,
        lines: {
          create: newLines.map((l) => ({
            glAccountCode: l.glAccountCode,
            description: l.description,
            debit: l.debit,
            credit: l.credit,
          })),
        },
      },
    });

    // Apply new balance effects
    for (const line of newLines) {
      const acct = await db.chartOfAccount.findFirst({ where: { code: line.glAccountCode, companyId } });
      if (!acct) continue;
      const net = line.debit - line.credit;
      const balanceChange = (acct.type === 'asset' || acct.type === 'expense') ? net : -net;
      await db.chartOfAccount.update({
        where: { id: acct.id },
        data: { balance: { increment: new Prisma.Decimal(balanceChange) } },
      });
      if (acct.parentCode) {
        await db.chartOfAccount.updateMany({
          where: { code: acct.parentCode, companyId },
          data: { balance: { increment: new Prisma.Decimal(balanceChange) } },
        });
      }
    }

    const updated = await db.journalEntry.findUnique({
      where: { id: params.id, companyId },
      include: { lines: true },
    });

    await auditLog(companyId, userId, 'journal.update', 'journal_entry', params.id, { before: existing, after: updated });

    return NextResponse.json({ data: updated });
  } catch (error: any) {
    console.error('PUT /api/journal/[id] error:', error);
    return NextResponse.json({ error: error.message || 'Failed to update' }, { status: 500 });
  }
}

// DELETE — void a journal entry via an equal-and-opposite reversing entry.
// The original row is never deleted — it stays in the ledger with voidedAt set,
// linked to the reversal that nets its balance effect back to zero.
export async function DELETE(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const { companyId, userId, error } = await requireCompany(req, { requireOnboarding: true , roles: ['owner', 'admin', 'bookkeeper'] });
    if (error) return error;

    const existing = await db.journalEntry.findUnique({
      where: { id: params.id, companyId },
      include: { lines: true },
    });

    if (!existing) {
      return NextResponse.json({ error: 'Journal entry not found' }, { status: 404 });
    }

    // Inter-company guard: one side of a linked pair can't be voided on its
    // own — both sides are reversed together via Intercompany → Linked Entries.
    if (existing.interCompanyId != null) {
      const icError = await interCompanyLinkedEntryError(db, existing.interCompanyId);
      return NextResponse.json({ error: icError.message, code: icError.code }, { status: 409 });
    }

    if (existing.voidedAt) {
      return NextResponse.json({ error: 'This journal entry has already been voided' }, { status: 409 });
    }

    // Auto-generated entries must be voided from their source document (the
    // transaction, invoice, bill, or transfer) so that document's own status
    // stays in sync with the ledger — voiding it here would desync the two.
    if (existing.sourceType !== 'manual') {
      const sourceLabel = { payment: 'the transaction', invoice: 'the invoice', bill: 'the bill', transfer: 'the transfer', revaluation: 'the revaluation run', payroll: 'the pay run in Nexvar Pay', loan: 'the loan payment in Loans', fixed_asset: 'the book depreciation year in Fixed Assets', cca_writeback: 'the CCA write-back in Fixed Assets' }[existing.sourceType] || 'its source document';
      return NextResponse.json(
        { error: `This entry was auto-generated. Void ${sourceLabel} instead.` },
        { status: 400 }
      );
    }

    // Filed-period hard lock: voiding (this route's delete) a
    // tax-affecting entry dated inside a filed GST/HST period is
    // blocked; voiding a tax-neutral entry in the period is allowed.
    try {
      await assertNoFiledLock({
        companyId: companyId!,
        date: existing.entryDate,
        lines: existing.lines.map((l) => ({ accountCode: l.glAccountCode })),
      });
    } catch (e) {
      if (isFiledPeriodLockedError(e)) return NextResponse.json({ error: (e as Error).message, code: 'filed_period_locked' }, { status: 409 });
      throw e;
    }

    const guardError = await closedPeriodGuard(companyId, new Date());
    if (guardError) return guardError;

    const { reversal } = await voidJournalEntry(params.id, companyId, userId);

    await auditLog(companyId, userId, 'journal.void', 'journal_entry', params.id, { before: existing, reversalId: reversal.id });

    return NextResponse.json({ data: { voided: true, id: params.id, reversalId: reversal.id } });
  } catch (error: any) {
    // Defense in depth: if the lib-level IC guard fires (e.g. the entry was
    // linked between the check above and the void), surface it as a 409.
    if (isInterCompanyLinkedEntryError(error)) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
    }
    console.error('DELETE /api/journal/[id] error:', error);
    return NextResponse.json({ error: error.message || 'Failed to void journal entry' }, { status: 500 });
  }
}
