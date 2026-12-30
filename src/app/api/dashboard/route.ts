import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireCompany } from '@/lib/api-helpers';
import { getFinancialAccountBalances } from '@/lib/accounts';
import { getGLActivity, normalBalance, endOfDay } from '@/lib/reporting';
import {
  buildMonthlyIncomeExpenseSeries,
  computePercentDelta,
  summarizeUnpostedTransactions,
  type MonthlyGlMetricRow,
} from '@/lib/dashboard-metrics';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const { companyId, error } = await requireCompany(req);
    if (error) return error;

    const { searchParams } = new URL(req.url);
    const rangeParam = searchParams.get('range') ?? 'year';

    const now = new Date();

    // Calculate date ranges
    function getPeriodRange(r: string): { start: Date; end: Date; priorStart: Date; priorEnd: Date } {
      let start: Date, priorStart: Date, priorEnd: Date;
      const end = now;

      switch (r) {
        case 'month': {
          start = new Date(now.getFullYear(), now.getMonth(), 1);
          priorStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
          priorEnd = new Date(now.getFullYear(), now.getMonth(), 0);
          break;
        }
        case 'quarter': {
          const q = Math.floor(now.getMonth() / 3);
          start = new Date(now.getFullYear(), q * 3, 1);
          const priorQ = q - 1 >= 0 ? q - 1 : 3;
          const priorYear = q - 1 >= 0 ? now.getFullYear() : now.getFullYear() - 1;
          priorStart = new Date(priorYear, priorQ * 3, 1);
          priorEnd = new Date(now.getFullYear(), q * 3, 0);
          break;
        }
        default: { // year
          start = new Date(now.getFullYear(), 0, 1);
          priorStart = new Date(now.getFullYear() - 1, 0, 1);
          priorEnd = new Date(now.getFullYear() - 1, 11, 31);
        }
      }

      return { start, end, priorStart, priorEnd };
    }

    const { start, end, priorStart, priorEnd } = getPeriodRange(rangeParam);
    const yearStart = new Date(Date.UTC(now.getFullYear(), 0, 1));
    const yearEnd = new Date(Date.UTC(now.getFullYear(), 11, 31, 23, 59, 59, 999));

    // Fetch all data in parallel
    const [
      invoices,
      expenseAccounts,
      incomeAccounts,
      currentActivity,
      priorActivity,
      bankAccounts,
      recentJournalEntries,
      overdueInvoices,
      overdueCount,
      totalInvoiceCount,
      unpostedInPeriod,
      priorUnpostedInPeriod,
      yearUnpostedTransactions,
    ] = await Promise.all([
      // Current period invoices
      db.invoice.findMany({
        where: { companyId, status: { not: 'void' }, issueDate: { gte: start } },
        select: { total: true, paidAmount: true, status: true, issueDate: true },
      }),
      // COA expense accounts
      db.chartOfAccount.findMany({ where: { companyId, type: 'expense', active: true }, select: { name: true, code: true } }),
      // COA income accounts
      db.chartOfAccount.findMany({ where: { companyId, type: 'income', active: true }, select: { name: true, code: true } }),
      // Period-scoped GL activity (same canonical source as Profit & Loss)
      getGLActivity(companyId, { from: start, to: endOfDay(end) }),
      getGLActivity(companyId, { from: priorStart, to: endOfDay(priorEnd) }),
      // Bank accounts with unreconciled counts.
      // Definition (shared, lib/banking/counts.ts isUnreconciled):
      // reconciledAt IS NULL AND status != 'excluded'. NOTE: Post-to-GL
      // sets status='reconciled' (posted) WITHOUT setting reconciledAt, so
      // this count includes posted rows — it is a "to RECONCILE" count and
      // must never be labelled "to review" (review = status toreview/
      // transfer). Keep this Prisma filter in sync with counts.ts.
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
      // Unposted transactions in current period — includes categorized and toreview/transfer
      // so freshly imported bank rows surface before the user runs "Post to GL".
      db.transaction.findMany({
        where: { companyId, date: { gte: start, lte: endOfDay(end) }, status: { in: ['categorized', 'toreview', 'transfer'] } },
        select: { amount: true, category: { select: { type: true } } },
      }),
      // Unposted transactions in prior period (apples-to-apples delta)
      db.transaction.findMany({
        where: { companyId, date: { gte: priorStart, lte: endOfDay(priorEnd) }, status: { in: ['categorized', 'toreview', 'transfer'] } },
        select: { amount: true, category: { select: { type: true } } },
      }),
      // Unposted bank transactions across the calendar year for the monthly chart
      db.transaction.findMany({
        where: { companyId, date: { gte: yearStart, lte: yearEnd }, status: { in: ['categorized', 'toreview', 'transfer'] } },
        select: { amount: true, date: true, category: { select: { type: true } } },
        orderBy: { date: 'asc' },
      }),
    ]);

    // Map GL account codes to income/expense for monthly journal-line aggregation
    const accountTypeByCode = new Map<string, 'income' | 'expense'>();
    for (const a of incomeAccounts) accountTypeByCode.set(a.code, 'income');
    for (const a of expenseAccounts) accountTypeByCode.set(a.code, 'expense');
    const trackedCodes = Array.from(accountTypeByCode.keys());

    // Fetch calendar-year posted income/expense journal lines + financial account balances in parallel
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

    // ─── KPIs (period-scoped GL activity + unposted in-period bank rows) ───
    const postedRevenue = incomeAccounts.reduce(
      (s, a) => s + normalBalance('income', currentActivity[a.code]),
      0
    );
    const postedExpenses = expenseAccounts.reduce(
      (s, a) => s + normalBalance('expense', currentActivity[a.code]),
      0
    );
    const unpostedCurrent = summarizeUnpostedTransactions(
      unpostedInPeriod.map((tx) => ({
        amount: Number(tx.amount),
        categoryType: tx.category?.type ?? null,
      }))
    );

    const currentRevenue = postedRevenue + unpostedCurrent.revenue;
    const currentExpenses = postedExpenses + unpostedCurrent.expenses;
    const netIncome = currentRevenue - currentExpenses;

    // Prior period KPIs for delta (same GL + unposted formula)
    const priorPostedRevenue = incomeAccounts.reduce(
      (s, a) => s + normalBalance('income', priorActivity[a.code]),
      0
    );
    const priorPostedExpenses = expenseAccounts.reduce(
      (s, a) => s + normalBalance('expense', priorActivity[a.code]),
      0
    );
    const unpostedPrior = summarizeUnpostedTransactions(
      priorUnpostedInPeriod.map((tx) => ({
        amount: Number(tx.amount),
        categoryType: tx.category?.type ?? null,
      }))
    );
    const priorRevenue = priorPostedRevenue + unpostedPrior.revenue;
    const priorExpenses = priorPostedExpenses + unpostedPrior.expenses;
    const priorNetIncome = priorRevenue - priorExpenses;

    const revenueDelta = computePercentDelta(currentRevenue, priorRevenue);
    const expenseDelta = computePercentDelta(currentExpenses, priorExpenses);
    const incomeDelta = computePercentDelta(netIncome, priorNetIncome);

    const outstandingInvoices = invoices
      .filter(i => i.status === 'sent' || i.status === 'overdue')
      .reduce((s, i) => s + Number(i.total) - Number(i.paidAmount), 0);

    const totalCash = bankAccounts
      .filter(a => a.kind !== 'creditcard' && a.kind !== 'loan')
      .reduce((s, a) => s + (financialAccountBalances[a.id] ?? 0), 0);
    // Credit card GL balances are positive (liability, amount owed) — no sign
    // flip needed here or at display time.
    const totalCreditCardDebt = bankAccounts
      .filter(a => a.kind === 'creditcard')
      .reduce((s, a) => s + (financialAccountBalances[a.id] ?? 0), 0);

    // ─── Monthly Income vs Expenses (GL journal lines + unposted bank rows, UTC month labels) ───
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
    const cashFlow = buildMonthlyIncomeExpenseSeries(
      now.getFullYear(),
      glMetricRows,
      yearUnpostedTransactions.map((tx) => ({
        amount: Number(tx.amount),
        date: tx.date,
        categoryType: tx.category?.type ?? null,
      }))
    );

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
        cashFlow,
        topExpenses,
        invoicesAttention,
        bankAccounts: bankAccounts.map(a => ({
          id: a.id,
          name: a.name,
          balance: financialAccountBalances[a.id] ?? 0,
          kind: a.kind,
          mask: a.mask,
          syncStatus: a.syncStatus,
          unreconciledCount: a._count.transactions,
        })),
        recentActivity,
        period: {
          range: rangeParam,
          start,
          end,
        },
      },
    });
  } catch (error) {
    console.error('GET /api/dashboard error:', error);
    return NextResponse.json({ error: 'Failed to load dashboard' }, { status: 500 });
  }
}
