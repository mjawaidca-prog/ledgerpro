import {
  assessTaxSetupFromApiPayload,
  buildBankingTaxStamp,
  suggestDefaultTaxCode,
} from '@/lib/banking/tax-presets';
import { canRuleAutoPost } from '@/lib/banking/rules';
import { validateManualJournalTaxControlLines } from '@/lib/tax/universal-snapshot';

describe('Tax-4: Tax Setup banner alignment, smart defaults, bank rules tax gate, and journal tax gate', () => {
  describe('1. assessTaxSetupFromApiPayload aligns with TaxSetupView.configuration.mappings', () => {
    it('reports complete when configuration.mappings has 2300/2310 and registration is active/reviewed', () => {
      const apiPayload = {
        company: {
          id: 'comp_1',
          province: 'AB',
          gstNumber: '123456789RT0001',
          fiscalYearStart: '2026-01-01',
        },
        configuration: {
          id: 'cfg_1',
          enabled: true,
          mappings: {
            gstHstOutput: { id: 'coa_2300', code: '2300', name: 'GST/HST Payable', type: 'liability', active: true },
            gstHstRecoverable: { id: 'coa_2310', code: '2310', name: 'GST/HST ITC', type: 'asset', active: true },
            qstOutput: null,
            qstRecoverable: null,
            pstRstPayable: null,
            rounding: null,
            clearing: null,
          },
        },
        registrations: [
          {
            id: 'reg_1',
            regime: 'gst_hst',
            registrationNumber: '123456789RT0001',
            province: 'AB',
            filingFrequency: 'annual',
            validFrom: '2026-01-01',
            active: true,
            reviewed: true,
          },
        ],
        workpaperReadiness: { ready: true, issues: [] },
      };

      const res = assessTaxSetupFromApiPayload(apiPayload);
      expect(res.completeness.complete).toBe(true);
      expect(res.completeness.hasTaxAccounts).toBe(true);
      expect(res.completeness.missingFields).toEqual([]);
      expect(res.province).toBe('AB');
      expect(res.hasActiveRegistration).toBe(true);
    });

    it('surfaces exact workpaperReadiness issue when 2300/2310 are mapped but registration is not reviewed', () => {
      const apiPayload = {
        company: { province: 'ON', fiscalYearStart: '2026-04-01' },
        configuration: {
          enabled: true,
          mappings: {
            gstHstOutput: { id: 'coa_2300', code: '2300' },
            gstHstRecoverable: { id: 'coa_2310', code: '2310' },
          },
        },
        registrations: [
          {
            regime: 'gst_hst',
            registrationNumber: '987654321RT0001',
            province: 'ON',
            filingFrequency: 'quarterly',
            validFrom: '2026-04-01',
            active: true,
            reviewed: false,
          },
        ],
        workpaperReadiness: {
          ready: false,
          issues: [{ code: 'unreviewed_registration', message: 'Active GST/HST registration is not yet marked reviewed.' }],
        },
      };

      const res = assessTaxSetupFromApiPayload(apiPayload);
      expect(res.completeness.complete).toBe(false);
      expect(res.completeness.hasTaxAccounts).toBe(true);
      expect(res.completeness.missingFields).toContain('Active GST/HST registration is not yet marked reviewed.');
    });

    it('reports missing 2300/2310 when configuration mappings are absent', () => {
      const res = assessTaxSetupFromApiPayload({
        company: { province: 'BC', fiscalYearStart: '2026-01-01' },
        configuration: null,
        registrations: [],
      });
      expect(res.completeness.complete).toBe(false);
      expect(res.completeness.hasTaxAccounts).toBe(false);
      expect(res.completeness.missingFields.some((m) => m.includes('2300'))).toBe(true);
    });
  });

  describe('2. suggestDefaultTaxCode prioritizes operating account metadata over bank-rail memos', () => {
    it('defaults 4100 Service Revenue to GST5 even when bank memo contains INTERAC E-TRANSFER', () => {
      const res = suggestDefaultTaxCode({
        companyProvince: 'AB',
        hasActiveRegistration: true,
        accountCode: '4100',
        accountName: 'Service Revenue',
        accountType: 'income',
        description: 'INTERAC E-TRANSFER RECEIVED',
      });
      expect(res.taxCode).toBe('GST5');
      expect(res.recoveryPercent).toBe(100);
    });

    it('defaults 6700 Meals & Entertainment to GST5 + 50% ITC even when bank memo contains TRANSFER or FEE', () => {
      const res = suggestDefaultTaxCode({
        companyProvince: 'AB',
        hasActiveRegistration: true,
        accountCode: '6700',
        accountName: 'Meals & Entertainment',
        accountType: 'expense',
        description: 'DEBIT TRANSFER RESTAURANT FEE',
      });
      expect(res.taxCode).toBe('GST5');
      expect(res.recoveryPercent).toBe(50);

      const stamp = buildBankingTaxStamp({
        taxCode: res.taxCode,
        categoryCode: '6700',
        amount: -105,
        recoveryPercent: res.recoveryPercent,
      });
      expect(stamp.taxAmount).toBe(5);
      expect(stamp.recoverableAmount).toBe(2.5);
      expect(stamp.nonrecoverableAmount).toBe(2.5);
    });

    it('defaults 6900 Bank Fees to EXEMPT and 5300 Payroll Wages to OUT_OF_SCOPE', () => {
      const bankFee = suggestDefaultTaxCode({
        companyProvince: 'ON',
        hasActiveRegistration: true,
        accountCode: '6900',
        accountName: 'Bank Fees',
        accountType: 'expense',
        description: 'MONTHLY PLAN FEE',
      });
      expect(bankFee.taxCode).toBe('EXEMPT');
      expect(bankFee.recoveryPercent).toBe(0);

      const payroll = suggestDefaultTaxCode({
        companyProvince: 'ON',
        hasActiveRegistration: true,
        accountCode: '5300',
        accountName: 'Payroll Wages',
        accountType: 'expense',
        description: 'ADP PAYROLL',
      });
      expect(payroll.taxCode).toBe('OUT_OF_SCOPE');
    });

    it('respects provincial defaults across ON (HST13), NS (HST15), BC (GST_PST_BC), QC (GST_QST_QC)', () => {
      expect(
        suggestDefaultTaxCode({ companyProvince: 'ON', hasActiveRegistration: true, accountCode: '4100', accountName: 'Service Revenue', accountType: 'income' }).taxCode,
      ).toBe('HST13');
      expect(
        suggestDefaultTaxCode({ companyProvince: 'NS', hasActiveRegistration: true, accountCode: '4100', accountName: 'Service Revenue', accountType: 'income' }).taxCode,
      ).toBe('HST15');
      expect(
        suggestDefaultTaxCode({ companyProvince: 'BC', hasActiveRegistration: true, accountCode: '6800', accountName: 'Office Supplies', accountType: 'expense' }).taxCode,
      ).toBe('GST_PST_BC');
      expect(
        suggestDefaultTaxCode({ companyProvince: 'QC', hasActiveRegistration: true, accountCode: '6800', accountName: 'Office Supplies', accountType: 'expense' }).taxCode,
      ).toBe('GST_QST_QC');
    });
  });

  describe('3. canRuleAutoPost blocks silent auto-post on blank-tax operating rules', () => {
    it('returns false when an operating income/expense rule has autoPost=true but blank setTaxCode', () => {
      expect(canRuleAutoPost({ autoPost: true, setCategoryCode: '4100', setTaxCode: null }, 'income')).toBe(false);
      expect(canRuleAutoPost({ autoPost: true, setCategoryCode: '6400', setTaxCode: '' }, 'expense')).toBe(false);
    });

    it('returns true when an operating rule has an explicit taxCode (taxable or exempt/out-of-scope)', () => {
      expect(canRuleAutoPost({ autoPost: true, setCategoryCode: '4100', setTaxCode: 'GST5' }, 'income')).toBe(true);
      expect(canRuleAutoPost({ autoPost: true, setCategoryCode: '6900', setTaxCode: 'EXEMPT' }, 'expense')).toBe(true);
    });
  });

  describe('4. Manual journal tax control gate rejects blank taxCode or taxableBase', () => {
    it('returns an error when posting directly to 2300 or 2310 without taxDetail', () => {
      const taxAccounts = {
        output: '2300',
        recoverable: '2310',
        pstPayable: '2330',
        qstOutput: '2340',
        qstRecoverable: '2350',
      };
      const blocked = validateManualJournalTaxControlLines(
        [
          { glAccountCode: '1010', debit: 105, credit: 0 },
          { glAccountCode: '4100', debit: 0, credit: 100 },
          { glAccountCode: '2300', debit: 0, credit: 5 },
        ],
        taxAccounts,
      );
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        expect(blocked.missingAccounts).toEqual(['2300']);
        expect(blocked.message).toMatch(/2300/);
      }

      const allowed = validateManualJournalTaxControlLines(
        [
          { glAccountCode: '2310', debit: 5, credit: 0, taxDetail: { taxCode: 'GST5', taxableBase: 100 } },
          { glAccountCode: '6800', debit: 100, credit: 0 },
          { glAccountCode: '1010', debit: 0, credit: 105 },
        ],
        taxAccounts,
      );
      expect(allowed.ok).toBe(true);
    });
  });

  describe('5. Tax-5 rule-pattern exempt/out-of-scope suggestions & confidence scoring', () => {
    it('classifies municipal property tax / TIPP and deposit interest as EXEMPT (high confidence) even on general operating accounts', () => {
      const propTax = suggestDefaultTaxCode({
        companyProvince: 'AB',
        hasActiveRegistration: true,
        accountCode: '6100',
        accountName: 'Taxes & Licenses',
        accountType: 'expense',
        description: 'Municipal property tax TIPP monthly installment',
      });
      expect(propTax.taxCode).toBe('EXEMPT');
      expect(propTax.recoveryPercent).toBe(0);
      expect(propTax.confidence).toBe('high');

      const depositInterest = suggestDefaultTaxCode({
        companyProvince: 'AB',
        hasActiveRegistration: true,
        accountCode: '4908',
        accountName: 'Other Income',
        accountType: 'income',
        description: 'Deposit interest credit',
      });
      expect(depositInterest.taxCode).toBe('EXEMPT');
      expect(depositInterest.recoveryPercent).toBe(0);
      expect(depositInterest.confidence).toBe('high');
    });

    it('classifies insurance, WCB, payroll, CRA remittances, and mortgages without applying GST/ITC', () => {
      expect(
        suggestDefaultTaxCode({
          companyProvince: 'ON',
          hasActiveRegistration: true,
          accountCode: '6500',
          accountName: 'General Operating',
          accountType: 'expense',
          description: 'Commercial property insurance premium',
        }).taxCode,
      ).toBe('EXEMPT');

      expect(
        suggestDefaultTaxCode({
          companyProvince: 'ON',
          hasActiveRegistration: true,
          accountCode: '6500',
          accountName: 'General Operating',
          accountType: 'expense',
          description: 'CRA source deductions payroll remittance',
        }).taxCode,
      ).toBe('OUT_OF_SCOPE');

      expect(
        suggestDefaultTaxCode({
          companyProvince: 'BC',
          hasActiveRegistration: true,
          accountCode: '6500',
          accountName: 'General Operating',
          accountType: 'expense',
          description: 'Monthly mortgage payment',
        }).taxCode,
      ).toBe('OUT_OF_SCOPE');
    });

    it('keeps taxable operating expenses (utilities, software, marketing) on provincial GST/HST with ITC and flags generic Other/Misc accounts for review', () => {
      const utilities = suggestDefaultTaxCode({
        companyProvince: 'AB',
        hasActiveRegistration: true,
        accountCode: '6400',
        accountName: 'Utilities',
        accountType: 'expense',
        description: 'ENMAX ELECTRICITY & GAS',
      });
      expect(utilities.taxCode).toBe('GST5');
      expect(utilities.recoveryPercent).toBe(100);
      expect(utilities.confidence).toBe('medium');

      const misc = suggestDefaultTaxCode({
        companyProvince: 'AB',
        hasActiveRegistration: true,
        accountCode: '6990',
        accountName: 'Other Miscellaneous Expense',
        accountType: 'expense',
        description: 'VARIOUS VENDOR',
      });
      expect(misc.taxCode).toBe('GST5');
      expect(misc.confidence).toBe('review');
    });
  });
});
