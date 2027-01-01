import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireCompany } from '@/lib/api-helpers';
import { countAccountsByGlCode, getFinancialAccountBalances, sumUniqueGlBalances } from '@/lib/accounts';
import { getGLActivity, normalBalance, endOfDay } from '@/lib/reporting';
import {
  buildMonthlyIncomeExpenseSeries,
  computePercentDelta,
  summarizeUnpostedTransactions,
  type MonthlyGlMetricRow,
} from '@/lib/dashboard-metrics';
import {
  anchorMonthDay,
  chooseDefaultFiscalYear,
  firstFiscalYearOf,
} from '@/lib/fiscal-year';
import { formatFiscalYearBadge, formatReportPeriod, priorFiscalYearRange } from '@/lib/report-format';
export const dynamic = 'force-dynamic';

function ymdToUtcStart(ymd: string): Date {
  return new Date(`${ymd.slice(0, 10)}T00:00:00.000Z`);
}

function ymdToUtcEnd(ymd: string): Date {
  return new Date(`${ymd.slice(0, 10)}T23:59:59.999Z`);
}

export async function GET(req: NextRequest) {
  try {
    const { companyId, error } = await requireCompany(req);
    if (error) return error;

    const { searchParams } = new URL(req.url);
    const rangeParam = searchParams.get('range') ?? 'year';

    const now = new Date();
    const todayYmd = now.toISOString().slice(0, 10);

    // Resolve company fiscal year + income/expense accounts first so Dashboard
    // uses the EXACT same active fiscal year as P&L, Trial Balance, and GST.
    const [company, expenseAccounts, incomeAccounts, latestJournal] = await Promise.all([
      db.company.findUnique({
        where: { id: companyId },
        select: { fiscalYearStart: true, firstFiscalYearEnd: true },
      }),
      db.chartOfAccount.findMany({ where: { companyId, type: 'expense', active: true }, select: { name: true, code: true } }),
      db.chartOfAccount.findMany({ where: { companyId, type: 'income', active: true }, select: { name: true, code: true } }),
      db.journalEntry.findFirst({
        where: { companyId },
        orderBy: { entryDate: 'desc' },
        select: { entryDate: true },
      }),
    ]);

    const ieCodes = [...incomeAccounts.map((a) => a.code), ...expenseAccounts.map((a) => a.code)];
    const latestIE = ieCodes.length > 0
      ? await db.journalEntry.findFirst({
          where: { companyId, lines: { some: { glAccountCode: { in: ieCodes } } } },
          orderBy: { entryDate: 'desc' },
          select: { entryDate: true },
        })
      : null;

    const anchor = anchorMonthDay(company?.fiscalYearStart ?? new Date(Date.UTC(now.getUTCFullYear(), 0, 1)));
    const firstYear = company?.fiscalYearStart
      ? firstFiscalYearOf(company.fiscalYearStart, company.firstFiscalYearEnd ?? null)
      : null;
    const activeFy = chooseDefaultFiscalYear({
      anchor,
      todayYmd,
      latestIncomeExpenseYmd: latestIE?.entryDate ? latestIE.entryDate.toISOString().slice(0, 10) : null,
      latestJournalYmd: latestJournal?.entryDate ? latestJournal.entryDate.toISOString().slice(0, 10) : null,
      firstYear,
    });

    // Calculate date ranges
    function getPeriodRange(r: string): {
      start: Date;
      end: Date;
      priorStart: Date;
      priorEnd: Date;
      startYmd: string;
      endYmd: string;
      label: string;
      fyBadge: string;
    } {
      const fyBadge = formatFiscalYearBadge(activeFy.start, activeFy.end, String(activeFy.labelYear));
      switch (r) {
        case 'month': {
          const y = now.getUTCFullYear();
          const m = now.getUTCMonth();
          const s = new Date(Date.UTC(y, m, 1));
          const e = new Date(Date.UTC(y, m, now.getUTCDate(), 23, 59, 59, 999));
          const ps = new Date(Date.UTC(y, m - 1, 1));
          const pe = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));
          const sYmd = s.toISOString().slice(0, 10);
          const eYmd = e.toISOString().slice(0, 10);
          return {
            start: s, end: e, priorStart: ps, priorEnd: pe,
            startYmd: sYmd, endYmd: eYmd,
            label: formatReportPeriod('period-range', eYmd, sYmd).replace(/^For the period /, ''),
            fyBadge,
          };
        }
        case 'quarter': {
          const y = now.getUTCFullYear();
          const q = Math.floor(now.getUTCMonth() / 3);
          const s = new Date(Date.UTC(y, q * 3, 1));
          const e = new Date(Date.UTC(y, now.getUTCMonth(), now.getUTCDate(), 23, 59, 59, 999));
          const priorQ = q - 1 >= 0 ? q - 1 : 3;
          const priorYear = q - 1 >= 0 ? y : y - 1;
          const ps = new Date(Date.UTC(priorYear, priorQ * 3, 1));
          const pe = new Date(Date.UTC(y, q * 3, 0, 23, 59, 59, 999));
          const sYmd = s.toISOString().slice(0, 10);
          const eYmd = e.toISOString().slice(0, 10);
          return {
            start: s, end: e, priorStart: ps, priorEnd: pe,
            startYmd: sYmd, endYmd: eYmd,
            label: formatReportPeriod('period-range', eYmd, sYmd).replace(/^For the period /, ''),
            fyBadge,
          };
        }
        default: {
          // Active fiscal year — matches P&L, Trial Balance, COA, and GST Return.
          const prior = priorFiscalYearRange(activeFy.start, activeFy.end, now);
          return {
            start: ymdToUtcStart(activeFy.start),
            end: ymdToUtcEnd(activeFy.end),
            priorStart: ymdToUtcStart(prior.start),
            priorEnd: ymdToUtcEnd(prior.end),
            startYmd: activeFy.start,
            endYmd: activeFy.end,
            label: `${fyBadge} (${formatReportPeriod('period-range', activeFy.end, activeFy.start).replace(/^For the period /, '')})`,
            fyBadge,
          };
        }
      }
    }

    const { start, end, priorStart, priorEnd, startYmd, endYmd, label: periodLabel, fyBadge } = getPeriodRange(rangeParam);
    const chartYear = Number(activeFy.start.slice(0, 4)) || now.getUTCFullYear();
    const yearStart = new Date(Date.UTC(chartYear, 0, 1));
    const yearEnd = new Date(Date.UTC(chartYear, 11, 31, 23, 59, 59, 999));

    // Fetch all data in parallel
    const [
      invoices,
      currentActivity,
      priorActivity,
      bankAccounts,
      recentJournalEntries,
      overdueInvoices,
      overdueCount,
      totalInvoiceCount,
      unpostedInPeriod,
    ] = await Promise.all([
      // Current period invoices
      db.invoice.findMany({
        where: { companyId, status: { not: 'void' }, issueDate: { gte: start, lte: endOfDay(end) } },
        select: { total: true, paidAmount: true, status: true, issueDate: true },
      }),
      // Period-scoped GL activity (same canonical source as Profit & Loss, COA, TB, GST)
      getGLActivity(companyId, { from: start, to: endOfDay(end) }),
      getGLActivity(companyId, { from: priorStart, to: endOfDay(priorEnd) }),
      // Bank accounts with unreconciled counts.
      // Definition (shared, lib/banking/counts.ts isUnreconciled):
      // reconciledAt IS NULL AND status != 'excluded'.
      db.financialAccount.findMany({
        where: { companyId, isActive: true },
        select: {
          id: true, name: true, currentBalance: true, kind: true, mask: true, glAccountCode: true,
          syncStatus: true,
          _count: { select: { transactions: { where: { reconciledAt: null, status: { not: 'excluded' } } } } },
        },
      }),
      // Recent journal entries
      db.journalEntry.findMany({
        where: { companyId },
        include: { lines: { select: { debit: true, credit: true, glAccountCode: true } } },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
      // Overdue invoices
      db.invoice.findMany({
        where: { companyId, status: { in: ['sent', 'overdue'] }, dueDate: { lt: now } },
        include: { customer: { select: { name: true, companyName: true } } },
        orderBy: { dueDate: 'asc' },
        take: 10,
      }),
      db.invoice.count({ where: { companyId, status: { in: ['sent', 'overdue'] }, dueDate: { lt: now } } }),
      db.invoice.count({ where: { companyId, status: { not: 'void' } } }),
      // Unposted bank rows in period (excluding transfers) — reported separately
      // as informational context, NEVER mixed into Accrual Posted GL Revenue/Expenses.
      db.transaction.findMany({
        where: { companyId, date: { gte: start, lte: endOfDay(end) }, status: { in: ['categorized', 'toreview'] } },
        select: { amount: true, category: { select: { type: true } } },
      }),
    ]);

    // Map GL account codes to income/expense for monthly journal-line aggregation
    const accountTypeByCode = new Map<string, 'income' | 'expense'>();
    for (const a of incomeAccounts) accountTypeByCode.set(a.code, 'income');
    for (const a of expenseAccounts) accountTypeByCode.set(a.code, 'expense');
    const trackedCodes = Array.from(accountTypeByCode.keys());

    // Fetch active-year posted income/expense journal lines + financial account balances in parallel
    const [yearJournalLines, financialAccountBalances] = await Promise.all([
      trackedCodes.length > 0
        ? db.journalLine.findMany({
            where: {
              glAccountCode: { in: trackedCodes },
              journalEntry: { companyId, entryDate: { gte: yearStart, lte: yearEnd } },
            },
            select: {
              glAccountCode: true,
              debit: true,
              credit: true,
              journalEntry: { select: { entryDate: true } },
            },
          })
        : Promise.resolve([]),
      getFinancialAccountBalances(companyId, bankAccounts),
    ]);

    // ─── KPIs: strictly Posted GL (Accrual) so Dashboard ties 100% to P&L, COA, TB, and GST ───
    const postedRevenue = incomeAccounts.reduce(
      (s, a) => s + normalBalance('income', currentActivity[a.code]),
      0
    );
    const postedExpenses = expenseAccounts.reduce(
      (s, a) => s + normalBalance('expense', currentActivity[a.code]),
      0
    );
    const currentRevenue = postedRevenue;
    const currentExpenses = postedExpenses;
    const netIncome = currentRevenue - currentExpenses;

    // Separate informational summary of unposted bank rows (excludes transfers)
    const unpostedMetrics = summarizeUnpostedTransactions(
      unpostedInPeriod.map((tx) => ({
        amount: Number(tx.amount),
        categoryType: tx.category?.type ?? null,
      }))
    );

    // Prior period KPIs for delta (same Posted GL formula)
    const priorRevenue = incomeAccounts.reduce(
      (s, a) => s + normalBalance('income', priorActivity[a.code]),
      0
    );
    const priorExpenses = expenseAccounts.reduce(
      (s, a) => s + normalBalance('expense', priorActivity[a.code]),
      0
    );
    const priorNetIncome = priorRevenue - priorExpenses;

    const revenueDelta = computePercentDelta(currentRevenue, priorRevenue);
    const expenseDelta = computePercentDelta(currentExpenses, priorExpenses);
    const incomeDelta = computePercentDelta(netIncome, priorNetIncome);

    const outstandingInvoices = invoices
      .filter(i => i.status === 'sent' || i.status === 'overdue')
      .reduce((s, i) => s + Number(i.total) - Number(i.paidAmount), 0);

    const totalCash = sumUniqueGlBalances(
      bankAccounts.filter(a => a.kind !== 'creditcard' && a.kind !== 'loan'),
      financialAccountBalances,
    );
    // Credit card GL balances are positive (liability, amount owed) — no sign
    // flip needed here or at display time.
    const totalCreditCardDebt = sumUniqueGlBalances(
      bankAccounts.filter(a => a.kind === 'creditcard'),
      financialAccountBalances,
    );

    // ─── Monthly Income vs Expenses (Posted GL only, UTC month labels) ───
    const glMetricRows: MonthlyGlMetricRow[] = [];
    for (const line of yearJournalLines) {
      const accountType = accountTypeByCode.get(line.glAccountCode);
      if (!accountType) continue;
      glMetricRows.push({
        entryDate: line.journalEntry.entryDate,
        accountType,
        debit: Number(line.debit),
        credit: Number(line.credit),
      });
    }
    const cashFlow = buildMonthlyIncomeExpenseSeries(chartYear, glMetricRows, []);

    // ─── Top Expenses (period-scoped GL activity) ───
    const topExpenses = expenseAccounts
      .map(e => ({
        category: e.name,
        amount: Math.round(normalBalance('expense', currentActivity[e.code]) * 100) / 100,
      }))
      .filter(e => e.amount > 0)
      .sort((a, b) => b.amount - a.amount)
      .slice(0, 5)
      .map(e => ({
        category: e.category,
        amount: e.amount,
        pct: currentExpenses > 0 ? Math.round((e.amount / currentExpenses) * 100) : 0,
      }));

    // ─── Invoices Needing Attention ───
    const invoicesAttention = overdueInvoices.map(inv => {
      const daysOverdue = Math.max(0, Math.floor((now.getTime() - new Date(inv.dueDate).getTime()) / 86400000));
      return {
        id: inv.id,
        customer: inv.customer?.companyName || inv.customer?.name || 'Unknown',
        total: Number(inv.total) - Number(inv.paidAmount),
        dueDate: inv.dueDate,
        status: (daysOverdue > 0 ? 'overdue' : 'pending') as 'overdue' | 'pending',
        daysOverdue,
      };
    });

    // ─── Recent Activity ───
    const recentActivity = recentJournalEntries.map(je => {
      const totalDebit = je.lines.reduce((s, l) => s + Number(l.debit), 0);
      const totalCredit = je.lines.reduce((s, l) => s + Number(l.credit), 0);
      const amount = totalDebit > 0 ? totalDebit : totalCredit;
      return {
        id: je.id,
        sourceType: je.sourceType,
        sourceId: je.sourceId,
        description: je.description,
        amount: Math.round(amount * 100) / 100,
        date: je.entryDate,
        createdAt: je.createdAt,
      };
    });

    const round2 = (n: number) => Math.round(n * 100) / 100;

    return NextResponse.json({
      data: {
        kpis: {
          totalRevenue: round2(currentRevenue),
          totalExpenses: round2(currentExpenses),
          netIncome: round2(netIncome),
          outstanding: round2(outstandingInvoices),
          totalCash: round2(totalCash),
          totalCreditCardDebt: round2(totalCreditCardDebt),
          revenueChange: revenueDelta,
          expenseChange: expenseDelta,
          incomeChange: incomeDelta,
          outstandingCount: overdueCount,
          invoiceCount: totalInvoiceCount,
        },
        unpostedSummary: {
          count: unpostedInPeriod.length,
          inflow: round2(unpostedMetrics.revenue),
          outflow: round2(unpostedMetrics.expenses),
        },
        cashFlow,
        topExpenses,
        invoicesAttention,
        bankAccounts: (() => {
          const sharedGlCounts = countAccountsByGlCode(bankAccounts);
          return bankAccounts.map(a => ({
            id: a.id,
            name: a.name,
            balance: financialAccountBalances[a.id] ?? 0,
            kind: a.kind,
            mask: a.mask,
            glAccountCode: a.glAccountCode ?? null,
            sharedGlCount: a.glAccountCode ? (sharedGlCounts[a.glAccountCode] ?? 1) : 1,
            syncStatus: a.syncStatus,
            unreconciledCount: a._count.transactions,
          }));
        })(),
        recentActivity,
        period: {
          range: rangeParam,
          start,
          end,
          startYmd,
          endYmd,
          label: periodLabel,
          fyBadge,
          basis: 'Accrual (Posted GL)',
        },
      },
    });
  } catch (error) {
    console.error('GET /api/dashboard error:', error);
    return NextResponse.json({ error: 'Failed to load dashboard' }, { status: 500 });
  }
}
