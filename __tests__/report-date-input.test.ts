/**
 * Regression tests for the Dec 13, 2026 report date-selection bug:
 * native date inputs fire onChange per keystroke with partial values
 * ("0002-02-01" while typing a year, "" when typing "0" for a month).
 * Those values must never reach report state, the URL, or formatting.
 */
import {
  isCompleteReportDate,
  sanitizeReportDate,
  applyReportDateInput,
} from '@/lib/report-date';

describe('isCompleteReportDate', () => {
  it('accepts complete real dates', () => {
    expect(isCompleteReportDate('2026-10-01')).toBe(true);
    expect(isCompleteReportDate('2025-09-30')).toBe(true);
    expect(isCompleteReportDate('2024-02-29')).toBe(true); // leap day
    expect(isCompleteReportDate('1900-01-01')).toBe(true);
    expect(isCompleteReportDate('2100-12-31')).toBe(true);
  });

  it('rejects partial keystroke values from typing a year', () => {
    // Typing "2025" into the year segment passes through these:
    expect(isCompleteReportDate('0002-02-01')).toBe(false);
    expect(isCompleteReportDate('0020-02-01')).toBe(false);
    expect(isCompleteReportDate('0202-02-01')).toBe(false);
    expect(isCompleteReportDate('2025-02-01')).toBe(true);
  });

  it('rejects empty/incomplete values (typing "0" as first month digit)', () => {
    expect(isCompleteReportDate('')).toBe(false);
    expect(isCompleteReportDate('2026-0')).toBe(false);
    expect(isCompleteReportDate('2026-10')).toBe(false);
    expect(isCompleteReportDate(null)).toBe(false);
    expect(isCompleteReportDate(undefined)).toBe(false);
  });

  it('rejects impossible calendar dates and absurd years', () => {
    expect(isCompleteReportDate('2026-13-01')).toBe(false);
    expect(isCompleteReportDate('2026-00-10')).toBe(false);
    expect(isCompleteReportDate('2026-02-30')).toBe(false);
    expect(isCompleteReportDate('2023-02-29')).toBe(false); // not a leap year
    expect(isCompleteReportDate('1899-12-31')).toBe(false);
    expect(isCompleteReportDate('2101-01-01')).toBe(false);
    expect(isCompleteReportDate('9999-12-31')).toBe(false);
  });
});

describe('applyReportDateInput', () => {
  it('never applies partial values while typing', () => {
    const applied: string[] = [];
    const apply = (d: string) => applied.push(d);
    // Simulate typing year 2025 then month 09 keystroke by keystroke:
    for (const v of ['0002-10-01', '0020-10-01', '0202-10-01', '', '2025-10-01']) {
      applyReportDateInput(v, apply);
    }
    expect(applied).toEqual(['2025-10-01']);
  });

  it('returns whether the value was applied', () => {
    expect(applyReportDateInput('', () => {})).toBe(false);
    expect(applyReportDateInput('0002-02-01', () => {})).toBe(false);
    expect(applyReportDateInput('2026-10-01', () => {})).toBe(true);
  });
});

describe('sanitizeReportDate', () => {
  it('falls back for invalid URL/state values', () => {
    expect(sanitizeReportDate('0002-02-01', '2026-10-01')).toBe('2026-10-01');
    expect(sanitizeReportDate('', '2026-10-01')).toBe('2026-10-01');
    expect(sanitizeReportDate(null, '2026-10-01')).toBe('2026-10-01');
    expect(sanitizeReportDate('2025-09-30', '2026-10-01')).toBe('2025-09-30');
  });
});
