/**
 * Canadian banking tax-code presets & inclusive GST/HST/ITC split builder (P1-3).
 *
 * Pure, browser-safe module (zero DB imports) shared by Banking row categorization,
 * Bulk Categorize, Bank Rules, and Post-to-GL so every surface computes identical
 * Net + GST/ITC splits using `src/lib/banking/splits.ts`.
 */

import { exclusiveTaxAmount, inclusiveTaxAmount, round2, type SplitLine } from './splits';

export interface BankingTaxPreset {
  code: string;
  label: string;
  shortLabel: string;
  ratePct: number;
  province: string | null;
  inclusive: boolean;
  recoverable: boolean;
  treatment: 'taxable' | 'zero_rated' | 'exempt' | 'out_of_scope' | 'unset';
}

export const BANKING_TAX_PRESETS: readonly BankingTaxPreset[] = [
  { code: '', label: 'Select tax code…', shortLabel: 'Unset', ratePct: 0, province: null, inclusive: true, recoverable: false, treatment: 'unset' },
  { code: 'GST5', label: 'GST 5% (AB / NT / NU / YT)', shortLabel: 'GST 5%', ratePct: 5, province: 'AB', inclusive: true, recoverable: true, treatment: 'taxable' },
  { code: 'HST13', label: 'HST 13% (ON)', shortLabel: 'HST 13%', ratePct: 13, province: 'ON', inclusive: true, recoverable: true, treatment: 'taxable' },
  { code: 'HST15', label: 'HST 15% (NS / NB / NL / PE)', shortLabel: 'HST 15%', ratePct: 15, province: 'NS', inclusive: true, recoverable: true, treatment: 'taxable' },
  { code: 'GST_PST_BC', label: 'GST 5% + PST 7% (BC)', shortLabel: 'BC 12%', ratePct: 12, province: 'BC', inclusive: true, recoverable: true, treatment: 'taxable' },
  { code: 'GST_PST_SK', label: 'GST 5% + PST 6% (SK)', shortLabel: 'SK 11%', ratePct: 11, province: 'SK', inclusive: true, recoverable: true, treatment: 'taxable' },
  { code: 'GST_RST_MB', label: 'GST 5% + RST 7% (MB)', shortLabel: 'MB 12%', ratePct: 12, province: 'MB', inclusive: true, recoverable: true, treatment: 'taxable' },
  { code: 'GST_QST_QC', label: 'GST 5% + QST 9.975% (QC)', shortLabel: 'QC 14.975%', ratePct: 14.975, province: 'QC', inclusive: true, recoverable: true, treatment: 'taxable' },
  { code: 'ZERO_RATED', label: 'Zero-rated (0% — exports/groceries)', shortLabel: 'Zero-rated', ratePct: 0, province: null, inclusive: true, recoverable: false, treatment: 'zero_rated' },
  { code: 'EXEMPT', label: 'Exempt (0% — interest/insurance/property tax)', shortLabel: 'Exempt', ratePct: 0, province: null, inclusive: true, recoverable: false, treatment: 'exempt' },
  { code: 'OUT_OF_SCOPE', label: 'Out of scope (0% — transfers/payroll/owner)', shortLabel: 'Out of scope', ratePct: 0, province: null, inclusive: true, recoverable: false, treatment: 'out_of_scope' },
  { code: 'NO_TAX', label: 'No tax (0% — non-taxable)', shortLabel: 'No tax', ratePct: 0, province: null, inclusive: true, recoverable: false, treatment: 'out_of_scope' },
] as const;

const PRESET_MAP = new Map<string, BankingTaxPreset>(
  BANKING_TAX_PRESETS.map((p) => [p.code, p]),
);

export function getBankingTaxPreset(code: string | null | undefined): BankingTaxPreset | null {
  if (!code) return null;
  return PRESET_MAP.get(code.trim().toUpperCase()) ?? null;
}

export function provinceDefaultTaxCode(province?: string | null): string {
  switch ((province || '').toUpperCase()) {
    case 'ON': return 'HST13';
    case 'NS':
    case 'NB':
    case 'NL':
    case 'PE': return 'HST15';
    case 'BC': return 'GST_PST_BC';
    case 'SK': return 'GST_PST_SK';
    case 'MB': return 'GST_RST_MB';
    case 'QC': return 'GST_QST_QC';
    case 'AB':
    case 'NT':
    case 'NU':
    case 'YT':
    default:
      return 'GST5';
  }
}

export interface BankingTaxStamp {
  taxCode: string | null;
  taxRate: number | null;
  taxAmount: number | null;
  netAmount: number;
  recoverableAmount: number;
  nonrecoverableAmount: number;
  recoveryPercent: number;
  taxInclusive: boolean;
  splits: SplitLine[] | null;
}

/**
 * Resolve a preset code (e.g. `GST5`, `HST13`, `EXEMPT`, `ZERO_RATED`, `NO_TAX`)
 * into DB columns (`taxCode`, `taxRate`, `taxAmount`) and single-row `splits` payload
 * supporting inclusive/exclusive mode and partial ITC recovery % (e.g. 50% meals).
 */
export function buildBankingTaxStamp(input: {
  taxCode?: string | null;
  categoryCode: string;
  amount: number;
  taxInclusive?: boolean;
  recoveryPercent?: number | null;
  taxProvince?: string | null;
}): BankingTaxStamp {
  const gross = Math.abs(Number(input.amount) || 0);
  const preset = getBankingTaxPreset(input.taxCode);
  const taxInclusive = input.taxInclusive ?? true;
  const recoveryPct = input.recoveryPercent != null
    ? Math.max(0, Math.min(100, Number(input.recoveryPercent)))
    : (preset?.recoverable ? 100 : 0);

  if (!preset || !preset.code) {
    return {
      taxCode: null,
      taxRate: null,
      taxAmount: null,
      netAmount: round2(gross),
      recoverableAmount: 0,
      nonrecoverableAmount: 0,
      recoveryPercent: 0,
      taxInclusive,
      splits: null,
    };
  }

  if (preset.ratePct <= 0 || !preset.province) {
    return {
      taxCode: preset.code,
      taxRate: 0,
      taxAmount: 0,
      netAmount: round2(gross),
      recoverableAmount: 0,
      nonrecoverableAmount: 0,
      recoveryPercent: 0,
      taxInclusive,
      splits: null,
    };
  }

  const taxAmount = taxInclusive
    ? inclusiveTaxAmount(gross, preset.ratePct)
    : exclusiveTaxAmount(gross, preset.ratePct);
  const netAmount = taxInclusive ? round2(gross - taxAmount) : round2(gross);
  const recoverableAmount = round2(taxAmount * (recoveryPct / 100));
  const nonrecoverableAmount = round2(taxAmount - recoverableAmount);

  const split: SplitLine = {
    categoryCode: input.categoryCode,
    amount: taxInclusive ? gross : round2(gross + taxAmount),
    taxCode: preset.code,
    taxRate: null,
    taxInclusive,
    taxProvince: input.taxProvince || preset.province,
    taxRecoverable: recoveryPct > 0,
    taxRecoveryPercent: recoveryPct,
  };

  return {
    taxCode: preset.code,
    taxRate: preset.ratePct,
    taxAmount,
    netAmount,
    recoverableAmount,
    nonrecoverableAmount,
    recoveryPercent: recoveryPct,
    taxInclusive,
    splits: [split],
  };
}

const ACCOUNT_EXEMPT_OR_OUT_OF_SCOPE_RE = /\b(bank\s*fees?|service\s*charges?|bank\s*charges?|interest|loans?|mortgages?|property\s*tax|municipal\s*tax|insurance|payroll|wages?|salary|salaries|cpp|ei\b|income\s*tax|corporate\s*tax|dividends?|owner|shareholder|draws?|transfers?|retained\s*earnings|opening\s*balance)\b/i;
const ACCOUNT_OUT_OF_SCOPE_RE = /\b(payroll|wages?|salary|salaries|cpp|ei\b|income\s*tax|corporate\s*tax|dividends?|owner|shareholder|draws?|transfers?|loan\s*principal|retained\s*earnings|opening\s*balance)\b/i;
const MEALS_RE = /\b(meal|meals|entertainment|restaurant|dining|catering)\b/i;

export interface SuggestedTaxDefault {
  taxCode: string;
  recoveryPercent: number;
  taxInclusive: boolean;
  reason: string;
}

/**
 * Pure, general default tax-code suggester driven by company province/registration,
 * selected GL account metadata, and transaction description.
 *
 * Account metadata (type, code, name, detailType) takes precedence over raw bank
 * description words (e.g. an Interac e-Transfer payment for 4100 Service Revenue
 * or a debit purchase for 6700 Meals must NOT be forced to OUT_OF_SCOPE just
 * because the bank memo contains "transfer" or "fee").
 */
export function suggestDefaultTaxCode(input: {
  companyProvince?: string | null;
  hasActiveRegistration: boolean;
  accountCode?: string | null;
  accountName?: string | null;
  accountType?: string | null;
  detailType?: string | null;
  description?: string | null;
}): SuggestedTaxDefault {
  const accountType = (input.accountType || '').trim().toLowerCase();
  const accountText = `${input.accountName || ''} ${input.detailType || ''}`.trim();
  const descriptionText = (input.description || '').trim();
  const code = (input.accountCode || '').trim();
  const isOperating = accountType === 'income' || accountType === 'expense';

  // 1. Account-level exempt / out-of-scope rules (e.g. Bank Fees, Interest, Insurance,
  //    Property Tax, Payroll, Loans, Equity, Transfers).
  //    Only inspect raw bank description for exempt/out-of-scope when no operating
  //    account metadata was provided.
  const exemptSource = isOperating ? accountText : `${accountText} ${descriptionText}`;
  if (
    ACCOUNT_EXEMPT_OR_OUT_OF_SCOPE_RE.test(exemptSource) ||
    code.startsWith('24') ||
    code.startsWith('25') ||
    accountType === 'equity'
  ) {
    const isOutOfScope =
      ACCOUNT_OUT_OF_SCOPE_RE.test(exemptSource) ||
      code.startsWith('24') ||
      code.startsWith('25') ||
      accountType === 'equity';
    return {
      taxCode: isOutOfScope ? 'OUT_OF_SCOPE' : 'EXEMPT',
      recoveryPercent: 0,
      taxInclusive: true,
      reason: isOutOfScope
        ? 'Defaulted to Out of scope (payroll, loan, equity, or transfer)'
        : 'Defaulted to Exempt (interest, insurance, bank fees, or property tax)',
    };
  }

  // 2. Balance-sheet / non-operating accounts default to Out of scope.
  if (accountType && !isOperating) {
    return {
      taxCode: 'OUT_OF_SCOPE',
      recoveryPercent: 0,
      taxInclusive: true,
      reason: 'Balance-sheet / non-operating account default',
    };
  }

  // 3. No active registration or province configured -> NO_TAX.
  if (!input.hasActiveRegistration && !input.companyProvince) {
    return {
      taxCode: 'NO_TAX',
      recoveryPercent: 0,
      taxInclusive: true,
      reason: 'No active GST/HST registration or province configured in Tax Setup',
    };
  }

  const defaultCode = provinceDefaultTaxCode(input.companyProvince);

  // 4. Meals & entertainment expense -> 50% CRA ITC recovery limit.
  if (accountType === 'expense' && (MEALS_RE.test(accountText) || MEALS_RE.test(descriptionText))) {
    return {
      taxCode: defaultCode,
      recoveryPercent: 50,
      taxInclusive: true,
      reason: 'CRA 50% ITC limit on meals & entertainment',
    };
  }

  // 5. Standard taxable operating revenue or expense -> company province default.
  if (isOperating) {
    return {
      taxCode: defaultCode,
      recoveryPercent: 100,
      taxInclusive: true,
      reason: `Company default (${input.companyProvince || 'Federal'} ${defaultCode})`,
    };
  }

  return {
    taxCode: 'OUT_OF_SCOPE',
    recoveryPercent: 0,
    taxInclusive: true,
    reason: 'Balance-sheet / non-operating account default',
  };
}

export interface TaxSetupCompleteness {
  complete: boolean;
  missingFields: string[];
  hasRegistrationNumber: boolean;
  hasProvince: boolean;
  hasFilingFrequency: boolean;
  hasFiscalYearStart: boolean;
  hasTaxAccounts: boolean;
}

export function assessTaxSetupCompleteness(input: {
  registrationNumber?: string | null;
  gstNumber?: string | null;
  province?: string | null;
  filingFrequency?: string | null;
  fiscalYearStart?: string | Date | null;
  validFrom?: string | Date | null;
  outputAccountMapped?: boolean;
  recoverableAccountMapped?: boolean;
  workpaperIssues?: string[] | null;
}): TaxSetupCompleteness {
  const hasRegistrationNumber = Boolean((input.registrationNumber || input.gstNumber || '').trim());
  const hasProvince = Boolean((input.province || '').trim());
  const hasFilingFrequency = Boolean((input.filingFrequency || '').trim());
  const hasFiscalYearStart = Boolean(input.fiscalYearStart);
  const hasValidFrom = Boolean(input.validFrom);
  const hasTaxAccounts = Boolean(input.outputAccountMapped && input.recoverableAccountMapped);

  const missingFields: string[] = [];
  if (!hasRegistrationNumber) missingFields.push('CRA Business / GST-HST Registration Number (BN/RT)');
  if (!hasProvince) missingFields.push('Province / Jurisdiction');
  if (!hasFilingFrequency) missingFields.push('Filing Frequency (monthly / quarterly / annual)');
  if (!hasFiscalYearStart) missingFields.push('Fiscal Year Start / End');
  if (hasRegistrationNumber && !hasValidFrom) missingFields.push('Registration Valid-From Date');
  if (!hasTaxAccounts) missingFields.push('Tax Control Accounts (2300 Output & 2310 ITC Recoverable)');
  if (missingFields.length === 0 && Array.isArray(input.workpaperIssues) && input.workpaperIssues.length > 0) {
    for (const issue of input.workpaperIssues) {
      if (issue && !missingFields.includes(issue)) missingFields.push(issue);
    }
  }

  return {
    complete: missingFields.length === 0,
    missingFields,
    hasRegistrationNumber,
    hasProvince,
    hasFilingFrequency,
    hasFiscalYearStart,
    hasTaxAccounts,
  };
}

/**
 * Shared adapter that reads the exact JSON payload returned by GET /api/tax/setup
 * (`TaxSetupView`) and `/api/companies` so Banking, Rules, and Tax Setup never
 * contradict each other on mapped accounts (2300/2310) or readiness.
 */
export function assessTaxSetupFromApiPayload(
  taxSetupData: any,
  activeCompany?: { province?: string | null; gstNumber?: string | null; fiscalYearStart?: string | Date | null } | null,
): {
  completeness: TaxSetupCompleteness;
  province: string | null;
  hasActiveRegistration: boolean;
} {
  const registrations = Array.isArray(taxSetupData?.registrations) ? taxSetupData.registrations : [];
  const activeReg =
    registrations.find((r: any) => r.regime === 'gst_hst' && r.active) ||
    registrations.find((r: any) => r.active) ||
    registrations[0] ||
    null;

  const cfg = taxSetupData?.configuration ?? null;
  const mappings = cfg?.mappings ?? null;
  const outputAccountMapped = Boolean(
    mappings?.gstHstOutput?.id ||
      cfg?.gstHstOutputAccount?.id ||
      cfg?.gstHstOutputAccountId,
  );
  const recoverableAccountMapped = Boolean(
    mappings?.gstHstRecoverable?.id ||
      cfg?.gstHstRecoverableAccount?.id ||
      cfg?.gstHstRecoverableAccountId,
  );

  const workpaperReadiness = taxSetupData?.workpaperReadiness ?? null;
  const workpaperIssues: string[] =
    workpaperReadiness && workpaperReadiness.ready === false && Array.isArray(workpaperReadiness.issues)
      ? workpaperReadiness.issues.map((i: any) => (typeof i === 'string' ? i : i?.message)).filter(Boolean)
      : [];

  const province =
    activeReg?.province ??
    taxSetupData?.company?.province ??
    activeCompany?.province ??
    null;
  const fiscalYearStart =
    taxSetupData?.company?.fiscalYearStart ??
    activeCompany?.fiscalYearStart ??
    null;
  const gstNumber =
    taxSetupData?.company?.gstNumber ??
    activeCompany?.gstNumber ??
    null;

  const completeness = assessTaxSetupCompleteness({
    registrationNumber: activeReg?.registrationNumber ?? null,
    gstNumber,
    province,
    filingFrequency: activeReg?.filingFrequency ?? null,
    fiscalYearStart,
    validFrom: activeReg?.validFrom ?? null,
    outputAccountMapped,
    recoverableAccountMapped,
    workpaperIssues,
  });

  return {
    completeness,
    province,
    hasActiveRegistration: Boolean(activeReg?.active || gstNumber),
  };
}


