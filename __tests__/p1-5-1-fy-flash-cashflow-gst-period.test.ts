/**
 * P1.5-1 regression tests:
 * 1. `useFiscalYear` initial state never flashes a guessed calendar year (e.g. FY 2027).
 * 2. Cash Flow fiscal month ordering & timezone-safe short month formatting for any FY.
 * 3. General CRA GST/HST period resolution across annual, quarterly, and monthly filers,
 *    split fiscal years, manual firstFiscalYearEnd, and leap years (zero gaps/overlaps).
 */
import {
  formatYearMonthShort,
  lastDayOfYearMonth,
  listFiscalMonths,
} from '@/lib/report-format';
import { initialFiscalYearState } from '@/hooks/useFiscalYear';
import { computeGstPeriodContaining } from '@/lib/tax/gst-return-service';

describe('P1.5-1: FY initial render (no wrong-year flash)', () => {
  it('returns neutral pre-load labels when uncached instead of guessing current calendar year', () => {
    const state = initialFiscalYearState(null);
    expect(state.loaded).toBe(false);
    expect(state.fyLabel).toBe('Fiscal Year');
    expect(state.lastFyLabel).toBe('Prior FY');
    expect(state.fyLabel).not.toMatch(/FY \d{4}/);
    expect(state.defaultYear).toBe('');
  });

  it('hydrates synchronously from company-keyed cache when available', () => {
    const state = initialFiscalYearState({
      fiscalYearStart: '2025-10-01',
      fiscalYearEnd: '2026-09-30',
      defaultYear: '2025',
      fyLabel: 'FY 2025–26',
      lastFyLabel: 'FY 2024–25',
    });
    expect(state.loaded).toBe(true);
    expect(state.fyLabel).toBe('FY 2025–26');
    expect(state.fiscalYearEnd).toBe('2026-09-30');
  });
});

describe('P1.5-1: Cash Flow fiscal-year month ordering & TZ-safe formatting', () => {
  it('generates Oct–Sep fiscal months strictly in fiscal order starting with Oct (never Sep)', () => {
    const months = listFiscalMonths('2025-10-01', '2026-09-30');
    expect(months).toHaveLength(12);
    expect(months[0]).toBe('2025-10');
    expect(months[1]).toBe('2025-11');
    expect(months[2]).toBe('2025-12');
    expect(months[3]).toBe('2026-01');
    expect(months[11]).toBe('2026-09');
    expect(formatYearMonthShort(months[0], true)).toBe("Oct '25");
    expect(formatYearMonthShort(months[11], true)).toBe("Sep '26");
  });

  it('generates Apr–Mar and Jan–Dec fiscal months chronologically', () => {
    const aprMar = listFiscalMonths('2026-04-01', '2027-03-31');
    expect(aprMar[0]).toBe('2026-04');
    expect(aprMar[11]).toBe('2027-03');
    expect(formatYearMonthShort(aprMar[0], true)).toBe("Apr '26");

    const janDec = listFiscalMonths('2026-01-01', '2026-12-31');
    expect(janDec[0]).toBe('2026-01');
    expect(janDec[11]).toBe('2026-12');
    expect(formatYearMonthShort(janDec[0], false)).toBe('Jan');
  });

  it('computes exact month-end dates including leap-year February', () => {
    expect(lastDayOfYearMonth('2024-02')).toBe('2024-02-29');
    expect(lastDayOfYearMonth('2026-02')).toBe('2026-02-28');
    expect(lastDayOfYearMonth('2025-10')).toBe('2025-10-31');
    expect(lastDayOfYearMonth('2026-09')).toBe('2026-09-30');
  });
});

describe('P1.5-1: General CRA GST/HST period derivation (annual, quarterly, monthly, leap years)', () => {
  it('aligns annual filer with company fiscal year even when registration validFrom is offset by +1 day', () => {
    // e.g. Oct 1–Sep 30 fiscal year with GST registration validFrom Oct 2
    const p1 = computeGstPeriodContaining({
      dateStr: '2026-05-15',
      filingFrequency: 'annual',
      fiscalYearStart: '2025-10-01',
      firstFiscalYearEnd: null,
      registrationValidFrom: '2025-10-02',
    });
    expect(p1).toEqual({ start: '2025-10-01', end: '2026-09-30' });

    const p2 = computeGstPeriodContaining({
      dateStr: '2026-10-01',
      filingFrequency: 'annual',
      fiscalYearStart: '2025-10-01',
      firstFiscalYearEnd: null,
      registrationValidFrom: '2025-10-02',
    });
    expect(p2).toEqual({ start: '2026-10-01', end: '2027-09-30' });
  });

  it('honours manual firstFiscalYearEnd and rolls over with zero gap/overlap', () => {
    const first = computeGstPeriodContaining({
      dateStr: '2026-03-15',
      filingFrequency: 'annual',
      fiscalYearStart: '2025-10-02',
      firstFiscalYearEnd: '2026-09-30',
      registrationValidFrom: '2025-10-02',
    });
    expect(first).toEqual({ start: '2025-10-02', end: '2026-09-30' });

    const second = computeGstPeriodContaining({
      dateStr: '2026-10-01',
      filingFrequency: 'annual',
      fiscalYearStart: '2025-10-02',
      firstFiscalYearEnd: '2026-09-30',
      registrationValidFrom: '2025-10-02',
    });
    expect(second).toEqual({ start: '2026-10-01', end: '2027-09-30' });
  });

  it('computes valid contiguous monthly periods including leap-year February (no YYYY-MM-00)', () => {
    expect(
      computeGstPeriodContaining({
        dateStr: '2024-02-15',
        filingFrequency: 'monthly',
        fiscalYearStart: '2024-01-01',
      }),
    ).toEqual({ start: '2024-02-01', end: '2024-02-29' });

    expect(
      computeGstPeriodContaining({
        dateStr: '2026-12-10',
        filingFrequency: 'monthly',
        fiscalYearStart: '2026-01-01',
      }),
    ).toEqual({ start: '2026-12-01', end: '2026-12-31' });
  });

  it('computes contiguous fiscal quarterly periods across year boundary for Apr–Mar and Oct–Sep FYs', () => {
    // Oct–Sep FY: Q1 = Oct-Dec, Q2 = Jan-Mar, Q3 = Apr-Jun, Q4 = Jul-Sep
    expect(
      computeGstPeriodContaining({
        dateStr: '2025-11-12',
        filingFrequency: 'quarterly',
        fiscalYearStart: '2025-10-01',
      }),
    ).toEqual({ start: '2025-10-01', end: '2025-12-31' });

    expect(
      computeGstPeriodContaining({
        dateStr: '2026-02-14',
        filingFrequency: 'quarterly',
        fiscalYearStart: '2025-10-01',
      }),
    ).toEqual({ start: '2026-01-01', end: '2026-03-31' });

    // Apr–Mar FY in leap year (Feb 29, 2024)
    expect(
      computeGstPeriodContaining({
        dateStr: '2024-02-20',
        filingFrequency: 'quarterly',
        fiscalYearStart: '2023-04-01',
      }),
    ).toEqual({ start: '2024-01-01', end: '2024-03-31' });

    // Mar–Feb FY in leap year: Q4 = Dec 2023 – Feb 29, 2024
    expect(
      computeGstPeriodContaining({
        dateStr: '2024-01-10',
        filingFrequency: 'quarterly',
        fiscalYearStart: '2023-03-01',
      }),
    ).toEqual({ start: '2023-12-01', end: '2024-02-29' });
  });
});
