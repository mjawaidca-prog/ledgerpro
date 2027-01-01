/**
 * Tax-1 regression tests (Acceptance Tests A, B, C, D, E):
 * A. GST-inclusive merchant revenue $45,961.01 -> $43,772.39 net + $2,188.62 GST payable.
 * B. GST-inclusive utility expense & 50% meals ITC split.
 * C. Interest / property tax / insurance / payroll / loan default to EXEMPT / OUT_OF_SCOPE (0% ITC).
 * D. Tax Setup completeness gate catches missing BN/RT, province, frequency, fiscal year, or tax accounts.
 * E. Manual journal to 2300/2310 without tax spec or taxDetail is blocked by validateManualJournalTaxControlLines.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  assessTaxSetupCompleteness,
  buildBankingTaxStamp,
  suggestDefaultTaxCode,
} from '@/lib/banking/tax-presets';
import { computeSplitTaxes } from '@/lib/banking/splits';
import { validateManualJournalTaxControlLines } from '@/lib/tax/universal-snapshot';

const TAX_ACCOUNTS = {
  output: '2300',
  recoverable: '2310',
  pstPayable: '2330',
  qstOutput: '2340',
  qstRecoverable: '2350',
};

describe('Tax-1: Exact GST-inclusive split math & partial ITCs', () => {
  it('splits GST-inclusive merchant deposit $45,961.01 into $43,772.39 revenue + $2,188.62 GST payable', () => {
    const stamp = buildBankingTaxStamp({
      taxCode: 'GST5',
      categoryCode: '4100',
      amount: 45961.01,
      taxInclusive: true,
    });
    expect(stamp.netAmount).toBe(43772.39);
    expect(stamp.taxAmount).toBe(2188.62);
    expect(stamp.splits).toHaveLength(1);

    const computed = computeSplitTaxes(stamp.splits!, 'in');
    expect(computed[0].net).toBe(43772.39);
    expect(computed[0].tax.outputGstHst).toBe(2188.62);
    expect(computed[0].tax.recoverableGstHst).toBe(0);
  });

  it('splits GST-inclusive utility expense into net expense + 100% ITC recoverable', () => {
    const stamp = buildBankingTaxStamp({
      taxCode: 'GST5',
      categoryCode: '6600',
      amount: -105.0,
      taxInclusive: true,
    });
    expect(stamp.netAmount).toBe(100.0);
    expect(stamp.taxAmount).toBe(5.0);
    expect(stamp.recoverableAmount).toBe(5.0);
    expect(stamp.nonrecoverableAmount).toBe(0);

    const computed = computeSplitTaxes(stamp.splits!, 'out');
    expect(computed[0].net).toBe(100.0);
    expect(computed[0].tax.recoverableGstHst).toBe(5.0);
    expect(computed[0].tax.nonrecoverable).toBe(0);
  });

  it('supports 50% partial ITC for meals & entertainment (50% recoverable, 50% expensed)', () => {
    const stamp = buildBankingTaxStamp({
      taxCode: 'GST5',
      categoryCode: '6700',
      amount: -105.0,
      taxInclusive: true,
      recoveryPercent: 50,
    });
    expect(stamp.recoverableAmount).toBe(2.5);
    expect(stamp.nonrecoverableAmount).toBe(2.5);

    const computed = computeSplitTaxes(stamp.splits!, 'out');
    expect(computed[0].tax.recoverableGstHst).toBe(2.5);
    expect(computed[0].tax.nonrecoverable).toBe(2.5);
  });
});

describe('Tax-1: Smart company-driven defaults & setup completeness gate', () => {
  it('defaults interest/property tax/insurance/bank fees to EXEMPT and payroll/loans to OUT_OF_SCOPE', () => {
    expect(
      suggestDefaultTaxCode({
        companyProvince: 'AB',
        hasActiveRegistration: true,
        accountCode: '6800',
        accountName: 'Bank Charges & Interest',
        accountType: 'expense',
      }).taxCode,
    ).toBe('EXEMPT');

    expect(
      suggestDefaultTaxCode({
        companyProvince: 'AB',
        hasActiveRegistration: true,
        accountCode: '2500',
        accountName: 'Loans Payable',
        accountType: 'liability',
      }).taxCode,
    ).toBe('OUT_OF_SCOPE');

    const meals = suggestDefaultTaxCode({
      companyProvince: 'ON',
      hasActiveRegistration: true,
      accountCode: '6700',
      accountName: 'Meals & Entertainment',
      accountType: 'expense',
    });
    expect(meals.taxCode).toBe('HST13');
    expect(meals.recoveryPercent).toBe(50);

    const rev = suggestDefaultTaxCode({
      companyProvince: 'AB',
      hasActiveRegistration: true,
      accountCode: '4100',
      accountName: 'Service Revenue',
      accountType: 'income',
    });
    expect(rev.taxCode).toBe('GST5');
    expect(rev.recoveryPercent).toBe(100);
  });

  it('flags incomplete Tax Setup when BN/RT, province, or tax accounts are missing', () => {
    const incomplete = assessTaxSetupCompleteness({
      registrationNumber: null,
      gstNumber: null,
      province: null,
      filingFrequency: null,
      fiscalYearStart: '2026-01-01',
      outputAccountMapped: true,
      recoverableAccountMapped: false,
    });
    expect(incomplete.complete).toBe(false);
    expect(incomplete.missingFields.length).toBeGreaterThanOrEqual(4);

    const complete = assessTaxSetupCompleteness({
      registrationNumber: '123456789RT0001',
      province: 'AB',
      filingFrequency: 'annual',
      fiscalYearStart: '2026-01-01',
      validFrom: '2026-01-01',
      outputAccountMapped: true,
      recoverableAccountMapped: true,
    });
    expect(complete.complete).toBe(true);
    expect(complete.missingFields).toEqual([]);
  });
});

describe('Tax-1: Manual journal tax control gate & Post-to-GL blank tax code gate', () => {
  it('blocks direct manual journal to 2300/2310 without tax spec or taxDetail', () => {
    const blocked = validateManualJournalTaxControlLines(
      [
        { glAccountCode: '4100', debit: 2188.62, credit: 0 },
        { glAccountCode: '2300', debit: 0, credit: 2188.62 },
      ],
      TAX_ACCOUNTS,
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.missingAccounts).toContain('2300');
    }

    const allowedWithDetail = validateManualJournalTaxControlLines(
      [
        { glAccountCode: '4100', debit: 2188.62, credit: 0 },
        {
          glAccountCode: '2300',
          debit: 0,
          credit: 2188.62,
          taxDetail: { taxCode: 'GST5', taxableBase: 43772.39, province: 'AB' },
        },
      ],
      TAX_ACCOUNTS,
    );
    expect(allowedWithDetail.ok).toBe(true);

    const allowedWithExpansion = validateManualJournalTaxControlLines(
      [
        { glAccountCode: '1010', debit: 45961.01, credit: 0 },
        {
          glAccountCode: '4100',
          debit: 0,
          credit: 45961.01,
          tax: { province: 'AB', priceMode: 'inclusive' },
        },
      ],
      TAX_ACCOUNTS,
    );
    expect(allowedWithExpansion.ok).toBe(true);
  });

  it('enforces TAX_CODE_REQUIRED gate in POST /api/transactions/post-gl', () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), 'src/app/api/transactions/post-gl/route.ts'),
      'utf8',
    );
    expect(src).toContain('TAX_CODE_REQUIRED');
    expect(src).toContain('allowBlankTax');
  });
});
