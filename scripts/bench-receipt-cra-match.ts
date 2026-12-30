/**
 * Zero-network synthetic benchmark harness for LedgerPro's Closed-Loop
 * Receipt OCR ↔ Bank-Feed Matcher & CRA Pre-Post ITC Verifier
 * (Phase 5B / SR&ED RND-2026-009).
 *
 * Evaluates 600 synthetic cases:
 *  - 300 Receipt ↔ Bank-Feed matching evaluations (exact Canadian, tipped
 *    restaurant with noisy TST* descriptor, USD→CAD FX SaaS, plus 3 negative traps)
 *  - 300 CRA Pre-Post Tax & ITC compliance evaluations (BC PST separation,
 *    50% Meals ITC cap with tip exclusion, missing RT# >= $100 audit alert,
 *    clean compliant Canadian receipts, and USD foreign vendor $0 ITC)
 *
 * Usage:
 *   npx tsx scripts/bench-receipt-cra-match.ts
 */

import { performance } from 'node:perf_hooks';
import { proposeReceiptMatches } from '../src/lib/receipts/match';
import { verifyReceiptCraCompliance } from '../src/lib/receipts/cra-tax-verify';

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function main() {
  const N = 50; // 6 matching scenarios × 50 = 300; 6 CRA scenarios × 50 = 300 (600 total)
  let matchTp = 0;
  let matchFp = 0;
  let matchTn = 0;
  let matchFn = 0;

  let craPass = 0;
  let craTotal = 0;
  const latenciesMs: number[] = [];

  const tStart = performance.now();

  for (let i = 0; i < N; i++) {
    // ── Matching TP 1: Tip-adjusted restaurant receipt + noisy TST* descriptor ──
    {
      const t0 = performance.now();
      const props = proposeReceiptMatches({
        receipt: {
          merchant: 'Cactus Club Cafe',
          date: '2026-11-14',
          total: 68.25,
          currency: 'CAD',
          rawText: 'CACTUS CLUB CAFE\nServer: Maya\nSubtotal 65.00\nGST 3.25\nTotal 68.25',
        },
        candidates: [
          {
            id: `tx-tip-${i}`,
            date: '2026-11-16',
            description: `TST* CACTUS CLUB CAFE #20${i % 9} VANCOUVER`,
            merchant: 'Cactus Club Cafe',
            amount: -79.5,
            accountName: 'RBC Mastercard 4526',
            currency: 'CAD',
          },
        ],
      });
      latenciesMs.push(performance.now() - t0);
      if (props[0]?.transactionId === `tx-tip-${i}` && props[0]?.matchKind === 'tip_adjusted' && props[0]?.tipAmount === 11.25) {
        matchTp += 1;
      } else {
        matchFn += 1;
      }
    }

    // ── Matching TP 2: Cross-border USD receipt clearing on CAD card ──
    {
      const t0 = performance.now();
      const props = proposeReceiptMatches({
        receipt: {
          merchant: 'Figma Inc',
          date: '2026-11-10',
          total: 100.0,
          currency: 'USD',
          rawText: 'FIGMA INC\nTotal Due USD $100.00',
        },
        candidates: [
          {
            id: `tx-fx-${i}`,
            date: '2026-11-12',
            description: `FIGMA *SUBSCRIPTION SAN FRANCISCO CA ${i}`,
            merchant: 'Figma',
            amount: -138.45,
            accountName: 'RBC Mastercard 4526',
            currency: 'CAD',
          },
        ],
      });
      latenciesMs.push(performance.now() - t0);
      if (props[0]?.transactionId === `tx-fx-${i}` && props[0]?.matchKind === 'fx_converted') {
        matchTp += 1;
      } else {
        matchFn += 1;
      }
    }

    // ── Matching TP 3: Exact Canadian receipt with SQ* POS prefix noise ──
    {
      const t0 = performance.now();
      const props = proposeReceiptMatches({
        receipt: {
          merchant: 'Blue Bottle Coffee',
          date: '2026-11-15',
          total: 14.7,
          currency: 'CAD',
        },
        candidates: [
          {
            id: `tx-sq-${i}`,
            date: '2026-11-15',
            description: `SQ *BLUE BOTTLE COFFEE #44${i % 10} CALGARY`,
            merchant: 'SQ *Blue Bottle',
            amount: -14.7,
            accountName: 'RBC Mastercard 4526',
            currency: 'CAD',
          },
        ],
      });
      latenciesMs.push(performance.now() - t0);
      if (props[0]?.transactionId === `tx-sq-${i}` && props[0]?.matchKind === 'exact') {
        matchTp += 1;
      } else {
        matchFn += 1;
      }
    }

    // ── Matching TN 1: Retail hardware store +18% delta must NOT match as tip ──
    {
      const t0 = performance.now();
      const props = proposeReceiptMatches({
        receipt: {
          merchant: 'Home Depot',
          date: '2026-11-10',
          total: 100.0,
          currency: 'CAD',
          rawText: 'HOME DEPOT\nLumber 100.00',
        },
        candidates: [
          {
            id: `tx-tn-hd-${i}`,
            date: '2026-11-11',
            description: 'HOME DEPOT #7124',
            merchant: 'Home Depot',
            amount: -118.0,
            accountName: 'RBC Mastercard 4526',
            currency: 'CAD',
          },
        ],
      });
      latenciesMs.push(performance.now() - t0);
      if (props.length === 0) matchTn += 1;
      else matchFp += 1;
    }

    // ── Matching TN 2: USD FX corridor with UNRELATED vendor must NOT match ──
    {
      const t0 = performance.now();
      const props = proposeReceiptMatches({
        receipt: {
          merchant: 'Figma Inc',
          date: '2026-11-10',
          total: 100.0,
          currency: 'USD',
        },
        candidates: [
          {
            id: `tx-tn-fx-${i}`,
            date: '2026-11-11',
            description: 'STAPLES CANADA #88',
            merchant: 'Staples',
            amount: -138.45,
            accountName: 'RBC Mastercard 4526',
            currency: 'CAD',
          },
        ],
      });
      latenciesMs.push(performance.now() - t0);
      if (props.length === 0) matchTn += 1;
      else matchFp += 1;
    }

    // ── Matching TN 3: Tip-adjusted restaurant outside 5-day window (> 10d away) must NOT match ──
    {
      const t0 = performance.now();
      const props = proposeReceiptMatches({
        receipt: {
          merchant: 'Cactus Club Cafe',
          date: '2026-11-01',
          total: 68.25,
          currency: 'CAD',
        },
        candidates: [
          {
            id: `tx-tn-date-${i}`,
            date: '2026-11-15',
            description: 'TST* CACTUS CLUB CAFE',
            merchant: 'Cactus Club Cafe',
            amount: -79.5,
            accountName: 'RBC Mastercard 4526',
            currency: 'CAD',
          },
        ],
      });
      latenciesMs.push(performance.now() - t0);
      if (props.length === 0) matchTn += 1;
      else matchFp += 1;
    }

    // ── CRA Verification 1: BC PST separation (GST $10 claimable, PST $14 non-recoverable) ──
    {
      craTotal += 1;
      const t0 = performance.now();
      const r = verifyReceiptCraCompliance({
        merchant: 'Home Depot Canada',
        date: '2026-11-12',
        total: 224.0,
        subtotal: 200.0,
        taxAmount: 24.0,
        rawText: 'HOME DEPOT\nGST# 894123456 RT0001\nSubtotal 200.00\nGST 10.00\nPST 14.00\nTotal 224.00',
        companyProvince: 'BC',
      });
      latenciesMs.push(performance.now() - t0);
      if (r.breakdown.claimableItc === 10 && r.breakdown.nonRecoverableTax === 14 && r.gstHstNumber === '894123456RT0001') {
        craPass += 1;
      }
    }

    // ── CRA Verification 2: 50% Meals ITC cap + pre-tip GST lock ──
    {
      craTotal += 1;
      const t0 = performance.now();
      const r = verifyReceiptCraCompliance({
        merchant: 'Cactus Club Cafe',
        date: '2026-11-14',
        total: 105.0,
        subtotal: 100.0,
        taxAmount: 5.0,
        rawText: 'CACTUS CLUB CAFE\nGST# 123456789RT0001\nSubtotal 100.00\nGST 5.00\nTotal 105.00',
        companyProvince: 'AB',
        categoryGifiCode: '8523',
        matchedBankAmount: -120.75,
        matchedBankCurrency: 'CAD',
      });
      latenciesMs.push(performance.now() - t0);
      if (r.breakdown.claimableItc === 2.5 && r.breakdown.tipAmount === 15.75 && r.breakdown.netExpenseBase === 118.25) {
        craPass += 1;
      }
    }

    // ── CRA Verification 3: Missing CRA RT# >= $100 audit warning ──
    {
      craTotal += 1;
      const t0 = performance.now();
      const r = verifyReceiptCraCompliance({
        merchant: 'Acme Industrial Supply',
        date: '2026-11-18',
        total: 262.5,
        subtotal: 250.0,
        taxAmount: 12.5,
        rawText: 'ACME INDUSTRIAL SUPPLY\nSubtotal 250.00\nGST 12.50\nTotal 262.50',
        companyProvince: 'AB',
      });
      latenciesMs.push(performance.now() - t0);
      if (r.status === 'audit_warning' && r.checks.some((c) => c.code === 'missing_gst_number_itc_risk')) {
        craPass += 1;
      }
    }

    // ── CRA Verification 4: Clean compliant Canadian receipt (AB 5% GST + RT#) ──
    {
      craTotal += 1;
      const t0 = performance.now();
      const r = verifyReceiptCraCompliance({
        merchant: 'Staples Canada',
        date: '2026-11-18',
        total: 157.5,
        subtotal: 150.0,
        taxAmount: 7.5,
        rawText: 'STAPLES CANADA\nGST/HST 105003940RT0001\nSubtotal 150.00\nGST 7.50\nTotal 157.50',
        companyProvince: 'AB',
      });
      latenciesMs.push(performance.now() - t0);
      if (r.status === 'verified' && r.breakdown.claimableItc === 7.5 && r.checks.length === 0) {
        craPass += 1;
      }
    }

    // ── CRA Verification 5: Foreign USD vendor without RT# -> $0 Canadian ITC ──
    {
      craTotal += 1;
      const t0 = performance.now();
      const r = verifyReceiptCraCompliance({
        merchant: 'Figma Inc',
        date: '2026-11-10',
        total: 100.0,
        subtotal: 100.0,
        taxAmount: 0,
        rawText: 'FIGMA INC\nAmount Due USD $100.00',
        extractedCurrency: 'USD',
        companyProvince: 'ON',
        matchedBankAmount: -138.45,
        matchedBankCurrency: 'CAD',
      });
      latenciesMs.push(performance.now() - t0);
      if (r.breakdown.claimableItc === 0 && r.checks.some((c) => c.code === 'fx_bank_delta')) {
        craPass += 1;
      }
    }

    // ── CRA Verification 6: OCR math mismatch guard catches misread total ──
    {
      craTotal += 1;
      const t0 = performance.now();
      const r = verifyReceiptCraCompliance({
        merchant: 'Staples Canada',
        date: '2026-11-18',
        total: 199.0,
        subtotal: 150.0,
        taxAmount: 7.5,
        rawText: 'STAPLES CANADA\nGST# 105003940RT0001\nSubtotal 150.00\nGST 7.50\nTotal 199.00',
        companyProvince: 'AB',
      });
      latenciesMs.push(performance.now() - t0);
      if (r.status === 'audit_warning' && r.checks.some((c) => c.code === 'tax_math_mismatch')) {
        craPass += 1;
      }
    }
  }

  const totalElapsedMs = performance.now() - tStart;
  latenciesMs.sort((a, b) => a - b);

  const matchPrecision = matchTp + matchFp > 0 ? (matchTp / (matchTp + matchFp)) * 100 : 100;
  const matchRecall = matchTp + matchFn > 0 ? (matchTp / (matchTp + matchFn)) * 100 : 100;
  const craAccuracy = (craPass / craTotal) * 100;

  const summary = {
    benchmark: 'receipt-ocr-bank-feed-and-cra-tax-verification',
    engines: [
      'src/lib/receipts/match.ts#proposeReceiptMatches',
      'src/lib/receipts/cra-tax-verify.ts#verifyReceiptCraCompliance',
    ],
    totalEvaluations: matchTp + matchFp + matchTn + matchFn + craTotal,
    bankMatching: {
      confusionMatrix: { tp: matchTp, fp: matchFp, tn: matchTn, fn: matchFn },
      precisionPct: Number(matchPrecision.toFixed(2)),
      recallPct: Number(matchRecall.toFixed(2)),
    },
    craPrePostVerification: {
      passed: craPass,
      total: craTotal,
      accuracyPct: Number(craAccuracy.toFixed(2)),
    },
    totalElapsedMs: Number(totalElapsedMs.toFixed(2)),
    throughputEvalsPerSec: Number((((matchTp + matchFp + matchTn + matchFn + craTotal) / totalElapsedMs) * 1000).toFixed(1)),
    latencyMs: {
      p50: Number(percentile(latenciesMs, 50).toFixed(4)),
      p95: Number(percentile(latenciesMs, 95).toFixed(4)),
      max: Number(percentile(latenciesMs, 100).toFixed(4)),
    },
  };

  console.log(JSON.stringify(summary, null, 2));
  if (matchFp > 0 || matchFn > 0 || craPass !== craTotal) {
    process.exitCode = 1;
  }
}

main();
