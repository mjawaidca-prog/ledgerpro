/**
 * Closed-Loop Canadian CRA Pre-Post Receipt Tax & ITC Verification Engine
 * (Phase 5B / SR&ED RND-2026-009).
 *
 * Pure, zero-network verification module that evaluates OCR-extracted
 * receipt evidence (and any proposed/confirmed bank-feed row) BEFORE
 * posting to the GL:
 *
 *  1. Missing CRA GST/HST Registration Number (`RT0001`) on receipts >= $100
 *     claiming GST/HST ITCs (ETA s. 169(4) / ITC Information Regulations).
 *  2. 50% Meals & Entertainment ITC cap (ETA s. 236(1) / ITA s. 67.1),
 *     automatically computing exact claimable ITC vs. 50% non-recoverable recapture.
 *  3. BC / SK / MB non-recoverable PST / RST separation so provincial retail
 *     sales tax stays in expense cost base and never leaks into Sales Tax Payable.
 *  4. Receipt tax-math & effective-date provincial rate verification
 *     (subtotal + tax + tip vs. total; statutory max rate via `getTaxRate`).
 *  5. Closed-loop bank-feed delta classification:
 *     - Restaurant/service tip delta (locks ITC strictly to pre-tip receipt GST)
 *     - Cross-border USD→CAD FX conversion (flags $0 Canadian ITC when no RT#)
 */

import { getTaxRate, type Province } from '@/lib/taxes';
import { parseReceiptText, round2 } from './parse';

export type CraReceiptCheckCode =
  | 'missing_gst_number_itc_risk'
  | 'meals_50pct_itc_cap'
  | 'pst_non_recoverable_itc'
  | 'tax_math_mismatch'
  | 'tip_bank_delta'
  | 'fx_bank_delta';

export interface CraReceiptCheck {
  code: CraReceiptCheckCode;
  severity: 'ok' | 'warning' | 'error';
  title: string;
  detail: string;
  citation: string;
}

export interface CraReceiptTaxBreakdown {
  claimableItc: number;
  nonRecoverableTax: number;
  gstHstAmount: number;
  pstRstAmount: number;
  qstAmount: number;
  tipAmount: number;
  netExpenseBase: number;
}

export interface CraReceiptVerification {
  status: 'verified' | 'review_required' | 'audit_warning';
  gstHstNumber: string | null;
  detectedCurrency: 'CAD' | 'USD' | null;
  isMealsOrEntertainment: boolean;
  breakdown: CraReceiptTaxBreakdown;
  checks: CraReceiptCheck[];
}

export interface VerifyReceiptCraInput {
  merchant: string | null;
  date: string | null; // YYYY-MM-DD
  total: number | null;
  subtotal?: number | null;
  taxAmount?: number | null;
  rawText?: string | null;
  extractedCurrency?: string | null;
  companyProvince?: string | null;
  categoryCode?: string | null;
  categoryName?: string | null;
  categoryGifiCode?: string | null;
  /** Matched or proposed bank-feed row (signed outflow < 0 or positive magnitude). */
  matchedBankAmount?: number | null;
  matchedBankCurrency?: string | null;
}

const MEALS_MERCHANT_RE =
  /\b(restaurant|cafe|café|coffee|bistro|grill|bar\b|pub\b|diner|pizza|sushi|steakhouse|bakery|catering|starbucks|tim\s*hortons|earls|cactus\s*club|joey|moxie|keg|boston\s*pizza|swiss\s*chalet|uber\s*eats|doordash|skip\s*the\s*dishes)\b/i;

const MEALS_CATEGORY_RE = /\b(meal|meals|entertainment|dining|restaurant|hospitality|client\s*lunch|client\s*dinner)\b/i;

const VALID_PROVINCES = new Set<Province>([
  'AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT',
]);

function normalizeProvince(p: string | null | undefined): Province {
  const up = (p ?? 'AB').trim().toUpperCase() as Province;
  return VALID_PROVINCES.has(up) ? up : 'AB';
}

export function isMealsReceipt(input: {
  merchant?: string | null;
  rawText?: string | null;
  categoryName?: string | null;
  categoryGifiCode?: string | null;
}): boolean {
  if (input.categoryGifiCode === '8523') return true;
  if (input.categoryName && MEALS_CATEGORY_RE.test(input.categoryName)) return true;
  if (input.merchant && MEALS_MERCHANT_RE.test(input.merchant)) return true;
  if (input.rawText && /\b(gratuity|tip\s*:|server\s*:|table\s*#?\d+|dine[\s-]?in)\b/i.test(input.rawText)) {
    return true;
  }
  return false;
}

export function verifyReceiptCraCompliance(input: VerifyReceiptCraInput): CraReceiptVerification {
  const parsed = input.rawText ? parseReceiptText(input.rawText) : null;
  const province = normalizeProvince(input.companyProvince);
  const effectiveDate = input.date ? new Date(`${input.date}T12:00:00Z`) : new Date();
  const statutory = getTaxRate(province, effectiveDate);

  const total = input.total !== null && input.total !== undefined ? Math.abs(input.total) : (parsed?.total ?? 0);
  const subtotal = input.subtotal !== null && input.subtotal !== undefined ? Math.abs(input.subtotal) : (parsed?.subtotal ?? null);
  const totalTax = input.taxAmount !== null && input.taxAmount !== undefined ? Math.abs(input.taxAmount) : (parsed?.taxAmount ?? 0);
  const gstHstNumber = parsed?.gstHstNumber ?? null;

  const rawCurrency = (input.extractedCurrency || parsed?.currency || null)?.toUpperCase();
  const detectedCurrency: 'CAD' | 'USD' | null =
    rawCurrency === 'USD' ? 'USD' : rawCurrency === 'CAD' ? 'CAD' : null;

  const pstRstAmount = parsed?.pstRstAmount ?? 0;
  const qstAmount = parsed?.qstAmount ?? 0;
  let gstHstAmount =
    parsed?.gstHstAmount !== null && parsed?.gstHstAmount !== undefined
      ? parsed.gstHstAmount
      : Math.max(0, round2(totalTax - pstRstAmount - qstAmount));

  let tipAmount = parsed?.tipAmount ?? 0;
  const checks: CraReceiptCheck[] = [];

  const isMeals = isMealsReceipt({
    merchant: input.merchant ?? parsed?.merchant ?? null,
    rawText: input.rawText ?? null,
    categoryName: input.categoryName ?? null,
    categoryGifiCode: input.categoryGifiCode ?? null,
  });

  // ── 1) Closed-loop bank-feed delta (tip vs cross-border USD→CAD FX) ──
  const bankAbs =
    input.matchedBankAmount !== null && input.matchedBankAmount !== undefined
      ? Math.abs(input.matchedBankAmount)
      : null;
  const bankCurrency = (input.matchedBankCurrency || 'CAD').toUpperCase();
  let isForeignUsdNoCanadianItc = detectedCurrency === 'USD' && !gstHstNumber;

  if (bankAbs !== null && total > 0) {
    const delta = round2(bankAbs - total);
    const ratio = bankAbs / total;

    if (detectedCurrency === 'USD' && bankCurrency === 'CAD' && ratio >= 1.18 && ratio <= 1.58) {
      isForeignUsdNoCanadianItc = !gstHstNumber;
      checks.push({
        code: 'fx_bank_delta',
        severity: isForeignUsdNoCanadianItc ? 'warning' : 'ok',
        title: `USD→CAD FX conversion (~${ratio.toFixed(4)})`,
        detail: isForeignUsdNoCanadianItc
          ? `USD $${total.toFixed(2)} receipt cleared at CAD $${bankAbs.toFixed(2)}. No Canadian GST/HST RT# detected — Canadian ITC is $0.00.`
          : `USD $${total.toFixed(2)} receipt cleared at CAD $${bankAbs.toFixed(2)} (supplier CRA RT# ${gstHstNumber}).`,
        citation: 'CRA ETA s. 169(1) — Foreign Supplier ITC Eligibility',
      });
    } else if (delta > 0.05 && delta / total <= 0.35 && (isMeals || tipAmount > 0 || delta / total >= 0.05)) {
      const inferredTip = round2(delta);
      tipAmount = round2(tipAmount + inferredTip);
      checks.push({
        code: 'tip_bank_delta',
        severity: 'ok',
        title: `Non-taxable tip detected (+$${inferredTip.toFixed(2)})`,
        detail: `Bank cleared $${bankAbs.toFixed(2)} vs. pre-tip receipt $${total.toFixed(2)} (${((inferredTip / total) * 100).toFixed(1)}% tip). ITC is locked to pre-tip receipt tax only.`,
        citation: 'CRA GST/HST Policy P-209R — Voluntary Gratuities',
      });
    }
  }

  // If foreign USD vendor with no Canadian RT#, Canadian recoverable ITC is $0.
  if (isForeignUsdNoCanadianItc) {
    gstHstAmount = 0;
  }

  // ── 2) Non-recoverable PST / RST separation (BC / SK / MB) ──
  let nonRecoverableTax = round2(pstRstAmount);
  if (pstRstAmount > 0) {
    checks.push({
      code: 'pst_non_recoverable_itc',
      severity: 'warning',
      title: `Non-recoverable PST/RST ($${pstRstAmount.toFixed(2)}) excluded from ITC`,
      detail: `Separated $${pstRstAmount.toFixed(2)} provincial PST/RST into expense cost base; only federal GST ($${gstHstAmount.toFixed(2)}) is eligible for ITC.`,
      citation: 'BC PST Act / SK PST / MB RST — Non-Recoverable Sales Tax',
    });
  }

  // ── 3) 50% Meals & Entertainment ITC cap (ETA s. 236(1) / ITA s. 67.1) ──
  const recoverablePool = round2(gstHstAmount + qstAmount);
  let claimableItc = recoverablePool;
  if (isMeals && recoverablePool > 0) {
    claimableItc = round2(recoverablePool * 0.5);
    const recapture = round2(recoverablePool - claimableItc);
    nonRecoverableTax = round2(nonRecoverableTax + recapture);
    checks.push({
      code: 'meals_50pct_itc_cap',
      severity: 'warning',
      title: `50% Meals & Entertainment ITC cap ($${claimableItc.toFixed(2)} claimable)`,
      detail: `Capped recoverable ITC at 50% ($${claimableItc.toFixed(2)}); moved the non-recoverable 50% ($${recapture.toFixed(2)}) to expense cost base.`,
      citation: 'CRA ETA s. 236(1) & ITA s. 67.1',
    });
  }

  // ── 4) Missing CRA GST/HST Registration Number on receipts >= $100 ──
  if (
    !isForeignUsdNoCanadianItc &&
    total >= 100 &&
    recoverablePool > 0 &&
    Boolean(input.rawText && input.rawText.trim().length >= 15) &&
    !gstHstNumber
  ) {
    checks.push({
      code: 'missing_gst_number_itc_risk',
      severity: 'error',
      title: 'Missing supplier CRA GST/HST # on receipt ≥ $100',
      detail: `Receipt total is $${total.toFixed(2)} with $${recoverablePool.toFixed(2)} GST/HST/QST, but no 15-character CRA registration number (e.g. 123456789RT0001) was found in OCR text. Confirm BN before claiming ITC.`,
      citation: 'CRA ETA s. 169(4) — ITC Documentary Requirements',
    });
  }

  // ── 5) Receipt tax math & statutory rate consistency ──
  if (subtotal !== null && total > 0) {
    const receiptRecordedTip = parsed?.tipAmount ?? 0;
    const expectedTotal = round2(subtotal + totalTax + receiptRecordedTip);
    const mathGap = Math.abs(expectedTotal - total);
    if (mathGap > 0.05) {
      checks.push({
        code: 'tax_math_mismatch',
        severity: 'error',
        title: `Receipt math mismatch ($${mathGap.toFixed(2)} gap)`,
        detail: `Subtotal ($${subtotal.toFixed(2)}) + Tax ($${totalTax.toFixed(2)})${receiptRecordedTip > 0 ? ` + Tip ($${receiptRecordedTip.toFixed(2)})` : ''} = $${expectedTotal.toFixed(2)}, which disagrees with total $${total.toFixed(2)}. Check OCR digits before posting.`,
        citation: 'LedgerPro Double-Entry Pre-Post Guard',
      });
    } else if (!isForeignUsdNoCanadianItc && subtotal > 0 && totalTax > 0) {
      const effectivePct = (totalTax / subtotal) * 100;
      // Allow up to max Canadian combined rate (15% HST / 14.975% QC) + 1.5% rounding slack,
      // or warn if tax significantly exceeds home province statutory rate without PST/HST explanation.
      const maxReasonablePct = Math.max(statutory.totalRate, 15.0) + 1.5;
      if (effectivePct > maxReasonablePct) {
        checks.push({
          code: 'tax_math_mismatch',
          severity: 'warning',
          title: `Unusually high tax rate (${effectivePct.toFixed(2)}%)`,
          detail: `Extracted tax ($${totalTax.toFixed(2)}) is ${effectivePct.toFixed(2)}% of subtotal ($${subtotal.toFixed(2)}), exceeding Canadian statutory rates (max 15.0%). Verify OCR tax line.`,
          citation: `CRA Statutory Rates (${province}: ${statutory.totalRate}%)`,
        });
      }
    }
  }

  const grossPaid = bankAbs !== null && bankCurrency === 'CAD' ? bankAbs : round2(total + (parsed?.tipAmount ? 0 : 0));
  const netExpenseBase = round2(Math.max(0, grossPaid - claimableItc));

  const hasError = checks.some((c) => c.severity === 'error');
  const hasWarning = checks.some((c) => c.severity === 'warning');
  const status: CraReceiptVerification['status'] = hasError
    ? 'audit_warning'
    : hasWarning
      ? 'review_required'
      : 'verified';

  return {
    status,
    gstHstNumber,
    detectedCurrency,
    isMealsOrEntertainment: isMeals,
    breakdown: {
      claimableItc,
      nonRecoverableTax,
      gstHstAmount: round2(gstHstAmount),
      pstRstAmount: round2(pstRstAmount),
      qstAmount: round2(qstAmount),
      tipAmount: round2(tipAmount),
      netExpenseBase,
    },
    checks,
  };
}
