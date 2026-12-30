/**
 * Phase 5B regression tests (RND-2026-009):
 *   1. Enhanced Canadian receipt OCR parser: CRA 15-char GST/HST BN (`RT0001`),
 *      separate GST/HST vs. non-recoverable PST/RST vs. recoverable QST, tip, and USD/CAD currency.
 *   2. Closed-loop Receipt ↔ Bank-Feed matcher: normalized POS descriptors (`TST*`, `SQ *`),
 *      corroborated restaurant tip variance (+5%–30%), cross-border USD→CAD FX conversion,
 *      and strict anti-false-positive gating.
 *   3. Pre-post CRA Receipt Tax & ITC Verifier: missing RT# >= $100 audit warning,
 *      50% Meals & Entertainment ITC cap (with non-taxable tip excluded), BC/SK/MB PST separation,
 *      tax-math mismatch guard, and USD foreign-vendor $0 Canadian ITC guard.
 */

import { parseCraGstHstNumber, parseReceiptText } from '@/lib/receipts/parse';
import { proposeReceiptMatches } from '@/lib/receipts/match';
import { verifyReceiptCraCompliance } from '@/lib/receipts/cra-tax-verify';

describe('Phase 5B — Enhanced Canadian Receipt OCR Parser', () => {
  test('extracts CRA GST/HST BN, separate GST vs PST, and currency from BC hardware receipt', () => {
    const raw = [
      'HOME DEPOT CANADA #7124',
      'Date: 2026-11-12',
      'GST/HST Reg: 89412-3456 RT 0001',
      'Subtotal: $200.00',
      'GST 5%: $10.00',
      'PST 7%: $14.00',
      'Total CAD: $224.00',
    ].join('\n');

    const parsed = parseReceiptText(raw);
    expect(parsed.gstHstNumber).toBe('894123456RT0001');
    expect(parsed.subtotal).toBe(200);
    expect(parsed.gstHstAmount).toBe(10);
    expect(parsed.pstRstAmount).toBe(14);
    expect(parsed.taxAmount).toBe(24);
    expect(parsed.total).toBe(224);
    expect(parsed.currency).toBe('CAD');
  });

  test('normalizes CRA RT numbers regardless of spaces or dashes', () => {
    expect(parseCraGstHstNumber('GST# 123 456 789 rt 0001')).toBe('123456789RT0001');
    expect(parseCraGstHstNumber('No tax number here')).toBeNull();
  });
});

describe('Phase 5B — Closed-Loop Tip-Adjusted & FX Receipt ↔ Bank-Feed Matcher (RND-2026-009)', () => {
  test('matches restaurant receipt with +16.5% terminal tip and noisy TST* bank descriptor', () => {
    const proposals = proposeReceiptMatches({
      receipt: {
        merchant: 'Cactus Club Cafe',
        date: '2026-11-14',
        total: 68.25,
        currency: 'CAD',
        rawText: 'CACTUS CLUB CAFE\nServer: Maya\nSubtotal 65.00\nGST 3.25\nTotal 68.25',
      },
      candidates: [
        {
          id: 'tx-tip-1',
          date: '2026-11-16',
          description: 'TST* CACTUS CLUB CAFE #204 VANCOUVER',
          merchant: 'Cactus Club Cafe',
          amount: -79.5, // +$11.25 tip (~16.5%)
          accountName: 'RBC Mastercard 4526',
          currency: 'CAD',
        },
        {
          id: 'tx-other',
          date: '2026-11-15',
          description: 'PETRO-CANADA #4412',
          merchant: 'Petro-Canada',
          amount: -79.5,
          accountName: 'RBC Mastercard 4526',
          currency: 'CAD',
        },
      ],
    });

    expect(proposals).toHaveLength(1);
    expect(proposals[0].transactionId).toBe('tx-tip-1');
    expect(proposals[0].matchKind).toBe('tip_adjusted');
    expect(proposals[0].tipAmount).toBe(11.25);
    expect(proposals[0].tier).toBe('high');
  });

  test('matches USD SaaS receipt clearing on CAD card within realistic FX corridor and blocks unrelated vendors', () => {
    const proposals = proposeReceiptMatches({
      receipt: {
        merchant: 'Figma Inc',
        date: '2026-11-10',
        total: 100.0,
        currency: 'USD',
        rawText: 'FIGMA INC\nAmount Due USD $100.00',
      },
      candidates: [
        {
          id: 'tx-fx-1',
          date: '2026-11-12',
          description: 'FIGMA *SUBSCRIPTION SAN FRANCISCO CA',
          merchant: 'Figma',
          amount: -138.45, // 1.3845 USD→CAD
          accountName: 'RBC Mastercard 4526',
          currency: 'CAD',
        },
        {
          id: 'tx-trap',
          date: '2026-11-11',
          description: 'STAPLES CANADA #88',
          merchant: 'Staples',
          amount: -138.45,
          accountName: 'RBC Mastercard 4526',
          currency: 'CAD',
        },
      ],
    });

    expect(proposals).toHaveLength(1);
    expect(proposals[0].transactionId).toBe('tx-fx-1');
    expect(proposals[0].matchKind).toBe('fx_converted');
    expect(proposals[0].impliedFxRate).toBeCloseTo(1.3845, 4);
  });

  test('anti-false-positive gate: refuses tip-adjusted match for non-hospitality retail hardware store', () => {
    const proposals = proposeReceiptMatches({
      receipt: {
        merchant: 'Home Depot',
        date: '2026-11-10',
        total: 100.0,
        currency: 'CAD',
        rawText: 'HOME DEPOT\nLumber 100.00',
      },
      candidates: [
        {
          id: 'tx-hd-2',
          date: '2026-11-11',
          description: 'HOME DEPOT #7124',
          merchant: 'Home Depot',
          amount: -118.0, // +18% is NOT a tip at a hardware store
          accountName: 'RBC Mastercard 4526',
          currency: 'CAD',
        },
      ],
    });
    expect(proposals).toHaveLength(0);
  });
});

describe('Phase 5B — Closed-Loop CRA Pre-Post Receipt Tax & ITC Verifier', () => {
  test('separates BC non-recoverable PST from recoverable GST and passes when RT# is present', () => {
    const res = verifyReceiptCraCompliance({
      merchant: 'Home Depot Canada',
      date: '2026-11-12',
      total: 224.0,
      subtotal: 200.0,
      taxAmount: 24.0,
      rawText: 'HOME DEPOT\nGST# 894123456 RT0001\nSubtotal 200.00\nGST 10.00\nPST 14.00\nTotal 224.00',
      companyProvince: 'BC',
    });

    expect(res.gstHstNumber).toBe('894123456RT0001');
    expect(res.breakdown.claimableItc).toBe(10.0);
    expect(res.breakdown.nonRecoverableTax).toBe(14.0);
    expect(res.breakdown.netExpenseBase).toBe(214.0);
    expect(res.checks.some((c) => c.code === 'pst_non_recoverable_itc')).toBe(true);
    expect(res.checks.some((c) => c.code === 'missing_gst_number_itc_risk')).toBe(false);
  });

  test('applies 50% Meals ITC cap and locks ITC strictly to pre-tip GST when matched to tipped bank charge', () => {
    const res = verifyReceiptCraCompliance({
      merchant: 'Cactus Club Cafe',
      date: '2026-11-14',
      total: 105.0,
      subtotal: 100.0,
      taxAmount: 5.0,
      rawText: 'CACTUS CLUB CAFE\nGST# 123456789RT0001\nSubtotal 100.00\nGST 5.00\nTotal 105.00',
      companyProvince: 'AB',
      categoryGifiCode: '8523',
      matchedBankAmount: -120.75, // +$15.75 non-taxable tip
      matchedBankCurrency: 'CAD',
    });

    expect(res.isMealsOrEntertainment).toBe(true);
    expect(res.breakdown.tipAmount).toBe(15.75);
    expect(res.breakdown.claimableItc).toBe(2.5); // 50% of $5.00 pre-tip GST ONLY
    expect(res.breakdown.nonRecoverableTax).toBe(2.5);
    expect(res.breakdown.netExpenseBase).toBe(118.25); // $120.75 - $2.50 ITC
    expect(res.checks.some((c) => c.code === 'tip_bank_delta')).toBe(true);
    expect(res.checks.some((c) => c.code === 'meals_50pct_itc_cap')).toBe(true);
  });

  test('flags missing CRA GST/HST registration number on Canadian receipts >= $100', () => {
    const res = verifyReceiptCraCompliance({
      merchant: 'Acme Industrial Supply',
      date: '2026-11-18',
      total: 262.5,
      subtotal: 250.0,
      taxAmount: 12.5,
      rawText: 'ACME INDUSTRIAL SUPPLY\nSubtotal 250.00\nGST 12.50\nTotal 262.50',
      companyProvince: 'AB',
    });

    expect(res.status).toBe('audit_warning');
    expect(res.checks.some((c) => c.code === 'missing_gst_number_itc_risk')).toBe(true);
  });

  test('flags USD foreign vendor without Canadian RT# as $0.00 Canadian ITC', () => {
    const res = verifyReceiptCraCompliance({
      merchant: 'Figma Inc',
      date: '2026-11-10',
      total: 100.0,
      subtotal: 100.0,
      taxAmount: 0,
      rawText: 'FIGMA INC\nInvoice Total USD $100.00',
      extractedCurrency: 'USD',
      companyProvince: 'ON',
      matchedBankAmount: -138.45,
      matchedBankCurrency: 'CAD',
    });

    expect(res.breakdown.claimableItc).toBe(0);
    expect(res.checks.some((c) => c.code === 'fx_bank_delta')).toBe(true);
  });
});
