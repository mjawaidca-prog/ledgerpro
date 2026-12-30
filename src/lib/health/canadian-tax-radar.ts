/**
 * Canadian Tax Compliance & Cross-Ledger Anomaly Radar (SR&ED RND-2026-006).
 *
 * Pure deterministic rule-graph validator auditing Canadian GST/HST/QST/PST
 * bookkeeping entries against Excise Tax Act & ITA compliance rules:
 *
 *   1. `meals_itc_overclaim` — CRA ETA s. 236(1) / ITA s. 67.1 caps Meals &
 *      Entertainment ITC recovery at 50%. Flags purchase splits coded to
 *      Meals & Entertainment (GIFI 8523 or matching account name) claiming
 *      > 50% recovery, and calculates the exact dollar ITC overclaim.
 *   2. `tax_province_mismatch` — CRA ETA Schedule IX place-of-supply &
 *      statutory rate verification:
 *        (a) Stamped rate deviates by > 0.35% from canonical getTaxRate()
 *            for that province & effective date.
 *        (b) Bank/card statement explicitly names a Canadian province suffix
 *            (e.g. "HOTEL TORONTO ON", "RESTAURANT MONTREAL QC") whose
 *            recoverable GST/HST rate differs from the stamped province.
 *   3. `pst_claimed_recoverable` — BC (7% PST), SK (6% PST), and MB (7% RST)
 *      provincial sales taxes are NEVER recoverable as federal GST/HST ITCs.
 *      Flags purchase splits that claim combined GST+PST rate (11–12%) or
 *      explicit PST/RST as 100% recoverable federal ITC.
 *
 * All tax rates come from canonical `getTaxRate` (`src/lib/taxes.ts`) —
 * zero hardcoded rates, zero DB, zero LLM, 100% evidence-backed.
 */

import { getTaxRate, type Province } from '@/lib/taxes';

export interface HealthTaxLineFact {
  /** Stable identifier (e.g. `${transactionId}:${splitIndex}` or `inv:${invoiceId}`). */
  id: string;
  sourceKind: 'bank_split' | 'invoice' | 'bill';
  date: string; // YYYY-MM-DD
  description: string;
  direction: 'purchase' | 'sale';
  /** Gross or net line amount in cents (positive). */
  amountCents: number;
  categoryCode: string | null;
  categoryName: string | null;
  gifiCode: string | null;
  taxProvince: string | null;
  taxCode: string | null;
  /** Explicit tax rate % if stamped on the split/invoice (e.g. 5, 12, 13, 14.975). */
  taxRatePct: number | null;
  taxInclusive: boolean;
  taxRecoverable: boolean;
  /** Explicit fractional recovery (0–100) if set; null means boolean `taxRecoverable` governs. */
  taxRecoveryPercent: number | null;
}

export interface CanadianTaxFinding {
  ruleId: 'meals_itc_overclaim' | 'tax_province_mismatch' | 'pst_claimed_recoverable';
  stableKey: string;
  severity: 'attention' | 'look';
  title: string;
  detail: string;
  figures: { label: string; value: string }[];
  items: string[];
  href: string;
  /** Dollar impact in cents (for severity ranking). */
  impactCents: number;
}

const VALID_PROVINCES: ReadonlySet<string> = new Set([
  'AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT',
]);

const PST_PROVINCES: ReadonlySet<Province> = new Set(['BC', 'SK', 'MB']);

/** Canadian city/province descriptor cues — high precision, anchored at end of card/bank text. */
const DESCRIPTOR_PROVINCE_PATTERNS: { province: Province; re: RegExp }[] = [
  { province: 'ON', re: /\b(?:TORONTO|OTTAWA|MISSISSAUGA|HAMILTON|LONDON|WATERLOO|MARKHAM|BRAMPTON|OAKVILLE)\s+ON\b|\bON\s+CA(?:N)?$/i },
  { province: 'QC', re: /\b(?:MONTREAL|QUEBEC|LAVAL|GATINEAU|LONGUEUIL|SHERBROOKE)\s+QC\b|\bQC\s+CA(?:N)?$/i },
  { province: 'BC', re: /\b(?:VANCOUVER|VICTORIA|SURREY|BURNABY|RICHMOND|KELOWNA)\s+BC\b|\bBC\s+CA(?:N)?$/i },
  { province: 'AB', re: /\b(?:CALGARY|EDMONTON|RED\s+DEER|LETHBRIDGE|BANFF|CANMORE)\s+AB\b|\bAB\s+CA(?:N)?$/i },
  { province: 'NS', re: /\b(?:HALIFAX|DARTMOUTH|SYDNEY)\s+NS\b|\bNS\s+CA(?:N)?$/i },
  { province: 'NB', re: /\b(?:MONCTON|FREDERICTON|SAINT\s+JOHN)\s+NB\b|\bNB\s+CA(?:N)?$/i },
  { province: 'MB', re: /\b(?:WINNIPEG|BRANDON)\s+MB\b|\bMB\s+CA(?:N)?$/i },
  { province: 'SK', re: /\b(?:SASKATOON|REGINA)\s+SK\b|\bSK\s+CA(?:N)?$/i },
  { province: 'NL', re: /\b(?:ST\.?\s*JOHN'?S)\s+NL\b|\bNL\s+CA(?:N)?$/i },
  { province: 'PE', re: /\b(?:CHARLOTTETOWN)\s+PE\b|\bPE\s+CA(?:N)?$/i },
];

export function detectDescriptorProvince(description: string): Province | null {
  const s = (description ?? '').trim();
  if (!s) return null;
  for (const p of DESCRIPTOR_PROVINCE_PATTERNS) {
    if (p.re.test(s)) return p.province;
  }
  return null;
}

export function isMealsAndEntertainmentAccount(
  gifiCode: string | null | undefined,
  categoryName: string | null | undefined,
): boolean {
  if (gifiCode?.trim() === '8523') return true;
  if (!categoryName) return false;
  return /\b(meals?|entertainment|client\s+dining|restaurant)\b/i.test(categoryName);
}

function asProvince(code: string | null | undefined): Province | null {
  if (!code) return null;
  const upper = code.trim().toUpperCase();
  return VALID_PROVINCES.has(upper) ? (upper as Province) : null;
}

function moneyCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  return `${sign}$${(Math.abs(cents) / 100).toLocaleString('en-CA', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/** Recoverable federal/harmonized GST/HST (+ QC QST ITR) rate % for a province on a given date. */
function recoverableTaxPctForProvince(province: Province, date: string): number {
  const rate = getTaxRate(province, date);
  // In QC, rate.pst stores QST (9.975%), which is recoverable as ITR; BC/SK/MB PST is never recoverable.
  const qst = province === 'QC' ? rate.pst : 0;
  return Number((rate.gst + rate.hst + qst).toFixed(3));
}

/** Total combined statutory sales tax rate % (including non-recoverable PST/RST). */
function combinedStatutoryPctForProvince(province: Province, date: string): number {
  const rate = getTaxRate(province, date);
  return Number(rate.totalRate.toFixed(3));
}

/**
 * Audit a batch of tax-bearing lines for Canadian CRA compliance anomalies.
 * Returns findings ordered by dollar impact descending, capped per rule.
 */
export function evaluateCanadianTaxRadar(
  lines: readonly HealthTaxLineFact[],
  companyProvince: string | null | undefined,
  maxPerRule = 10,
): CanadianTaxFinding[] {
  const homeProv = asProvince(companyProvince);
  const mealsHits: CanadianTaxFinding[] = [];
  const pstHits: CanadianTaxFinding[] = [];
  const provinceHits: CanadianTaxFinding[] = [];

  for (const line of lines) {
    if (line.amountCents <= 0) continue;
    const stampedProv = asProvince(line.taxProvince);
    const effectiveProv = stampedProv ?? homeProv;

    const effectiveRecoveryPct =
      line.taxRecoveryPercent !== null && line.taxRecoveryPercent !== undefined
        ? line.taxRecoveryPercent
        : line.taxRecoverable
          ? 100
          : 0;

    // ── Rule 1: CRA 50% Meals & Entertainment ITC Recapture ──────────
    if (
      line.direction === 'purchase' &&
      isMealsAndEntertainmentAccount(line.gifiCode, line.categoryName) &&
      effectiveRecoveryPct > 50 &&
      effectiveProv
    ) {
      const recPct = recoverableTaxPctForProvince(effectiveProv, line.date);
      if (recPct > 0) {
        const taxCents = line.taxInclusive
          ? Math.round(line.amountCents - line.amountCents / (1 + recPct / 100))
          : Math.round(line.amountCents * (recPct / 100));
        const claimedItcCents = Math.round(taxCents * (effectiveRecoveryPct / 100));
        const allowedItcCents = Math.round(taxCents * 0.5);
        const overclaimCents = Math.max(0, claimedItcCents - allowedItcCents);

        if (overclaimCents >= 50) {
          mealsHits.push({
            ruleId: 'meals_itc_overclaim',
            stableKey: `${line.id}:${effectiveRecoveryPct}`,
            severity: 'attention',
            title: `Meals & entertainment ITC exceeds CRA 50% cap — ${line.description.slice(0, 48)}`,
            detail:
              `Under CRA ETA s. 236(1) / ITA s. 67.1, Input Tax Credits on Meals & Entertainment (${line.categoryName ?? line.categoryCode ?? 'GIFI 8523'}) ` +
              `are capped at 50%. This ${line.date} entry claims ${effectiveRecoveryPct}% ITC (${moneyCents(claimedItcCents)} vs. ${moneyCents(allowedItcCents)} allowed), ` +
              `overstating ITCs by ${moneyCents(overclaimCents)}.`,
            figures: [
              { label: 'Claimed ITC', value: `${effectiveRecoveryPct}% (${moneyCents(claimedItcCents)})` },
              { label: 'CRA 50% Cap', value: moneyCents(allowedItcCents) },
              { label: 'Overclaim', value: moneyCents(overclaimCents) },
            ],
            items: [
              `${line.date} — ${line.description} — ${moneyCents(line.amountCents)} (${effectiveProv}, ${line.categoryCode ?? ''} ${line.categoryName ?? ''})`,
            ],
            href: '/reports/gst-hst-return',
            impactCents: overclaimCents,
          });
        }
      }
    }

    // ── Rule 2: Non-Recoverable PST / RST Claimed as Federal ITC ─────
    if (line.direction === 'purchase' && effectiveRecoveryPct > 0) {
      const explicitPstCode = Boolean(line.taxCode && /\b(PST|RST)\b/i.test(line.taxCode));
      const provIsPst = stampedProv !== null && PST_PROVINCES.has(stampedProv);
      const rateInfo = stampedProv ? getTaxRate(stampedProv, line.date) : null;
      const combinedPct = rateInfo ? Number(rateInfo.totalRate.toFixed(3)) : null;
      const gstOnlyPct = rateInfo ? Number(rateInfo.gst.toFixed(3)) : null;
      const pstRatePct = rateInfo && provIsPst ? Number(rateInfo.pst.toFixed(3)) : 0;

      // Case A: Explicit PST/RST tax code marked recoverable
      // Case B: BC/SK/MB purchase with explicit taxRatePct matching combined GST+PST (e.g. 12% BC, 11% SK, 12% MB)
      //         marked recoverable without separating the non-recoverable PST component
      const combinedClaimedAsItc =
        provIsPst &&
        combinedPct !== null &&
        gstOnlyPct !== null &&
        line.taxRatePct !== null &&
        Math.abs(line.taxRatePct - combinedPct) <= 0.25 &&
        !line.taxCode?.toLowerCase().includes('tax —'); // simple-path "Tax — BC" splits PST automatically

      if (explicitPstCode || combinedClaimedAsItc) {
        const pstPortionPct = pstRatePct > 0 ? pstRatePct : (line.taxRatePct ?? 7);
        const improperItcCents = line.taxInclusive
          ? Math.round(line.amountCents * (pstPortionPct / (100 + (combinedPct ?? pstPortionPct))))
          : Math.round(line.amountCents * (pstPortionPct / 100));

        if (improperItcCents >= 50) {
          pstHits.push({
            ruleId: 'pst_claimed_recoverable',
            stableKey: `${line.id}:${line.taxCode ?? line.taxRatePct}`,
            severity: 'attention',
            title: `Non-recoverable PST/RST claimed as ITC — ${line.description.slice(0, 48)}`,
            detail:
              `Provincial sales tax (${stampedProv ?? 'BC/SK/MB'} PST/RST) is never recoverable as a federal GST/HST Input Tax Credit and must be expensed. ` +
              `This ${line.date} entry marks ${line.taxCode ?? `${line.taxRatePct}%`} as ${effectiveRecoveryPct}% recoverable (~${moneyCents(improperItcCents)} improper ITC).`,
            figures: [
              { label: 'Province', value: stampedProv ?? 'PST province' },
              { label: 'Tax Code / Rate', value: line.taxCode ?? `${line.taxRatePct}%` },
              { label: 'Est. Improper ITC', value: moneyCents(improperItcCents) },
            ],
            items: [`${line.date} — ${line.description} — ${moneyCents(line.amountCents)}`],
            href: '/reports/gst-hst-return',
            impactCents: improperItcCents,
          });
        }
      }
    }

    // ── Rule 3: Inter-Provincial Place-of-Supply / Statutory Rate Mismatch ──
    if (stampedProv) {
      const rateInfo = getTaxRate(stampedProv, line.date);
      const statutoryCombined = combinedStatutoryPctForProvince(stampedProv, line.date);
      const statutoryGstHst = Number((rateInfo.gst + rateInfo.hst).toFixed(3));

      // (a) Explicit taxRatePct deviates from both combined statutory AND federal GST/HST-only rate
      if (line.taxRatePct !== null && line.taxRatePct > 0) {
        const matchesCombined = Math.abs(line.taxRatePct - statutoryCombined) <= 0.35;
        const matchesGstOnly = Math.abs(line.taxRatePct - statutoryGstHst) <= 0.35;
        if (!matchesCombined && !matchesGstOnly) {
          const deltaPct = Math.abs(line.taxRatePct - statutoryCombined);
          const impactCents = Math.round(line.amountCents * (deltaPct / 100));
          provinceHits.push({
            ruleId: 'tax_province_mismatch',
            stableKey: `rate:${line.id}:${stampedProv}:${line.taxRatePct}`,
            severity: 'attention',
            title: `Tax rate (${line.taxRatePct}%) does not match ${stampedProv} statutory rate (${statutoryCombined}%)`,
            detail:
              `The ${line.date} ${line.sourceKind === 'invoice' ? 'invoice' : 'entry'} is coded to ${stampedProv} at ${line.taxRatePct}%, ` +
              `but the statutory rate for ${stampedProv} on ${line.date} is ${statutoryCombined}%` +
              (statutoryGstHst !== statutoryCombined ? ` (or ${statutoryGstHst}% GST-only)` : '') +
              `. Verify place-of-supply and effective tax rate.`,
            figures: [
              { label: 'Applied Rate', value: `${line.taxRatePct}%` },
              { label: `${stampedProv} Statutory`, value: `${statutoryCombined}%` },
              { label: 'Line Amount', value: moneyCents(line.amountCents) },
            ],
            items: [`${line.date} — ${line.description} — ${moneyCents(line.amountCents)}`],
            href: line.sourceKind === 'invoice' ? '/invoices' : '/reports/gst-hst-return',
            impactCents,
          });
          continue;
        }
      }

      // (b) Statement descriptor explicitly names a different Canadian province with a different GST/HST rate
      if (line.direction === 'purchase') {
        const descProv = detectDescriptorProvince(line.description);
        if (descProv && descProv !== stampedProv) {
          const descRecPct = recoverableTaxPctForProvince(descProv, line.date);
          const stampedRecPct = recoverableTaxPctForProvince(stampedProv, line.date);
          if (Math.abs(descRecPct - stampedRecPct) >= 1) {
            const diffCents = Math.round(line.amountCents * (Math.abs(descRecPct - stampedRecPct) / 100));
            provinceHits.push({
              ruleId: 'tax_province_mismatch',
              stableKey: `pos:${line.id}:${stampedProv}:${descProv}`,
              severity: 'look',
              title: `Possible place-of-supply mismatch (${stampedProv} coded vs. ${descProv} in statement)`,
              detail:
                `The bank descriptor "${line.description}" indicates a supply in ${descProv} (${descRecPct}% recoverable tax), ` +
                `but this entry was stamped as ${stampedProv} (${stampedRecPct}%). ` +
                `Check the receipt to confirm whether ${descProv} tax was paid (~${moneyCents(diffCents)} ITC difference).`,
              figures: [
                { label: 'Stamped Province', value: `${stampedProv} (${stampedRecPct}%)` },
                { label: 'Statement Location', value: `${descProv} (${descRecPct}%)` },
                { label: 'Est. Tax Difference', value: moneyCents(diffCents) },
              ],
              items: [`${line.date} — ${line.description} — ${moneyCents(line.amountCents)}`],
              href: '/banking',
              impactCents: diffCents,
            });
          }
        }
      }
    }
  }

  const byImpact = (a: CanadianTaxFinding, b: CanadianTaxFinding) => b.impactCents - a.impactCents;
  return [
    ...mealsHits.sort(byImpact).slice(0, maxPerRule),
    ...pstHits.sort(byImpact).slice(0, maxPerRule),
    ...provinceHits.sort(byImpact).slice(0, maxPerRule),
  ];
}
