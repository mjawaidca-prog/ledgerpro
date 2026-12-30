/**
 * Zero-network synthetic benchmark harness for LedgerPro's layered
 * categorization engine (`src/lib/ai/categorization.ts`) and GIFI
 * pattern-learning engine (`src/lib/gifi-learning.ts`).
 *
 * Uses purely synthetic fixtures (no database, no OpenAI calls, no client
 * data) to measure layer precedence, precision on non-abstained predictions,
 * abstention safety on noisy/ambiguous payees, bulk-eligibility gates, and
 * per-row throughput for R&D / SR&ED tracking.
 *
 * Usage:
 *   npx tsx scripts/bench-categorization.ts
 */

import { performance } from 'node:perf_hooks';
import {
  buildPayeeMemory,
  computeSuggestion,
  isBulkEligible,
  type AccountLite,
  type MemoryHistoryRow,
  type SuggestionContext,
  type SuggestionRow,
  type SuggestionSource,
} from '../src/lib/ai/categorization';
import { payeeKeyFor } from '../src/lib/ai/payee-normalize';
import type { BankRuleLike } from '../src/lib/banking/rules';
import type { CategorizationRuleRecord } from '../src/lib/banking/categorization-apply';
import { buildGifiLearningContext, gifiNamePatterns } from '../src/lib/gifi-learning';
import { computeCalibrationMetrics, type CalibrationSample } from '../src/lib/ai/calibration';

const ACCOUNTS: AccountLite[] = [
  { id: 'acc-fuel', code: '6410', name: 'Vehicle Fuel', type: 'expense' },
  { id: 'acc-soft', code: '6320', name: 'Software & Subscriptions', type: 'expense' },
  { id: 'acc-util', code: '6210', name: 'Utilities & Telecom', type: 'expense' },
  { id: 'acc-off', code: '6100', name: 'Office Supplies', type: 'expense' },
  { id: 'acc-meals', code: '6510', name: 'Meals & Entertainment', type: 'expense' },
  { id: 'acc-rev', code: '4000', name: 'Consulting Revenue', type: 'income' },
];

const ACCOUNTS_BY_CODE = new Map(ACCOUNTS.map((a) => [a.code, a]));
const ACCOUNTS_BY_ID = new Map(ACCOUNTS.map((a) => [a.id, a]));

const BANK_RULES: BankRuleLike[] = [
  {
    id: 'br-1',
    name: 'Rogers Telecom',
    order: 1,
    op: 'contains',
    value: 'ROGERS WIRELESS',
    anyOf: ['ROGERS CABLE'],
    scope: { accountIds: 'all', direction: 'out' },
    setCategoryCode: '6210',
    setTaxCode: null,
    setTaxRate: null,
    setTaxInclusive: false,
    setContactId: null,
    autoPost: false,
    enabled: true,
  },
];

const CAT_RULES: CategorizationRuleRecord[] = [
  {
    id: 'cr-1',
    name: 'Stripe Consulting Payout',
    pattern: 'STRIPE PAYOUT',
    patternType: 'description_contains',
    minAmount: null,
    maxAmount: null,
    categoryId: 'acc-rev',
    category: { code: '4000' },
    taxEnabled: false,
    taxProvince: null,
    taxInclusive: false,
    taxRecoverable: true,
  },
];

// Synthetic historical company memory:
// - "shell": 10/10 Vehicle Fuel (high agreement → bulk eligible)
// - "adobe": 4/5 Software (80% agreement → suggested, not bulk eligible)
// - "amazon": 2 Office, 2 Software, 1 Meals (40% max share → MUST ABSTAIN!)
const HISTORY_ROWS: MemoryHistoryRow[] = [
  ...Array.from({ length: 10 }, () => ({
    payeeKey: payeeKeyFor('SHELL #4421 CALGARY AB', null)!,
    direction: 'out' as const,
    categoryId: 'acc-fuel',
    categoryCode: '6410',
    categoryName: 'Vehicle Fuel',
  })),
  ...Array.from({ length: 4 }, () => ({
    payeeKey: payeeKeyFor('ADOBE *CREATIVE CLOUD', null)!,
    direction: 'out' as const,
    categoryId: 'acc-soft',
    categoryCode: '6320',
    categoryName: 'Software & Subscriptions',
  })),
  {
    payeeKey: payeeKeyFor('ADOBE *CREATIVE CLOUD', null)!,
    direction: 'out',
    categoryId: 'acc-off',
    categoryCode: '6100',
    categoryName: 'Office Supplies',
  },
  // Noisy merchant: split 2 / 2 / 1 (< 60% agreement)
  ...Array.from({ length: 2 }, () => ({
    payeeKey: payeeKeyFor('AMZN MKTP CA*928374', null)!,
    direction: 'out' as const,
    categoryId: 'acc-off',
    categoryCode: '6100',
    categoryName: 'Office Supplies',
  })),
  ...Array.from({ length: 2 }, () => ({
    payeeKey: payeeKeyFor('AMZN MKTP CA*928374', null)!,
    direction: 'out' as const,
    categoryId: 'acc-soft',
    categoryCode: '6320',
    categoryName: 'Software & Subscriptions',
  })),
  {
    payeeKey: payeeKeyFor('AMZN MKTP CA*928374', null)!,
    direction: 'out',
    categoryId: 'acc-meals',
    categoryCode: '6510',
    categoryName: 'Meals & Entertainment',
  },
];

interface CatCase {
  scenario:
    | 'bank_rule'
    | 'categorization_rule'
    | 'memory_high_conf'
    | 'memory_moderate'
    | 'memory_inv_token_noise'
    | 'ambiguous_abstain'
    | 'cold_start_abstain';
  row: SuggestionRow;
  expectedCode: string | null;
  expectedSource: SuggestionSource | null;
  expectedBulkEligible: boolean;
  diagnosticOnly?: boolean;
}

function generateCases(iterations: number): CatCase[] {
  const cases: CatCase[] = [];
  for (let i = 0; i < iterations; i++) {
    cases.push(
      {
        scenario: 'bank_rule',
        row: { description: `PRE-AUTH ROGERS WIRELESS #${1000 + i}`, amount: -112.45, financialAccountId: 'fa-1' },
        expectedCode: '6210',
        expectedSource: 'bank_rule',
        expectedBulkEligible: true,
      },
      {
        scenario: 'categorization_rule',
        row: { description: `DIRECT DEPOSIT STRIPE PAYOUT REF ${i}`, amount: 3450.0, financialAccountId: 'fa-1' },
        expectedCode: '4000',
        expectedSource: 'categorization_rule',
        expectedBulkEligible: true,
      },
      {
        scenario: 'memory_high_conf',
        row: { description: `POS PURCHASE SHELL #${5100 + i} EDMONTON AB`, amount: -84.2, financialAccountId: 'fa-1' },
        expectedCode: '6410',
        expectedSource: 'memory',
        expectedBulkEligible: true,
      },
      {
        scenario: 'memory_moderate',
        row: { description: `ADOBE *CREATIVE CLOUD #${200 + i}`, amount: -79.99, financialAccountId: 'fa-1' },
        expectedCode: '6320',
        expectedSource: 'memory',
        expectedBulkEligible: false,
      },
      {
        // Known baseline recall gap (RND-2026-002): normalizePayeeName strips trailing digits
        // but leaves literal "INV" tokens, preventing memory lookup hits on descriptors like
        // "ADOBE *CREATIVE CLOUD INV 200". Tracked quantitatively for future iteration.
        scenario: 'memory_inv_token_noise',
        row: { description: `ADOBE *CREATIVE CLOUD INV ${200 + i}`, amount: -79.99, financialAccountId: 'fa-1' },
        expectedCode: '6320',
        expectedSource: 'memory',
        expectedBulkEligible: false,
        diagnosticOnly: true,
      },
      {
        scenario: 'ambiguous_abstain',
        row: { description: `AMZN MKTP CA*${800000 + i}`, amount: -49.5, financialAccountId: 'fa-1' },
        expectedCode: null,
        expectedSource: null,
        expectedBulkEligible: false,
      },
      {
        scenario: 'cold_start_abstain',
        row: { description: `LOCAL HARDWARE COOP #${i}`, amount: -63.1, financialAccountId: 'fa-1' },
        expectedCode: null,
        expectedSource: null,
        expectedBulkEligible: false,
      },
    );
  }
  return cases;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function main() {
  const memory = buildPayeeMemory(HISTORY_ROWS);
  const ctx: SuggestionContext = {
    bankRules: BANK_RULES,
    categorizationRules: CAT_RULES,
    accountsByCode: ACCOUNTS_BY_CODE,
    accountsById: ACCOUNTS_BY_ID,
    memory,
    llm: null, // zero-network deterministic benchmark
  };

  const iterations = 100; // 600 synthetic rows across 6 scenario classes
  const cases = generateCases(iterations);
  const acceptedLlm = new Set<string>();

  const latenciesMs: number[] = [];
  const calibrationSamples: CalibrationSample[] = [];
  let predictedCount = 0;
  let predictedCorrect = 0;
  let expectedNonNull = 0;
  let recalledNonNull = 0;
  let abstentionCases = 0;
  let abstentionCorrect = 0;
  let bulkGateCorrect = 0;

  const scenarioStats: Record<string, { total: number; pass: number }> = {};

  const tStart = performance.now();
  for (const c of cases) {
    if (!scenarioStats[c.scenario]) scenarioStats[c.scenario] = { total: 0, pass: 0 };
    scenarioStats[c.scenario].total += 1;

    const t0 = performance.now();
    const suggestion = await computeSuggestion(c.row, ctx);
    latenciesMs.push(performance.now() - t0);

    const bulkEligible = suggestion ? isBulkEligible(suggestion, acceptedLlm) : false;
    if (bulkEligible === c.expectedBulkEligible) bulkGateCorrect += 1;

    if (c.expectedCode === null) {
      abstentionCases += 1;
      if (suggestion === null) {
        abstentionCorrect += 1;
        scenarioStats[c.scenario].pass += 1;
      } else {
        predictedCount += 1;
        calibrationSamples.push({ confidence: suggestion.confidence, correct: false });
      }
    } else {
      expectedNonNull += 1;
      if (suggestion !== null) {
        predictedCount += 1;
        const ok = suggestion.categoryCode === c.expectedCode && suggestion.source === c.expectedSource;
        calibrationSamples.push({ confidence: suggestion.confidence, correct: ok });
        if (ok) {
          predictedCorrect += 1;
          recalledNonNull += 1;
          scenarioStats[c.scenario].pass += 1;
        }
      }
    }
  }
  const totalElapsedMs = performance.now() - tStart;

  const calibration = computeCalibrationMetrics(calibrationSamples);

  // Also benchmark GIFI pattern aggregation throughput (500 synthetic company/global events)
  const gifiEvents = Array.from({ length: 500 }, (_, i) => ({
    accountName: i % 3 === 0 ? 'Wages Payable' : i % 3 === 1 ? 'Vehicle Fuel Expenses' : 'Office Supplies Account',
    accountType: i % 3 === 0 ? 'liability' : 'expense',
    chosenCode: i % 3 === 0 ? '2620' : i % 3 === 1 ? '9281' : '8810',
  }));
  const gifiStart = performance.now();
  const gifiCtx = buildGifiLearningContext(gifiEvents.slice(0, 100), gifiEvents);
  const gifiElapsedMs = performance.now() - gifiStart;
  const gifiSamplePattern = gifiNamePatterns('Wages Payable Accounts');

  latenciesMs.sort((a, b) => a - b);
  const pct = (n: number, d: number) => (d > 0 ? Number(((n / d) * 100).toFixed(2)) : 0);

  const summary = {
    benchmark: 'ai-categorization-and-gifi-learning',
    engines: [
      'src/lib/ai/categorization.ts#computeSuggestion',
      'src/lib/gifi-learning.ts#buildGifiLearningContext',
    ],
    categorization: {
      totalRows: cases.length,
      precisionNonAbstainedPct: pct(predictedCorrect, predictedCount),
      recallExpectedPct: pct(recalledNonNull, expectedNonNull),
      abstentionSafetyPct: pct(abstentionCorrect, abstentionCases),
      bulkGateSafetyPct: pct(bulkGateCorrect, cases.length),
      calibration: {
        brierScore: calibration.brierScore,
        expectedCalibrationError: calibration.expectedCalibrationError,
        evaluatedSamples: calibration.sampleCount,
      },
      totalElapsedMs: Number(totalElapsedMs.toFixed(2)),
      throughputRowsPerSec: Number(((cases.length / totalElapsedMs) * 1000).toFixed(1)),
      latencyMs: {
        p50: Number(percentile(latenciesMs, 50).toFixed(4)),
        p95: Number(percentile(latenciesMs, 95).toFixed(4)),
        max: Number(percentile(latenciesMs, 100).toFixed(4)),
      },
      byScenario: Object.fromEntries(
        Object.entries(scenarioStats).map(([k, v]) => [k, `${v.pass}/${v.total} (${pct(v.pass, v.total)}%)`]),
      ),
    },
    gifiLearning: {
      eventsAggregated: gifiEvents.length + 100,
      companyPatternStats: gifiCtx.company.length,
      globalPatternStats: gifiCtx.global.length,
      elapsedMs: Number(gifiElapsedMs.toFixed(2)),
      sampleAnonymizedTokenKey: gifiSamplePattern.tokens,
    },
  };

  console.log(JSON.stringify(summary, null, 2));

  if (
    summary.categorization.precisionNonAbstainedPct < 100 ||
    summary.categorization.recallExpectedPct < 100 ||
    summary.categorization.abstentionSafetyPct < 100 ||
    summary.categorization.bulkGateSafetyPct < 100
  ) {
    process.exitCode = 1;
  }
}

main();
