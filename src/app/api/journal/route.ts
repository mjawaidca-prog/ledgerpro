import { NextRequest, NextResponse } from 'next/server';
import { safeErrorResponse } from '@/lib/api/safe-error';
import { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import { requireCompany, closedPeriodGuard, auditLog } from '@/lib/api-helpers';
import { emitWebhookEvent } from '@/lib/webhooks';
import { postJournalEntry } from '@/lib/journal';
import { suggestMirror } from '@/lib/intercompany/detect';
import { expandJournalTaxLines, type JournalLineWithTax } from '@/lib/tax/journal-tax';
import { ensureSimpleTaxAccounts, loadSimpleTaxAccounts } from '@/lib/tax/accounts';
import { assertNoFiledLock, isFiledPeriodLockedError } from '@/lib/tax/filed-lock';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  try {
    const { companyId, error } = await requireCompany(req, { requireOnboarding: true , roles: ['owner', 'admin', 'bookkeeper'] });
    if (error) return error;

    const body = await req.json();
    const { entryDate, description, lines } = body as {
      entryDate: string;
      description: string;
      lines: JournalLineWithTax[];
    };

    if (!entryDate || !description || !lines?.length) {
      return NextResponse.json({ error: 'Date, description, and at least one line are required' }, { status: 400 });
    }

    if (lines.length < 2) {
      return NextResponse.json({ error: 'Journal entry must have at least 2 lines (debit and credit)' }, { status: 400 });
    }

    // Guard: prevent changes in closed periods
    if (entryDate) {
      const guardError = await closedPeriodGuard(companyId, new Date(entryDate));
      if (guardError) return guardError;
    }

    // Filed-period hard lock: reject a tax-affecting entry dated inside
    // a filed GST/HST period (a line on a resolved tax account, or a
    // line carrying a tax spec that expansion would land on one).
    try {
      await assertNoFiledLock({
        companyId: companyId!,
        date: entryDate,
        lines: lines.map((l) => ({ accountCode: l.glAccountCode, hasTaxSpec: Boolean(l.tax) })),
      });
    } catch (e) {
      if (isFiledPeriodLockedError(e)) return NextResponse.json({ error: (e as Error).message, code: 'filed_period_locked' }, { status: 409 });
      throw e;
    }

    // Phase 1: expand tax-tagged lines (inclusive) into net + tax lines.
    // Untagged lines pass through untouched; expansion preserves each
    // line's total, so a balanced entry stays balanced.
    let expandedLines: { glAccountCode: string; description?: string; debit: number; credit: number }[];
    if (lines.some((l) => l.tax)) {
      // recoveryPercent (when present) wins over the recoverable boolean.
      const needsRecoverable = lines.some((l) => l.tax && (l.debit || 0) > 0 && (l.tax.recoveryPercent != null ? l.tax.recoveryPercent > 0 : (l.tax.recoverable ?? true)));
      const needsPst = lines.some((l) => l.tax && (l.credit || 0) > 0);
      const needsQstRecoverable = lines.some((l) => l.tax?.province === 'QC' && (l.debit || 0) > 0 && (l.tax.recoverable ?? true));
      const needsQstOutput = lines.some((l) => l.tax?.province === 'QC' && (l.credit || 0) > 0);
      await ensureSimpleTaxAccounts(companyId, { recoverable: needsRecoverable, pstPayable: needsPst, qstOutput: needsQstOutput, qstRecoverable: needsQstRecoverable });
      const taxAccounts = await loadSimpleTaxAccounts(companyId);
      try {
        expandedLines = expandJournalTaxLines(lines, taxAccounts, entryDate);
      } catch (e: any) {
        return NextResponse.json({ error: e.message }, { status: 400 });
      }
    } else {
      expandedLines = lines.map((l) => ({
        glAccountCode: l.glAccountCode,
        description: l.description,
        debit: l.debit || 0,
        credit: l.credit || 0,
      }));
    }

    const entry = await postJournalEntry(
      {
        entryDate: new Date(entryDate),
        description,
        sourceType: 'manual',
        lines: expandedLines,
      },
      companyId
    );

    // Check if this entry hits a control account — suggest a mirror
    const mirrorSuggestion = await suggestMirror(entry.id).catch(() => null);

    await emitWebhookEvent({
      companyId,
      eventType: 'journal.posted',
      payload: { id: entry.id, occurredAt: new Date().toISOString() },
    });

    return NextResponse.json({ data: entry, mirrorSuggestion }, { status: 201 });
  } catch (error: any) {
    console.error('POST /api/journal error:', error);
    return safeErrorResponse(error, 'Failed to post journal entry');
  }
}

export async function GET(req: NextRequest) {
  try {
    const { companyId, error } = await requireCompany(req);
    if (error) return error;

    const { searchParams } = new URL(req.url);
    const page = Math.max(1, parseInt(searchParams.get('page') ?? '1', 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(searchParams.get('limit') ?? '25', 10) || 25));
    const search = searchParams.get('search')?.trim() || '';
    const sourceType = searchParams.get('sourceType')?.trim() || '';
    const from = searchParams.get('from')?.trim() || '';
    const to = searchParams.get('to')?.trim() || '';

    const where: any = { companyId };
    if (sourceType && sourceType !== 'all') {
      where.sourceType = sourceType;
    }
    if (from || to) {
      where.entryDate = {};
      if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) {
        where.entryDate.gte = new Date(`${from}T00:00:00.000Z`);
      }
      if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) {
        where.entryDate.lte = new Date(`${to}T23:59:59.999Z`);
      }
    }
    if (search) {
      where.OR = [
        { description: { contains: search, mode: 'insensitive' } },
        { lines: { some: { glAccountCode: { contains: search, mode: 'insensitive' } } } },
        { lines: { some: { description: { contains: search, mode: 'insensitive' } } } },
      ];
    }

    const [entries, total] = await Promise.all([
      db.journalEntry.findMany({
        where,
        orderBy: [{ entryDate: 'desc' }, { createdAt: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
        include: {
          lines: {
            select: { glAccountCode: true, description: true, debit: true, credit: true },
          },
        },
      }),
      db.journalEntry.count({ where }),
    ]);

    return NextResponse.json({
      data: entries,
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (error) {
    console.error('GET /api/journal error:', error);
    return NextResponse.json({ error: 'Failed to fetch journal entries' }, { status: 500 });
  }
}

// DELETE — bulk delete journal entries for the company.
// Phase 0 (P0-7): the product promises "Void instead of delete — a full
// audit trail of every reversal". A one-click bulk hard-delete available
// to EVERY company member contradicted that promise. Bulk delete is now
// restricted to owners/admins as a data-correction escape hatch; the
// normal way to undo an entry remains voiding it (which posts a linked
// reversing entry and keeps the trail). Single-entry delete lives in
// /api/journal/[id] and is unchanged.
export async function DELETE(req: NextRequest) {
  try {
    const { companyId, userId, error } = await requireCompany(req, { requireOnboarding: true, roles: ['owner', 'admin'] });
    if (error) return error;

    const { searchParams } = new URL(req.url);
    const idsParam = searchParams.get('ids');
    const all = searchParams.get('all');

    const where: any = { companyId };

    if (idsParam) {
      const ids = idsParam.split(',').map(id => id.trim()).filter(Boolean);
      if (ids.length === 0) return NextResponse.json({ error: 'No valid IDs' }, { status: 400 });
      where.id = { in: ids };
    } else if (all !== 'true') {
      return NextResponse.json({ error: 'Use ?all=true to delete all journal entries' }, { status: 400 });
    }

    // Find entries to reverse balances
    const entries = await db.journalEntry.findMany({
      where,
      include: { lines: true },
    });

    // Filed-period hard lock: deleting a tax-affecting entry dated
    // inside a filed GST/HST period would change the filed figures —
    // reject the whole bulk delete. Tax-neutral entries in the period
    // are unaffected (they pass the guard).
    for (const entry of entries) {
      try {
        await assertNoFiledLock({
          companyId: companyId!,
          date: entry.entryDate,
          lines: entry.lines.map((l) => ({ accountCode: l.glAccountCode })),
        });
      } catch (e) {
        if (isFiledPeriodLockedError(e)) return NextResponse.json({ error: (e as Error).message, code: 'filed_period_locked' }, { status: 409 });
        throw e;
      }
    }

    for (const entry of entries) {
      const guardError = await closedPeriodGuard(companyId!, entry.entryDate);
      if (guardError) return guardError;
    }

    // Guard: reject bulk deletion of inter-company linked entries
    const linkedEntries = entries.filter((e) => e.interCompanyId != null);
    if (linkedEntries.length > 0) {
      return NextResponse.json(
        {
          error:
            "Some journal entries are part of inter-company pairs. They can't be deleted on their own — void them from Intercompany → Linked Entries so both sides are reversed together.",
          linkedEntryIds: linkedEntries.map((e) => e.id),
        },
        { status: 409 }
      );
    }

    if (entries.length === 0) {
      return NextResponse.json({ data: { deleted: 0 } });
    }

    const deleted = await db.$transaction(async (tx) => {
      for (const entry of entries) {
        for (const line of entry.lines) {
          const acct = await tx.chartOfAccount.findFirst({ where: { code: line.glAccountCode, companyId } });
          if (!acct) continue;
          const net = new Prisma.Decimal(line.debit).minus(line.credit);
          const balanceChange = acct.type === 'asset' || acct.type === 'expense' ? net.negated() : net;
          // Walk the full parent chain with a cycle guard.
          let current: typeof acct | null = acct;
          const seen = new Set<string>();
          while (current && !seen.has(current.id)) {
            seen.add(current.id);
            await tx.chartOfAccount.update({
              where: { id: current.id },
              data: { balance: { increment: balanceChange } },
            });
            current = current.parentCode
              ? await tx.chartOfAccount.findFirst({ where: { code: current.parentCode, companyId } })
              : null;
          }
        }
        if (entry.sourceType === 'payment' && entry.sourceId) {
          await tx.transaction.updateMany({
            where: { id: entry.sourceId, companyId },
            data: { status: 'categorized', matchRef: null },
          });
        }
        await tx.journalLine.deleteMany({ where: { journalEntryId: entry.id } });
      }
      const result = await tx.journalEntry.deleteMany({ where });
      return result.count;
    });
    await auditLog(companyId!, userId ?? undefined, 'JOURNAL_BULK_DELETE', 'JournalEntry', undefined, undefined, { deleted, entryIds: entries.map((e) => e.id) });

    return NextResponse.json({ data: { deleted } });
  } catch (error: any) {
    console.error('DELETE /api/journal error:', error);
    return safeErrorResponse(error, 'Failed to delete');
  }
}
