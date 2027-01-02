import fs from 'fs';
import path from 'path';
import { suggestDefaultTaxCode } from '@/lib/banking/tax-presets';
import { parseDateWithFormat } from '@/lib/banking/import-service';
import { parseStatementDate } from '@/lib/banking/statement-csv';
import { buildMonthlyIncomeExpenseSeries } from '@/lib/dashboard-metrics';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

describe('Tax-6: Merchant/foreign platform review, CSV YYYYMMDD parser, row Delete modal, tax labels & Dashboard FY order', () => {
  describe('1. Merchant / payment processor fees vs exempt bank account fees', () => {
    it('flags Merchant fees / MRCH / payment processing with Review confidence instead of High-confidence Exempt', () => {
      const mrch = suggestDefaultTaxCode({
        companyProvince: 'AB',
        hasActiveRegistration: true,
        accountCode: '6900',
        accountName: 'Bank & Merchant Fees',
        accountType: 'expense',
        description: 'Merchant fees MRCH MONTHLY PROCESSING',
      });
      expect(mrch.confidence).toBe('review');
      expect(mrch.reason).toMatch(/merchant\/payment processing|verify GST\/HST/i);

      const stripe = suggestDefaultTaxCode({
        companyProvince: 'ON',
        hasActiveRegistration: true,
        accountCode: '6905',
        accountName: 'Processing Fees',
        accountType: 'expense',
        description: 'STRIPE FEE PAYMENT PROCESSING',
      });
      expect(stripe.confidence).toBe('review');
    });

    it('keeps ordinary bank account service fees as High-confidence Exempt', () => {
      const bankFee = suggestDefaultTaxCode({
        companyProvince: 'AB',
        hasActiveRegistration: true,
        accountCode: '6900',
        accountName: 'Bank Fees',
        accountType: 'expense',
        description: 'MONTHLY ACCOUNT SERVICE FEE',
      });
      expect(bankFee.taxCode).toBe('EXEMPT');
      expect(bankFee.confidence).toBe('high');
    });
  });

  describe('2. Foreign / non-resident digital platform commissions & SaaS', () => {
    it('flags Booking.com, Airbnb, Expedia, Google Ads, Meta Ads with Review confidence and place-of-supply reason', () => {
      for (const desc of [
        'Booking.com commission invoice',
        'AIRBNB HOST SERVICE COMMISSION',
        'EXPEDIA PARTNER COMMISSION',
        'GOOGLE ADS CAMPAIGN',
        'META ADS FACEBOOK',
      ]) {
        const res = suggestDefaultTaxCode({
          companyProvince: 'AB',
          hasActiveRegistration: true,
          accountCode: '6600',
          accountName: 'Marketing & Commissions',
          accountType: 'expense',
          description: desc,
        });
        expect(res.confidence).toBe('review');
        expect(res.reason).toMatch(/place of supply|imported taxable supply|reverse-charge/i);
      }
    });
  });

  describe('3. CSV import date parser presets (YYYYMMDD, YYYY-MM-DD, MM/DD/YYYY, DD/MM/YYYY)', () => {
    it('parses BMO compact YYYYMMDD (20270101) cleanly in both server and client parsers', () => {
      expect(parseDateWithFormat('20270101', 'YYYYMMDD')).toBe('2027-01-01');
      expect(parseStatementDate('20270101', 'YYYYMMDD')).toBe('2027-01-01');
      expect(parseDateWithFormat('20261231', 'YYYYMMDD')).toBe('2026-12-31');
      expect(parseStatementDate('20261231', 'YYYYMMDD')).toBe('2026-12-31');
    });

    it('parses YYYY-MM-DD, MM/DD/YYYY, DD/MM/YYYY, and rejects impossible calendar dates', () => {
      expect(parseDateWithFormat('2027-01-02', 'YYYY_MM_DD')).toBe('2027-01-02');
      expect(parseStatementDate('2027-01-02', 'YYYY_MM_DD')).toBe('2027-01-02');

      expect(parseDateWithFormat('01/15/2027', 'MM_DD_YYYY')).toBe('2027-01-15');
      expect(parseStatementDate('01/15/2027', 'MM_DD_YYYY')).toBe('2027-01-15');

      expect(parseDateWithFormat('15/01/2027', 'DD_MM_YYYY')).toBe('2027-01-15');
      expect(parseStatementDate('15/01/2027', 'DD_MM_YYYY')).toBe('2027-01-15');

      expect(parseDateWithFormat('20270230', 'YYYYMMDD')).toBeNull();
      expect(parseStatementDate('20270230', 'YYYYMMDD')).toBeNull();
      expect(parseDateWithFormat('not-a-date', 'YYYYMMDD')).toBeNull();
    });
  });

  describe('4. Banking row Delete modal & Revenue/Expense tax preview labels', () => {
    it('replaces window.confirm with in-app deleteRowModal and labels income as GST/HST collected', () => {
      const src = read('src/app/banking/page.tsx');
      expect(src).not.toContain("window.confirm('Delete this transaction?");
      expect(src).toContain('delete-row-modal-title');
      expect(src).toContain('GST/HST collected');
      expect(src).toContain('ITC recoverable');
    });
  });

  describe('5. Dashboard Cash Flow mini chart fiscal month order', () => {
    it('orders 12 months starting from company fiscalStartYmd (e.g. Oct-Sep and Apr-Mar)', () => {
      const octSep = buildMonthlyIncomeExpenseSeries(2025, [], [], '2025-10-01');
      expect(octSep).toHaveLength(12);
      expect(octSep[0].month).toBe('Oct');
      expect(octSep[11].month).toBe('Sep');

      const aprMar = buildMonthlyIncomeExpenseSeries(2026, [], [], '2026-04-01', '2027-03-31');
      expect(aprMar).toHaveLength(12);
      expect(aprMar[0].month).toBe('Apr');
      expect(aprMar[11].month).toBe('Mar');

      const shortFirstFy = buildMonthlyIncomeExpenseSeries(2026, [], [], '2026-01-01', '2026-09-30');
      expect(shortFirstFy).toHaveLength(9);
      expect(shortFirstFy[0].month).toBe('Jan');
      expect(shortFirstFy[8].month).toBe('Sep');
    });

    it('renders all 12 XAxis labels on Dashboard chart with interval={0}', () => {
      const src = read('src/app/dashboard/page.tsx');
      expect(src).toContain('interval={0}');
    });
  });
});
