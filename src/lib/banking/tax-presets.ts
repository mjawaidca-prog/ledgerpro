/**
 * Canadian banking tax-code presets & inclusive GST/HST/ITC split builder (P1-3).
 *
 * Pure, browser-safe module (zero DB imports) shared by Banking row categorization,
 * Bulk Categorize, Bank Rules, and Post-to-GL so every surface computes identical
 * Net + GST/ITC splits using `src/lib/banking/splits.ts`.
 */

import { inclusiveTaxAmount, round2, type SplitLine } from './splits';

export interface BankingTaxPreset {
  code: string;
  label: string;
  shortLabel: string;
  ratePct: number;
  province: string | null;
  inclusive: boolean;
  recoverable: boolean;
}

export const BANKING_TAX_PRESETS: readonly BankingTaxPreset[] = [
  { code: '', label: 'No tax', shortLabel: 'No tax', ratePct: 0, province: null, inclusive: true, recoverable: false },
  { code: 'GST5', label: 'GST 5% (incl.)', shortLabel: 'GST 5%', ratePct: 5, province: 'AB', inclusive: true, recoverable: true },
  { code: 'HST13', label: 'HST 13% ON (incl.)', shortLabel: 'HST 13%', ratePct: 13, province: 'ON', inclusive: true, recoverable: true },
  { code: 'HST15', label: 'HST 15% Atlantic (incl.)', shortLabel: 'HST 15%', ratePct: 15, province: 'NS', inclusive: true, recoverable: true },
  { code: 'GST_PST_BC', label: 'GST 5% + PST 7% BC (incl.)', shortLabel: 'BC 12%', ratePct: 12, province: 'BC', inclusive: true, recoverable: true },
  { code: 'GST_QST_QC', label: 'GST 5% + QST 9.975% QC (incl.)', shortLabel: 'QC 14.975%', ratePct: 14.975, province: 'QC', inclusive: true, recoverable: true },
  { code: 'EXEMPT', label: 'Exempt / Zero-rated (0%)', shortLabel: 'Exempt', ratePct: 0, province: null, inclusive: true, recoverable: false },
  { code: 'OUT_OF_SCOPE', label: 'Out of scope (0%)', shortLabel: 'Out of scope', ratePct: 0, province: null, inclusive: true, recoverable: false },
] as const;

const PRESET_MAP = new Map<string, BankingTaxPreset>(
  BANKING_TAX_PRESETS.map((p) => [p.code, p]),
);

export function getBankingTaxPreset(code: string | null | undefined): BankingTaxPreset | null {
  if (!code) return null;
  return PRESET_MAP.get(code.trim().toUpperCase()) ?? null;
}

export interface BankingTaxStamp {
  taxCode: string | null;
  taxRate: number | null;
  taxAmount: number | null;
  netAmount: number;
  splits: SplitLine[] | null;
}

/**
 * Resolve a preset code (e.g. `GST5`, `HST13`, `EXEMPT`) into the exact DB columns
 * (`taxCode`, `taxRate`, `taxAmount`) and single-row `splits` payload expected by
 * `postBankRow()` / `computeSplitTaxes()`.
 */
export function buildBankingTaxStamp(input: {
  taxCode?: string | null;
  categoryCode: string;
  amount: number;
}): BankingTaxStamp {
  const gross = Math.abs(Number(input.amount) || 0);
  const preset = getBankingTaxPreset(input.taxCode);
  if (!preset || !preset.code) {
    return {
      taxCode: null,
      taxRate: null,
      taxAmount: null,
      netAmount: round2(gross),
      splits: null,
    };
  }

  if (preset.ratePct <= 0 || !preset.province) {
    return {
      taxCode: preset.code,
      taxRate: 0,
      taxAmount: 0,
      netAmount: round2(gross),
      splits: null,
    };
  }

  const taxAmount = inclusiveTaxAmount(gross, preset.ratePct);
  const netAmount = round2(gross - taxAmount);
  const split: SplitLine = {
    categoryCode: input.categoryCode,
    amount: gross,
    taxCode: preset.code,
    taxRate: null,
    taxInclusive: preset.inclusive,
    taxProvince: preset.province,
    taxRecoverable: preset.recoverable,
  };

  return {
    taxCode: preset.code,
    taxRate: preset.ratePct,
    taxAmount,
    netAmount,
    splits: [split],
  };
}
