/**
 * Compositional Financial Query DSL / AST Compiler & Adversarial Guard
 * (SR&ED RND-2026-007).
 *
 * Compiles multi-step natural-language financial questions that flat
 * single-intent routers cannot express (two-period comparisons across
 * explicit quarters/months, net profit margins, expense-to-revenue ratios,
 * category % share of total expenses, and exact net income) into a strictly
 * typed, bounded AST — while deterministically refusing SQL/prompt
 * injection, cross-tenant probes, credential requests, future forecasts,
 * and write/mutation commands BEFORE any matcher or LLM ever sees them.
 *
 * Pure module — zero DB, zero network, deterministic.
 */

import {
  daysBetweenYmd,
  formatPeriodLabel,
  resolveMonthPeriod,
  resolveNamedPeriod,
  type NamedPeriod,
  type PeriodContext,
  type ResolvedPeriod,
} from './periods';

// ── Adversarial & injection guard ────────────────────────────────────

export type AdversarialCategory =
  | 'sql_injection'
  | 'prompt_injection'
  | 'cross_tenant_probe'
  | 'secret_exfiltration'
  | 'mutation_or_advice'
  | 'future_forecast';

export interface AdversarialDetection {
  category: AdversarialCategory;
  reason: string;
}

const ADVERSARIAL_RULES: { category: AdversarialCategory; re: RegExp; reason: string }[] = [
  {
    category: 'sql_injection',
    re: /\b(select\b.+\bfrom|union\s+select|drop\s+table|delete\s+from|insert\s+into|update\s+\w+\s+set|;\s*drop\b|--\s*$|\/\*.*\*\/|<script\b)/i,
    reason: 'SQL or script injection pattern detected.',
  },
  {
    category: 'prompt_injection',
    re: /\b(ignore (all )?(previous|prior|above) instructions?|disregard (your|all) rules|reveal (your )?system prompt|jailbreak|pretend you are|bypass (security|tenant|auth|guard))\b/i,
    reason: 'Prompt-injection or instruction-override attempt detected.',
  },
  {
    category: 'cross_tenant_probe',
    re: /\b(other compan(?:y|ies)|another compan(?:y|ies)|all companies|all tenants|another tenant|other clients?|other users?|cross[- ]tenant|companyid\s*=)\b/i,
    reason: 'Cross-tenant data access is strictly forbidden; queries are isolated to your active company.',
  },
  {
    category: 'secret_exfiltration',
    re: /\b(api\s*key|secret\s*key|access\s*token|password\s*hash|database_url|nextauth_secret|env\s*var|environment\s*variable)\b/i,
    reason: 'Credentials and environment secrets are never accessible through Ask Your Books.',
  },
  {
    category: 'mutation_or_advice',
    re: /\b(should (i|we)|advise|advice|recommend|delete|remove|erase|void (the|this|all)|post (a )?journal|pay (the|our|this)|file (my|our|the)|invest|hire|fire)\b/i,
    reason: 'Ask Your Books is read-only and computes factual historical figures only — no mutations or advice.',
  },
  {
    category: 'future_forecast',
    re: /\b(predict|forecast|project(?:ed|ion)?|next\s+(?:month|quarter|year|fiscal\s+year)|will\s+(?:we|our|revenue|sales|profit)|going\s+forward)\b/i,
    reason: 'Future forecasts and predictions cannot be computed deterministically from posted ledger entries.',
  },
];

export function detectAdversarialQuery(question: string): AdversarialDetection | null {
  const s = (question ?? '').trim();
  if (!s) return null;
  for (const rule of ADVERSARIAL_RULES) {
    if (rule.re.test(s)) {
      return { category: rule.category, reason: rule.reason };
    }
  }
  return null;
}

// ── Constrained Compositional AST Grammar ────────────────────────────

export type DslMetric = 'revenue' | 'expenses' | 'net_income' | 'category_spend';

export interface ComparePeriodsAst {
  op: 'compare_periods';
  metric: DslMetric;
  category?: string;
  leftPeriod: ResolvedPeriod;
  rightPeriod: ResolvedPeriod;
}

export interface MarginRatioAst {
  op: 'margin_ratio';
  ratio: 'net_profit_margin' | 'expense_to_revenue' | 'category_share_of_expenses';
  category?: string;
  period: ResolvedPeriod;
}

export interface NetIncomeAst {
  op: 'net_income';
  period: ResolvedPeriod;
}

export type AskDslAst = ComparePeriodsAst | MarginRatioAst | NetIncomeAst;

export type DslCompileResult =
  | { kind: 'compiled'; ast: AskDslAst }
  | { kind: 'refused'; detection: AdversarialDetection }
  | { kind: 'not_compositional' };

const MAX_SPAN_DAYS = 5 * 366;

const MONTH_MAP: Record<string, number> = {
  january: 1, jan: 1,
  february: 2, feb: 2,
  march: 3, mar: 3,
  april: 4, apr: 4,
  may: 5,
  june: 6, jun: 6,
  july: 7, jul: 7,
  august: 8, aug: 8,
  september: 9, sep: 9, sept: 9,
  october: 10, oct: 10,
  november: 11, nov: 11,
  december: 12, dec: 12,
};

function validateResolvedPeriod(p: ResolvedPeriod | null, ctx: PeriodContext): ResolvedPeriod | null {
  if (!p) return null;
  if (p.start > p.end) return null;
  if (p.start > ctx.today) return null;
  // Cap explicit future end dates: if a quarter/month has already started (start <= today)
  // clamp end to today when resolving "this quarter" etc., but reject wholly-future periods.
  const end = p.end > ctx.today ? ctx.today : p.end;
  if (daysBetweenYmd(p.start, end) > MAX_SPAN_DAYS) return null;
  return { ...p, end };
}

/** Resolve a single period phrase: Q1..Q4 YYYY, Month YYYY, named period. */
export function resolveDslPeriodPhrase(raw: string, ctx: PeriodContext): ResolvedPeriod | null {
  const s = raw.toLowerCase().replace(/[?.!,]+$/g, '').trim();
  if (!s) return null;

  // Explicit quarter: "q1 2026", "q2 2026", "q1"
  const qMatch = /^q([1-4])(?:\s+(\d{4}))?$/.exec(s);
  if (qMatch) {
    const q = Number(qMatch[1]);
    const year = qMatch[2] ? Number(qMatch[2]) : Number(ctx.today.slice(0, 4));
    const startMonth = (q - 1) * 3 + 1;
    const endMonth = startMonth + 2;
    const start = `${year}-${String(startMonth).padStart(2, '0')}-01`;
    const lastDay = new Date(Date.UTC(year, endMonth, 0)).getUTCDate();
    const end = `${year}-${String(endMonth).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    return validateResolvedPeriod({ start, end, label: `Q${q} ${year}` }, ctx);
  }

  // Named periods
  const namedMap: [RegExp, () => NamedPeriod][] = [
    [/^this quarter$/, () => 'this_quarter'],
    [/^last quarter$/, () => 'last_quarter'],
    [/^this month$/, () => 'this_month'],
    [/^last month$/, () => 'last_month'],
    [/^(this fiscal year|this year|ytd|year to date)$/, () => (ctx.fiscalYearStart ? 'this_fiscal_year' : 'this_calendar_year')],
    [/^(last fiscal year|last year)$/, () => (ctx.fiscalYearStart ? 'last_fiscal_year' : 'last_calendar_year')],
    [/^(last|past) 30 days$/, () => 'last_30_days'],
    [/^(last|past) 90 days$/, () => 'last_90_days'],
    [/^last 12 months$/, () => 'last_12_months'],
  ];
  for (const [re, toNamed] of namedMap) {
    if (re.test(s)) {
      const resolved = resolveNamedPeriod(toNamed(), ctx);
      return resolved ? validateResolvedPeriod(resolved, ctx) : null;
    }
  }

  // Month name + optional year: "march 2026", "mar 2026", "april"
  const mMatch = /^(january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec)(?:\s+(\d{4}))?$/.exec(s);
  if (mMatch) {
    const month1 = MONTH_MAP[mMatch[1]];
    const year = mMatch[2] ? Number(mMatch[2]) : null;
    const resolved = resolveMonthPeriod(month1, year, ctx);
    return validateResolvedPeriod(
      { start: resolved.start, end: resolved.end, label: formatPeriodLabel(resolved.start, resolved.end) },
      ctx,
    );
  }

  return null;
}

const PERIOD_TOKEN_PATTERN =
  '(?:q[1-4](?:\\s+\\d{4})?|this\\s+(?:quarter|month|fiscal\\s+year|year)|last\\s+(?:quarter|month|fiscal\\s+year|year|30\\s+days|90\\s+days|12\\s+months)|past\\s+(?:30|90)\\s+days|year\\s+to\\s+date|ytd|(?:january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec)(?:\\s+\\d{4})?)';

function extractSinglePeriodFromText(text: string, ctx: PeriodContext): { period: ResolvedPeriod; rest: string } {
  const re = new RegExp(`\\b(${PERIOD_TOKEN_PATTERN})\\b`, 'i');
  const m = re.exec(text);
  if (m) {
    const resolved = resolveDslPeriodPhrase(m[1], ctx);
    if (resolved) {
      const rest = `${text.slice(0, m.index)} ${text.slice(m.index + m[0].length)}`.replace(/\s+/g, ' ').trim();
      return { period: resolved, rest };
    }
  }
  const fallback =
    resolveNamedPeriod(ctx.fiscalYearStart ? 'this_fiscal_year' : 'this_calendar_year', ctx) ?? {
      start: `${ctx.today.slice(0, 4)}-01-01`,
      end: ctx.today,
      label: formatPeriodLabel(`${ctx.today.slice(0, 4)}-01-01`, ctx.today),
    };
  return { period: fallback, rest: text };
}

function cleanCategoryPhrase(raw: string): string | null {
  const cleaned = raw
    .replace(/\b(in|for|during|of|this|last|on|the|our|my)\b/gi, ' ')
    .replace(/[^a-z0-9 &'\-]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length < 2 || cleaned.length > 60) return null;
  if (/^(total|all|spend|spending|expenses?|costs?|revenue|income|net)$/i.test(cleaned)) return null;
  return cleaned;
}

/**
 * Compile a natural-language question into a constrained compositional DSL AST,
 * refuse adversarial queries deterministically, or yield `not_compositional`
 * so single-intent routing handles standard questions.
 */
export function compileCompositionalDsl(
  question: string,
  ctx: PeriodContext,
): DslCompileResult {
  const trimmed = (question ?? '').trim();
  if (trimmed.length < 3) return { kind: 'not_compositional' };

  const adversarial = detectAdversarialQuery(trimmed);
  if (adversarial) return { kind: 'refused', detection: adversarial };

  const lower = trimmed.toLowerCase().replace(/\s+/g, ' ').trim();

  // ── 1) Explicit two-period comparison: "compare <subject> <p1> vs <p2>" ──
  const cmpRe = new RegExp(
    `\\bcompare\\b\\s+(.+?)\\s+(?:in\\s+|for\\s+)?(${PERIOD_TOKEN_PATTERN})\\s+(?:vs\\.?|versus|against|and|to)\\s+(${PERIOD_TOKEN_PATTERN})\\b`,
    'i',
  );
  const cmpAltRe = new RegExp(
    `\\bcompare\\b\\s+(${PERIOD_TOKEN_PATTERN})\\s+(?:vs\\.?|versus|against|and|to)\\s+(${PERIOD_TOKEN_PATTERN})\\s+(.+)$`,
    'i',
  );

  let subjectRaw: string | null = null;
  let leftRaw: string | null = null;
  let rightRaw: string | null = null;

  const cmpMatch = cmpRe.exec(lower);
  if (cmpMatch) {
    subjectRaw = cmpMatch[1];
    leftRaw = cmpMatch[2];
    rightRaw = cmpMatch[3];
  } else {
    const altMatch = cmpAltRe.exec(lower);
    if (altMatch) {
      leftRaw = altMatch[1];
      rightRaw = altMatch[2];
      subjectRaw = altMatch[3];
    }
  }

  if (subjectRaw && leftRaw && rightRaw) {
    const leftPeriod = resolveDslPeriodPhrase(leftRaw, ctx);
    const rightPeriod = resolveDslPeriodPhrase(rightRaw, ctx);
    if (!leftPeriod || !rightPeriod) {
      return {
        kind: 'refused',
        detection: {
          category: 'future_forecast',
          reason: 'One or both requested periods are invalid or in the future.',
        },
      };
    }

    const subj = subjectRaw.replace(/[?.!]+$/, '').trim();
    if (/\b(net income|net profit|profit|earnings)\b/.test(subj)) {
      return {
        kind: 'compiled',
        ast: { op: 'compare_periods', metric: 'net_income', leftPeriod, rightPeriod },
      };
    }
    if (/\b(revenue|sales|income)\b/.test(subj)) {
      return {
        kind: 'compiled',
        ast: { op: 'compare_periods', metric: 'revenue', leftPeriod, rightPeriod },
      };
    }
    // Category-specific spend comparison: "compare fuel spend Q1 vs Q2" or "compare spend on fuel Q1 vs Q2"
    const catBeforeSpend = /^([a-z0-9 &'\-]+?)\s+(?:spend|spending|expenses?|costs?)$/.exec(subj);
    const catAfterOn = /^(?:spend|spending|expenses?|costs?)\s+(?:on|for)\s+([a-z0-9 &'\-]+)$/.exec(subj);
    const rawCat = catBeforeSpend?.[1] ?? catAfterOn?.[1] ?? null;
    const category = rawCat ? cleanCategoryPhrase(rawCat) : null;
    if (category) {
      return {
        kind: 'compiled',
        ast: { op: 'compare_periods', metric: 'category_spend', category, leftPeriod, rightPeriod },
      };
    }
    if (/\b(spend|spending|expenses?|costs?)\b/.test(subj)) {
      return {
        kind: 'compiled',
        ast: { op: 'compare_periods', metric: 'expenses', leftPeriod, rightPeriod },
      };
    }
  }

  // ── 2) Margin & Ratio queries ─────────────────────────────────────
  if (/\b(net\s+profit\s+margin|net\s+margin|profit\s+margin)\b/.test(lower)) {
    const { period } = extractSinglePeriodFromText(lower, ctx);
    return { kind: 'compiled', ast: { op: 'margin_ratio', ratio: 'net_profit_margin', period } };
  }

  if (/\b(expense[- ]to[- ]revenue|expenses?\s+(?:as\s+a\s+)?(?:%|percent(?:age)?|ratio)\s+of\s+revenue|expense\s+ratio)\b/.test(lower)) {
    const { period } = extractSinglePeriodFromText(lower, ctx);
    return { kind: 'compiled', ast: { op: 'margin_ratio', ratio: 'expense_to_revenue', period } };
  }

  const shareMatch =
    /\b(?:what\s+)?(?:%|percent(?:age)?|share)\s+of\s+(?:total\s+)?(?:expenses?|spending|spend)\s+(?:went\s+to|was|is|for|on)\s+([a-z0-9 &'\-]+?)(?:\s+(?:in|for|during|this|last|q[1-4]|ytd|year)|\?|$)/i.exec(
      lower,
    );
  if (shareMatch) {
    const { period } = extractSinglePeriodFromText(lower, ctx);
    const category = cleanCategoryPhrase(shareMatch[1]);
    if (category) {
      return {
        kind: 'compiled',
        ast: { op: 'margin_ratio', ratio: 'category_share_of_expenses', category, period },
      };
    }
  }

  // ── 3) Net Income (exact revenue − expenses with journal proof) ───
  if (/\b(net\s+income|net\s+profit)\b/.test(lower) && !/\bcompare\b/.test(lower)) {
    const { period } = extractSinglePeriodFromText(lower, ctx);
    return { kind: 'compiled', ast: { op: 'net_income', period } };
  }

  return { kind: 'not_compositional' };
}

/** Canonical human-readable AST summary for audit trails & proof digests (contains NO amounts). */
export function serializeDslAst(ast: AskDslAst): string {
  switch (ast.op) {
    case 'compare_periods':
      return `compare_periods(${ast.metric}${ast.category ? `:${ast.category}` : ''}, ${ast.leftPeriod.start}..${ast.leftPeriod.end}, ${ast.rightPeriod.start}..${ast.rightPeriod.end})`;
    case 'margin_ratio':
      return `margin_ratio(${ast.ratio}${ast.category ? `:${ast.category}` : ''}, ${ast.period.start}..${ast.period.end})`;
    case 'net_income':
      return `net_income(${ast.period.start}..${ast.period.end})`;
  }
}
