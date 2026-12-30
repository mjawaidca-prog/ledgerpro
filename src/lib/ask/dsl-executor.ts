/**
 * Deterministic Compositional DSL Executor with Row-Level Journal Citation
 * Proofs (SR&ED RND-2026-007).
 *
 * Executes any compiled `AskDslAst` strictly scoped to `companyId` over
 * posted GL journal lines, computing exact normal-balance sums and emitting
 * a cryptographic-style deterministic FNV-1a proof digest alongside
 * clickable `/journal/[id]` citations so an accountant can independently
 * verify every penny of the headline figure.
 */

import { db } from '@/lib/db';
import { endOfDay, parseLocalDate } from '@/lib/reporting';
import { N } from '@/lib/fx-format';
import { fnv1a } from '@/lib/health/engine';
import { serializeDslAst, type AskDslAst } from './dsl';
import type { AskAnswer, AskContext } from './executors';
import type { ResolvedPeriod } from './periods';

export interface JournalCitation {
  entryId: string;
  date: string; // YYYY-MM-DD
  accountCode: string;
  accountName: string;
  description: string;
  signedAmount: number;
  href: string;
}

export interface ExecutionProof {
  astSummary: string;
  formula: string;
  tenantScoped: true;
  journalLinesScanned: number;
  citedEntries: JournalCitation[];
  proofDigest: string;
}

export interface DslJournalLineRow {
  entryId: string;
  entryDate: string; // YYYY-MM-DD
  entryDescription: string;
  accountCode: string;
  accountName: string;
  accountType: 'income' | 'expense';
  debit: number;
  credit: number;
}

export interface DslExecutorDeps {
  loadPeriodLines: (
    companyId: string,
    period: ResolvedPeriod,
  ) => Promise<DslJournalLineRow[]>;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export async function defaultLoadPeriodLines(
  companyId: string,
  period: ResolvedPeriod,
): Promise<DslJournalLineRow[]> {
  const accounts = await db.chartOfAccount.findMany({
    where: { companyId, type: { in: ['income', 'expense'] }, active: true },
    select: { code: true, name: true, type: true },
  });
  const byCode = new Map(accounts.map((a) => [a.code, a]));
  const codes = [...byCode.keys()];
  if (codes.length === 0) return [];

  const from = parseLocalDate(period.start);
  const to = endOfDay(parseLocalDate(period.end));

  const lines = await db.journalLine.findMany({
    where: {
      glAccountCode: { in: codes },
      journalEntry: { companyId, entryDate: { gte: from, lte: to } },
    },
    select: {
      glAccountCode: true,
      debit: true,
      credit: true,
      journalEntry: { select: { id: true, entryDate: true, description: true } },
    },
    orderBy: { journalEntry: { entryDate: 'desc' } },
  });

  const out: DslJournalLineRow[] = [];
  for (const l of lines) {
    const acct = byCode.get(l.glAccountCode);
    if (!acct || (acct.type !== 'income' && acct.type !== 'expense')) continue;
    out.push({
      entryId: l.journalEntry.id,
      entryDate: l.journalEntry.entryDate.toISOString().slice(0, 10),
      entryDescription: l.journalEntry.description,
      accountCode: acct.code,
      accountName: acct.name,
      accountType: acct.type,
      debit: Number(l.debit),
      credit: Number(l.credit),
    });
  }
  return out;
}

export const defaultDslExecutorDeps: DslExecutorDeps = {
  loadPeriodLines: defaultLoadPeriodLines,
};

function normalAmount(line: DslJournalLineRow): number {
  return line.accountType === 'income' ? line.credit - line.debit : line.debit - line.credit;
}

function matchesCategory(accountName: string, category: string): boolean {
  const hay = accountName.toLowerCase();
  const tokens = category.toLowerCase().split(/\s+/).filter((t) => t.length >= 2);
  return tokens.length > 0 && tokens.every((t) => hay.includes(t));
}

function buildCitations(lines: readonly DslJournalLineRow[], cap = 8): JournalCitation[] {
  return [...lines]
    .map((l) => ({
      entryId: l.entryId,
      date: l.entryDate,
      accountCode: l.accountCode,
      accountName: l.accountName,
      description: l.entryDescription,
      signedAmount: round2(normalAmount(l)),
      href: `/journal/${l.entryId}`,
    }))
    .filter((c) => c.signedAmount !== 0)
    .sort((a, b) => Math.abs(b.signedAmount) - Math.abs(a.signedAmount))
    .slice(0, cap);
}

export function computeProofDigest(
  companyId: string,
  astSummary: string,
  formula: string,
  citations: readonly JournalCitation[],
): string {
  const payload = [
    companyId,
    astSummary,
    formula,
    ...citations.map((c) => `${c.entryId}:${c.accountCode}:${c.signedAmount.toFixed(2)}`),
  ].join('|');
  return `proof:${fnv1a(payload)}`;
}

function summarizeLines(lines: readonly DslJournalLineRow[]) {
  let revenue = 0;
  let expenses = 0;
  for (const l of lines) {
    if (l.accountType === 'income') revenue += normalAmount(l);
    else expenses += normalAmount(l);
  }
  revenue = round2(revenue);
  expenses = round2(expenses);
  const netIncome = round2(revenue - expenses);
  return { revenue, expenses, netIncome };
}

export async function executeDslAst(
  ast: AskDslAst,
  ctx: AskContext,
  deps: DslExecutorDeps = defaultDslExecutorDeps,
): Promise<AskAnswer> {
  const astSummary = serializeDslAst(ast);

  if (ast.op === 'net_income') {
    const lines = await deps.loadPeriodLines(ctx.companyId, ast.period);
    const { revenue, expenses, netIncome } = summarizeLines(lines);
    const cited = buildCitations(lines);
    const formula = `Net Income (${ast.period.label}) = Revenue ${N(revenue)} − Expenses ${N(expenses)} = ${N(netIncome)}`;
    const proof: ExecutionProof = {
      astSummary,
      formula,
      tenantScoped: true,
      journalLinesScanned: lines.length,
      citedEntries: cited,
      proofDigest: computeProofDigest(ctx.companyId, astSummary, formula, cited),
    };

    return {
      intentId: 'dsl:net_income',
      title: 'Net income',
      headline: `Net income for ${ast.period.label} was ${N(netIncome)} (${N(revenue)} revenue minus ${N(expenses)} expenses).`,
      figures: [
        { label: 'Net income', amount: netIncome },
        { label: 'Revenue', amount: revenue },
        { label: 'Expenses', amount: expenses },
      ],
      rows: cited.map((c) => ({
        label: `${c.accountCode} · ${c.accountName}`,
        detail: `${c.date} — ${c.description}`,
        amount: c.signedAmount,
      })),
      workings: `${formula}. Scanned ${lines.length} posted GL line(s) for ${ast.period.start} to ${ast.period.end}.`,
      sourceReport: {
        label: 'Profit & Loss',
        href: `/reports/profit-loss?start=${ast.period.start}&end=${ast.period.end}`,
      },
      proof,
    };
  }

  if (ast.op === 'margin_ratio') {
    const lines = await deps.loadPeriodLines(ctx.companyId, ast.period);
    const { revenue, expenses, netIncome } = summarizeLines(lines);

    if (ast.ratio === 'net_profit_margin') {
      const marginPct = revenue > 0 ? round2((netIncome / revenue) * 100) : 0;
      const cited = buildCitations(lines);
      const formula =
        revenue > 0
          ? `Net Profit Margin = (${N(revenue)} − ${N(expenses)}) / ${N(revenue)} = ${marginPct.toFixed(2)}%`
          : `Net Profit Margin = N/A (Revenue = ${N(0)})`;
      const proof: ExecutionProof = {
        astSummary,
        formula,
        tenantScoped: true,
        journalLinesScanned: lines.length,
        citedEntries: cited,
        proofDigest: computeProofDigest(ctx.companyId, astSummary, formula, cited),
      };

      return {
        intentId: 'dsl:margin_ratio',
        title: 'Net profit margin',
        headline:
          revenue > 0
            ? `Net profit margin for ${ast.period.label} was ${marginPct.toFixed(2)}% (${N(netIncome)} on ${N(revenue)} revenue).`
            : `Net profit margin for ${ast.period.label} cannot be computed because posted revenue was ${N(0)}.`,
        figures: [
          { label: 'Net income', amount: netIncome },
          { label: 'Revenue', amount: revenue },
          { label: 'Expenses', amount: expenses },
        ],
        rows: cited.map((c) => ({
          label: `${c.accountCode} · ${c.accountName}`,
          detail: `${c.date} — ${c.description}`,
          amount: c.signedAmount,
        })),
        workings: `${formula}. Scanned ${lines.length} posted GL line(s) for ${ast.period.start} to ${ast.period.end}.`,
        sourceReport: {
          label: 'Profit & Loss',
          href: `/reports/profit-loss?start=${ast.period.start}&end=${ast.period.end}`,
        },
        proof,
      };
    }

    if (ast.ratio === 'expense_to_revenue') {
      const ratioPct = revenue > 0 ? round2((expenses / revenue) * 100) : 0;
      const cited = buildCitations(lines);
      const formula =
        revenue > 0
          ? `Expense-to-Revenue Ratio = ${N(expenses)} / ${N(revenue)} = ${ratioPct.toFixed(2)}%`
          : `Expense-to-Revenue Ratio = N/A (Revenue = ${N(0)})`;
      const proof: ExecutionProof = {
        astSummary,
        formula,
        tenantScoped: true,
        journalLinesScanned: lines.length,
        citedEntries: cited,
        proofDigest: computeProofDigest(ctx.companyId, astSummary, formula, cited),
      };

      return {
        intentId: 'dsl:margin_ratio',
        title: 'Expense-to-revenue ratio',
        headline:
          revenue > 0
            ? `Expenses were ${ratioPct.toFixed(2)}% of revenue in ${ast.period.label} (${N(expenses)} vs ${N(revenue)}).`
            : `Expense-to-revenue ratio for ${ast.period.label} cannot be computed because posted revenue was ${N(0)}.`,
        figures: [
          { label: 'Expenses', amount: expenses },
          { label: 'Revenue', amount: revenue },
        ],
        rows: cited.map((c) => ({
          label: `${c.accountCode} · ${c.accountName}`,
          detail: `${c.date} — ${c.description}`,
          amount: c.signedAmount,
        })),
        workings: `${formula}. Scanned ${lines.length} posted GL line(s).`,
        sourceReport: {
          label: 'Profit & Loss',
          href: `/reports/profit-loss?start=${ast.period.start}&end=${ast.period.end}`,
        },
        proof,
      };
    }

    // category_share_of_expenses
    const cat = ast.category ?? '';
    const expenseLines = lines.filter((l) => l.accountType === 'expense');
    const matchedLines = expenseLines.filter((l) => matchesCategory(l.accountName, cat));
    const catTotal = round2(matchedLines.reduce((s, l) => s + normalAmount(l), 0));
    const sharePct = expenses > 0 ? round2((catTotal / expenses) * 100) : 0;
    const cited = buildCitations(matchedLines.length > 0 ? matchedLines : expenseLines);
    const formula =
      expenses > 0
        ? `Share("${cat}") = ${N(catTotal)} / ${N(expenses)} = ${sharePct.toFixed(2)}%`
        : `Share("${cat}") = 0.00% (Total Expenses = ${N(0)})`;
    const proof: ExecutionProof = {
      astSummary,
      formula,
      tenantScoped: true,
      journalLinesScanned: expenseLines.length,
      citedEntries: cited,
      proofDigest: computeProofDigest(ctx.companyId, astSummary, formula, cited),
    };

    return {
      intentId: 'dsl:margin_ratio',
      title: `Expense share — ${cat}`,
      headline: `${cat} accounted for ${sharePct.toFixed(2)}% of total expenses in ${ast.period.label} (${N(catTotal)} of ${N(expenses)}).`,
      figures: [
        { label: `${cat} spend`, amount: catTotal },
        { label: 'Total expenses', amount: expenses },
      ],
      rows: cited.map((c) => ({
        label: `${c.accountCode} · ${c.accountName}`,
        detail: `${c.date} — ${c.description}`,
        amount: c.signedAmount,
      })),
      workings: `${formula}. Scanned ${expenseLines.length} posted expense GL line(s).`,
      sourceReport: {
        label: 'Profit & Loss',
        href: `/reports/profit-loss?start=${ast.period.start}&end=${ast.period.end}`,
      },
      proof,
    };
  }

  // compare_periods
  const [leftLines, rightLines] = await Promise.all([
    deps.loadPeriodLines(ctx.companyId, ast.leftPeriod),
    deps.loadPeriodLines(ctx.companyId, ast.rightPeriod),
  ]);

  const extractValue = (lines: readonly DslJournalLineRow[]): { value: number; relevant: DslJournalLineRow[] } => {
    if (ast.metric === 'revenue') {
      const rel = lines.filter((l) => l.accountType === 'income');
      return { value: round2(rel.reduce((s, l) => s + normalAmount(l), 0)), relevant: rel };
    }
    if (ast.metric === 'expenses') {
      const rel = lines.filter((l) => l.accountType === 'expense');
      return { value: round2(rel.reduce((s, l) => s + normalAmount(l), 0)), relevant: rel };
    }
    if (ast.metric === 'category_spend') {
      const cat = ast.category ?? '';
      const rel = lines.filter((l) => l.accountType === 'expense' && matchesCategory(l.accountName, cat));
      return { value: round2(rel.reduce((s, l) => s + normalAmount(l), 0)), relevant: rel };
    }
    const summary = summarizeLines(lines);
    return { value: summary.netIncome, relevant: [...lines] };
  };

  const left = extractValue(leftLines);
  const right = extractValue(rightLines);
  const delta = round2(left.value - right.value);
  const deltaPct = right.value !== 0 ? round2((delta / Math.abs(right.value)) * 100) : null;
  const labelName =
    ast.metric === 'category_spend'
      ? `${ast.category} spend`
      : ast.metric === 'net_income'
        ? 'Net income'
        : ast.metric === 'revenue'
          ? 'Revenue'
          : 'Expenses';

  const cited = buildCitations([...left.relevant, ...right.relevant]);
  const formula = `Delta(${labelName}) = ${ast.leftPeriod.label} (${N(left.value)}) − ${ast.rightPeriod.label} (${N(right.value)}) = ${delta >= 0 ? '+' : ''}${N(delta)}${deltaPct !== null ? ` (${deltaPct >= 0 ? '+' : ''}${deltaPct.toFixed(1)}%)` : ''}`;
  const proof: ExecutionProof = {
    astSummary,
    formula,
    tenantScoped: true,
    journalLinesScanned: leftLines.length + rightLines.length,
    citedEntries: cited,
    proofDigest: computeProofDigest(ctx.companyId, astSummary, formula, cited),
  };

  return {
    intentId: 'dsl:compare_periods',
    title: `${labelName} comparison`,
    headline: `${labelName} was ${N(left.value)} in ${ast.leftPeriod.label} vs ${N(right.value)} in ${ast.rightPeriod.label} (${delta >= 0 ? '+' : ''}${N(delta)}${deltaPct !== null ? `, ${deltaPct >= 0 ? '+' : ''}${deltaPct.toFixed(1)}%` : ''}).`,
    figures: [
      { label: ast.leftPeriod.label, amount: left.value },
      { label: ast.rightPeriod.label, amount: right.value },
      { label: 'Change', amount: delta },
    ],
    rows: cited.map((c) => ({
      label: `${c.accountCode} · ${c.accountName}`,
      detail: `${c.date} — ${c.description}`,
      amount: c.signedAmount,
    })),
    workings: `${formula}. Scanned ${leftLines.length + rightLines.length} posted GL line(s) across both periods.`,
    sourceReport: {
      label: 'Profit & Loss',
      href: `/reports/profit-loss?start=${ast.leftPeriod.start}&end=${ast.leftPeriod.end}`,
    },
    proof,
  };
}
