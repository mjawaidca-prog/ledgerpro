/**
 * Zero-network synthetic anomaly-injection benchmark for LedgerPro's
 * Canadian Tax Compliance Radar (`src/lib/health/canadian-tax-radar.ts`)
 * and Seasonal-Aware Robust Outlier Detector (`src/lib/health/seasonal-outlier.ts`).
 *
 * Measures a full confusion matrix (TP / FP / TN / FN), Precision, Recall,
 * F1 Score, Seasonal False-Alert Rate, and latency across labeled synthetic
 * Canadian SMB anomalies & clean seasonal traps (zero client data).
 *
 * Usage:
 *   npx tsx scripts/bench-health-anomalies.ts
 */

import { performance } from 'node:perf_hooks';
import {
  evaluateCanadianTaxRadar,
  type HealthTaxLineFact,
} from '../src/lib/health/canadian-tax-radar';
import {
  detectRobustPayeeOutliers,
  type OutlierPaymentCandidate,
} from '../src/lib/health/seasonal-outlier';

interface TaxBenchCase {
  scenario:
    | 'meals_overclaim_tp'
    | 'meals_50pct_tn'
    | 'pst_claimed_itc_tp'
    | 'bc_simple_path_tn'
    | 'province_pos_mismatch_tp'
    | 'ns_stale_15pct_hst_tp'
    | 'valid_on_hst_tn';
  companyProvince: string;
  line: HealthTaxLineFact;
  expectedRule: 'meals_itc_overclaim' | 'pst_claimed_recoverable' | 'tax_province_mismatch' | null;
}

interface OutlierBenchCase {
  scenario: 'single_shock_tp' | 'seasonal_winter_utility_tn' | 'quarterly_insurance_tn' | 'high_dispersion_normal_tn' | 'high_dispersion_shock_tp';
  payments: OutlierPaymentCandidate[];
  expectedFlagIds: string[];
}

function buildTaxCases(iterations: number): TaxBenchCase[] {
  const cases: TaxBenchCase[] = [];
  for (let i = 0; i < iterations; i++) {
    cases.push(
      {
        scenario: 'meals_overclaim_tp',
        companyProvince: 'AB',
        line: {
          id: `meals-bad-${i}`,
          sourceKind: 'bank_split',
          date: '2026-06-15',
          description: `CACTUS CLUB CAFE CALGARY AB #${i}`,
          direction: 'purchase',
          amountCents: 42_000,
          categoryCode: '6510',
          categoryName: 'Meals & Entertainment',
          gifiCode: '8523',
          taxProvince: 'AB',
          taxCode: 'Tax — AB',
          taxRatePct: null,
          taxInclusive: true,
          taxRecoverable: true,
          taxRecoveryPercent: null,
        },
        expectedRule: 'meals_itc_overclaim',
      },
      {
        scenario: 'meals_50pct_tn',
        companyProvince: 'ON',
        line: {
          id: `meals-ok-${i}`,
          sourceKind: 'bank_split',
          date: '2026-06-15',
          description: `EARLS KITCHEN TORONTO ON #${i}`,
          direction: 'purchase',
          amountCents: 33_900,
          categoryCode: '6510',
          categoryName: 'Meals & Entertainment',
          gifiCode: '8523',
          taxProvince: 'ON',
          taxCode: 'Tax — ON',
          taxRatePct: null,
          taxInclusive: true,
          taxRecoverable: true,
          taxRecoveryPercent: 50,
        },
        expectedRule: null,
      },
      {
        scenario: 'pst_claimed_itc_tp',
        companyProvince: 'BC',
        line: {
          id: `pst-bad-${i}`,
          sourceKind: 'bank_split',
          date: '2026-06-15',
          description: `STAPLES VANCOUVER BC #${i}`,
          direction: 'purchase',
          amountCents: 100_000,
          categoryCode: '6100',
          categoryName: 'Office Supplies',
          gifiCode: '8810',
          taxProvince: 'BC',
          taxCode: 'BC GST+PST',
          taxRatePct: 12,
          taxInclusive: false,
          taxRecoverable: true,
          taxRecoveryPercent: null,
        },
        expectedRule: 'pst_claimed_recoverable',
      },
      {
        scenario: 'bc_simple_path_tn',
        companyProvince: 'BC',
        line: {
          id: `bc-ok-${i}`,
          sourceKind: 'bank_split',
          date: '2026-06-15',
          description: `STAPLES VANCOUVER BC #${i}`,
          direction: 'purchase',
          amountCents: 112_000,
          categoryCode: '6100',
          categoryName: 'Office Supplies',
          gifiCode: '8810',
          taxProvince: 'BC',
          taxCode: 'Tax — BC',
          taxRatePct: null,
          taxInclusive: true,
          taxRecoverable: true,
          taxRecoveryPercent: null,
        },
        expectedRule: null,
      },
      {
        scenario: 'province_pos_mismatch_tp',
        companyProvince: 'AB',
        line: {
          id: `pos-bad-${i}`,
          sourceKind: 'bank_split',
          date: '2026-06-15',
          description: `FAIRMONT HOTEL TORONTO ON #${i}`,
          direction: 'purchase',
          amountCents: 85_000,
          categoryCode: '6500',
          categoryName: 'Travel',
          gifiCode: '9200',
          taxProvince: 'AB',
          taxCode: 'Tax — AB',
          taxRatePct: null,
          taxInclusive: true,
          taxRecoverable: true,
          taxRecoveryPercent: null,
        },
        expectedRule: 'tax_province_mismatch',
      },
      {
        scenario: 'ns_stale_15pct_hst_tp',
        companyProvince: 'NS',
        line: {
          id: `ns-stale-${i}`,
          sourceKind: 'invoice',
          date: '2026-06-15',
          description: `INV-${5000 + i} Halifax Client`,
          direction: 'sale',
          amountCents: 200_000,
          categoryCode: '4000',
          categoryName: 'Consulting Revenue',
          gifiCode: '8000',
          taxProvince: 'NS',
          taxCode: 'HST',
          taxRatePct: 15,
          taxInclusive: false,
          taxRecoverable: false,
          taxRecoveryPercent: null,
        },
        expectedRule: 'tax_province_mismatch',
      },
      {
        scenario: 'valid_on_hst_tn',
        companyProvince: 'ON',
        line: {
          id: `on-ok-${i}`,
          sourceKind: 'invoice',
          date: '2026-06-15',
          description: `INV-${6000 + i} Toronto Client`,
          direction: 'sale',
          amountCents: 150_000,
          categoryCode: '4000',
          categoryName: 'Consulting Revenue',
          gifiCode: '8000',
          taxProvince: 'ON',
          taxCode: 'HST 13%',
          taxRatePct: 13,
          taxInclusive: false,
          taxRecoverable: false,
          taxRecoveryPercent: null,
        },
        expectedRule: null,
      },
    );
  }
  return cases;
}

function buildOutlierCases(iterations: number): OutlierBenchCase[] {
  const cases: OutlierBenchCase[] = [];
  for (let i = 0; i < iterations; i++) {
    cases.push(
      {
        scenario: 'single_shock_tp',
        payments: [
          { id: `s1-${i}`, date: '2026-01-15', payee: 'Staples', description: 'Supplies', amountCents: 12_000, accountName: 'RBC' },
          { id: `s2-${i}`, date: '2026-02-15', payee: 'Staples', description: 'Supplies', amountCents: 11_500, accountName: 'RBC' },
          { id: `s3-${i}`, date: '2026-03-15', payee: 'Staples', description: 'Supplies', amountCents: 12_200, accountName: 'RBC' },
          { id: `s4-${i}`, date: '2026-04-15', payee: 'Staples', description: 'Supplies', amountCents: 11_800, accountName: 'RBC' },
          { id: `s5-${i}`, date: '2026-05-15', payee: 'Staples', description: 'Supplies', amountCents: 145_000, accountName: 'RBC' },
        ],
        expectedFlagIds: [`s5-${i}`],
      },
      {
        scenario: 'seasonal_winter_utility_tn',
        payments: [
          { id: `w1-${i}`, date: '2026-01-15', payee: 'ENMAX', description: 'Utility', amountCents: 92_000, accountName: 'RBC' },
          { id: `w2-${i}`, date: '2026-02-15', payee: 'ENMAX', description: 'Utility', amountCents: 88_000, accountName: 'RBC' },
          { id: `w3-${i}`, date: '2026-04-15', payee: 'ENMAX', description: 'Utility', amountCents: 21_000, accountName: 'RBC' },
          { id: `w4-${i}`, date: '2026-05-15', payee: 'ENMAX', description: 'Utility', amountCents: 20_000, accountName: 'RBC' },
          { id: `w5-${i}`, date: '2026-06-15', payee: 'ENMAX', description: 'Utility', amountCents: 20_500, accountName: 'RBC' },
          { id: `w6-${i}`, date: '2026-07-15', payee: 'ENMAX', description: 'Utility', amountCents: 19_800, accountName: 'RBC' },
          { id: `w7-${i}`, date: '2026-12-15', payee: 'ENMAX', description: 'Utility', amountCents: 94_000, accountName: 'RBC' },
        ],
        expectedFlagIds: [],
      },
      {
        scenario: 'quarterly_insurance_tn',
        payments: [
          { id: `q1-${i}`, date: '2026-01-05', payee: 'Intact Ins', description: 'Policy', amountCents: 120_000, accountName: 'RBC' },
          { id: `q2-${i}`, date: '2026-02-05', payee: 'Intact Ins', description: 'Admin', amountCents: 25_000, accountName: 'RBC' },
          { id: `q3-${i}`, date: '2026-03-05', payee: 'Intact Ins', description: 'Admin', amountCents: 25_000, accountName: 'RBC' },
          { id: `q4-${i}`, date: '2026-04-05', payee: 'Intact Ins', description: 'Policy', amountCents: 120_000, accountName: 'RBC' },
          { id: `q5-${i}`, date: '2026-05-05', payee: 'Intact Ins', description: 'Admin', amountCents: 25_000, accountName: 'RBC' },
          { id: `q6-${i}`, date: '2026-06-05', payee: 'Intact Ins', description: 'Admin', amountCents: 25_000, accountName: 'RBC' },
          { id: `q7-${i}`, date: '2026-07-05', payee: 'Intact Ins', description: 'Policy', amountCents: 120_000, accountName: 'RBC' },
        ],
        expectedFlagIds: [],
      },
      {
        scenario: 'high_dispersion_normal_tn',
        payments: [
          { id: `h1-${i}`, date: '2026-01-10', payee: 'Apex', description: 'Parts', amountCents: 15_000, accountName: 'RBC' },
          { id: `h2-${i}`, date: '2026-02-10', payee: 'Apex', description: 'Parts', amountCents: 20_000, accountName: 'RBC' },
          { id: `h3-${i}`, date: '2026-03-10', payee: 'Apex', description: 'Parts', amountCents: 30_000, accountName: 'RBC' },
          { id: `h4-${i}`, date: '2026-04-10', payee: 'Apex', description: 'Parts', amountCents: 45_000, accountName: 'RBC' },
          { id: `h5-${i}`, date: '2026-05-10', payee: 'Apex', description: 'Parts', amountCents: 60_000, accountName: 'RBC' },
          { id: `h6-${i}`, date: '2026-06-10', payee: 'Apex', description: 'Parts', amountCents: 80_000, accountName: 'RBC' },
          { id: `h7-${i}`, date: '2026-07-10', payee: 'Apex', description: 'Parts', amountCents: 140_000, accountName: 'RBC' },
        ],
        expectedFlagIds: [],
      },
      {
        scenario: 'high_dispersion_shock_tp',
        payments: [
          { id: `hs1-${i}`, date: '2026-01-10', payee: 'Apex', description: 'Parts', amountCents: 15_000, accountName: 'RBC' },
          { id: `hs2-${i}`, date: '2026-02-10', payee: 'Apex', description: 'Parts', amountCents: 20_000, accountName: 'RBC' },
          { id: `hs3-${i}`, date: '2026-03-10', payee: 'Apex', description: 'Parts', amountCents: 30_000, accountName: 'RBC' },
          { id: `hs4-${i}`, date: '2026-04-10', payee: 'Apex', description: 'Parts', amountCents: 45_000, accountName: 'RBC' },
          { id: `hs5-${i}`, date: '2026-05-10', payee: 'Apex', description: 'Parts', amountCents: 60_000, accountName: 'RBC' },
          { id: `hs6-${i}`, date: '2026-06-10', payee: 'Apex', description: 'Parts', amountCents: 80_000, accountName: 'RBC' },
          { id: `hs7-${i}`, date: '2026-07-10', payee: 'Apex', description: 'Parts', amountCents: 450_000, accountName: 'RBC' },
        ],
        expectedFlagIds: [`hs7-${i}`],
      },
    );
  }
  return cases;
}

function main() {
  const taxCases = buildTaxCases(50); // 350 tax cases
  const outlierCases = buildOutlierCases(50); // 250 vendor histories

  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;

  const tStart = performance.now();
  for (const c of taxCases) {
    const findings = evaluateCanadianTaxRadar([c.line], c.companyProvince);
    const gotRule = findings[0]?.ruleId ?? null;
    if (c.expectedRule !== null) {
      if (gotRule === c.expectedRule) tp += 1;
      else fn += 1;
    } else {
      if (gotRule === null) tn += 1;
      else fp += 1;
    }
  }

  let seasonalCleanTotal = 0;
  let seasonalFalseAlerts = 0;
  for (const c of outlierCases) {
    const hits = detectRobustPayeeOutliers(c.payments);
    const gotIds = hits.map((h) => h.payment.id).sort();
    const expIds = [...c.expectedFlagIds].sort();
    const exactMatch = gotIds.length === expIds.length && gotIds.every((id, i) => id === expIds[i]);
    if (expIds.length > 0) {
      if (exactMatch) tp += 1;
      else fn += 1;
    } else {
      seasonalCleanTotal += 1;
      if (exactMatch) tn += 1;
      else {
        fp += 1;
        seasonalFalseAlerts += 1;
      }
    }
  }
  const elapsedMs = performance.now() - tStart;

  const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 1;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;

  const summary = {
    benchmark: 'canadian-tax-and-seasonal-anomaly-radar',
    engines: [
      'src/lib/health/canadian-tax-radar.ts#evaluateCanadianTaxRadar',
      'src/lib/health/seasonal-outlier.ts#detectRobustPayeeOutliers',
    ],
    totalEvaluations: taxCases.length + outlierCases.length,
    confusionMatrix: { tp, fp, tn, fn },
    precisionPct: Number((precision * 100).toFixed(2)),
    recallPct: Number((recall * 100).toFixed(2)),
    f1Pct: Number((f1 * 100).toFixed(2)),
    seasonalFalseAlertRatePct: Number(((seasonalFalseAlerts / seasonalCleanTotal) * 100).toFixed(2)),
    totalElapsedMs: Number(elapsedMs.toFixed(2)),
  };

  console.log(JSON.stringify(summary, null, 2));

  if (summary.precisionPct < 100 || summary.recallPct < 100 || summary.seasonalFalseAlertRatePct > 0) {
    process.exitCode = 1;
  }
}

main();
