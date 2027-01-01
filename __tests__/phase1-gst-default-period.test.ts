/**
 * Phase 1 — GST/HST return default period.
 * Regression: the page defaulted to the NEXT (empty) annual period right
 * after year-end (Muja: Oct 2, 2026–Oct 1, 2027, $0) instead of the period
 * with the activity (Oct 2, 2025–Oct 1, 2026). The default is now
 * activity-aware: when the latest tax-account activity predates the
 * current period, default to the period containing that activity.
 */
const registrationFindFirst = jest.fn();
const companyFindUnique = jest.fn();
const taxConfigFindUnique = jest.fn();
const journalFindFirst = jest.fn();

jest.mock('@/lib/db', () => ({
  db: {
    companyTaxRegistration: { findFirst: (...a: unknown[]) => registrationFindFirst(...a) },
    company: { findUnique: (...a: unknown[]) => companyFindUnique(...a) },
    companyTaxConfiguration: { findUnique: (...a: unknown[]) => taxConfigFindUnique(...a) },
    journalEntry: { findFirst: (...a: unknown[]) => journalFindFirst(...a) },
  },
}));

// Avoid the Prisma-client import chain (ungenerated in some environments);
// only the TaxPostingError class is needed from posting-service here.
jest.mock('@/lib/tax/posting-service', () => ({
  TaxPostingError: class TaxPostingError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  },
}));

import { defaultGstPeriod } from '@/lib/tax/gst-return-service';

const annualRegistration = {
  id: 'reg-1',
  registrationNumber: '731893160RT0001',
  filingFrequency: 'annual',
  province: 'AB',
  validFrom: new Date('2025-10-02T00:00:00Z'),
};

beforeEach(() => {
  jest.clearAllMocks();
  registrationFindFirst.mockResolvedValue(annualRegistration);
  taxConfigFindUnique.mockResolvedValue(null);
  companyFindUnique.mockResolvedValue({ fiscalYearStart: new Date('2025-10-02T00:00:00Z') });
});

describe('defaultGstPeriod — activity-aware', () => {
  it('defaults to the period with activity, not the empty next period (Muja, Oct 26 2026)', async () => {
    journalFindFirst.mockResolvedValue({ entryDate: new Date('2026-10-01T00:00:00Z') });
    const p = await defaultGstPeriod('co-1', new Date('2026-10-26T12:00:00Z'));
    expect(p).toEqual({ start: '2025-10-02', end: '2026-10-01' });
  });

  it('keeps the current period when activity is inside it', async () => {
    journalFindFirst.mockResolvedValue({ entryDate: new Date('2026-10-20T00:00:00Z') });
    const p = await defaultGstPeriod('co-1', new Date('2026-10-26T12:00:00Z'));
    expect(p).toEqual({ start: '2026-10-02', end: '2027-10-01' });
  });

  it('keeps the current period when there is no tax or journal activity at all', async () => {
    journalFindFirst.mockResolvedValue(null);
    const p = await defaultGstPeriod('co-1', new Date('2026-10-26T12:00:00Z'));
    expect(p).toEqual({ start: '2026-10-02', end: '2027-10-01' });
  });

  it('falls back to latest general/revenue activity when tax accounts are empty (Agha, Dec 31 MST / Jan 1 UTC)', async () => {
    registrationFindFirst.mockResolvedValue(null);
    companyFindUnique.mockResolvedValue({ fiscalYearStart: new Date('2026-01-01T00:00:00Z'), firstFiscalYearEnd: null });
    // First call (tax accounts) returns null; fallback (latest journal entry) returns Dec 2026.
    journalFindFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ entryDate: new Date('2026-12-20T00:00:00Z') });
    const p = await defaultGstPeriod('co-agha', new Date('2027-01-01T04:00:00Z'));
    expect(p).toEqual({ start: '2026-01-01', end: '2026-12-31' });
  });

  it('aligns annual GST period with manual firstFiscalYearEnd (Muja Oct 2-Sep 30 & recurring Oct 1-Sep 30)', async () => {
    companyFindUnique.mockResolvedValue({
      fiscalYearStart: new Date('2025-10-02T00:00:00Z'),
      firstFiscalYearEnd: new Date('2026-09-30T00:00:00Z'),
    });
    journalFindFirst.mockResolvedValue({ entryDate: new Date('2026-09-29T00:00:00Z') });
    const first = await defaultGstPeriod('co-muja', new Date('2026-12-31T12:00:00Z'));
    expect(first).toEqual({ start: '2025-10-02', end: '2026-09-30' });

    journalFindFirst.mockResolvedValue({ entryDate: new Date('2026-11-15T00:00:00Z') });
    const second = await defaultGstPeriod('co-muja', new Date('2026-12-31T12:00:00Z'));
    expect(second).toEqual({ start: '2026-10-01', end: '2027-09-30' });
  });
});
