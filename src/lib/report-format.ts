/**
 * Pure, browser-safe financial report date & heading formatters.
 *
 * Kept strictly separate from `src/lib/reporting.ts` (which imports Prisma `db`)
 * so `'use client'` report pages never bundle `@prisma/client` into the browser.
 * Calling `new PrismaClient().$extends(...)` in `src/lib/db.ts` throws at module
 * load time in browser bundles and blanks all client pages that import it.
 */

/**
 * Format a report period subtitle cleanly:
 * "As at November 30, 2025" for point-in-time reports, or
 * "For the period October 2, 2024 to October 1, 2025" for period-range reports
 * when both start and end are provided.
 */
export function formatReportPeriod(
  type: 'point-in-time' | 'period-range',
  endDate: Date | string,
  startDate?: Date | string,
): string {
  // Parse a YYYY-MM-DD string as local time — new Date("2025-11-30")
  // parses as UTC midnight which shifts to the previous day in
  // timezones behind UTC (all of North America).
  const parseLocal = (d: Date | string): Date => {
    if (d instanceof Date) return d;
    const parts = d.split('-');
    if (parts.length === 3) {
      return new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
    }
    return new Date(d);
  };

  const fmt = (d: Date | string): string => {
    const date = parseLocal(d);
    if (isNaN(date.getTime()) || date.getFullYear() < 1900 || date.getFullYear() > 2100) return '—';
    return date.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
  };

  if (type === 'point-in-time') {
    return `As at ${fmt(endDate)}`;
  }

  if (startDate) {
    return `For the period ${fmt(startDate)} to ${fmt(endDate)}`;
  }

  return `For the period ended ${fmt(endDate)}`;
}

/**
 * Parse a YYYY-MM-DD string as a local-midnight Date.
 * Safe alternative to new Date(str) which treats the string as UTC and shifts
 * the date by one day in timezones behind UTC.
 */
export function parseLocalDate(dateStr: string): Date {
  const parts = dateStr.slice(0, 10).split('-').map(Number);
  if (parts.length === 3 && !isNaN(parts[0]) && !isNaN(parts[1]) && !isNaN(parts[2])) {
    return new Date(parts[0], parts[1] - 1, parts[2]);
  }
  return new Date(dateStr);
}

/**
 * General Ledger heading. When a single account is open (drilldown from
 * Trial Balance / Balance Sheet / P&L / chart of accounts), the account
 * code + name belong IN the heading — "General Ledger — 1010 Business
 * Checking" — not buried at the end of the muted subline.
 */
export function generalLedgerTitle(
  account: { code?: string | null; name?: string | null } | null | undefined,
  fallbackCode?: string | null,
  fallbackName?: string | null,
): string {
  const code = (account?.code || fallbackCode || '').trim();
  const name = (account?.name || fallbackName || '').trim();
  if (code && name) return `General Ledger — ${code} ${name}`;
  if (code) return `General Ledger — ${code}`;
  if (name) return `General Ledger — ${name}`;
  return 'General Ledger';
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Format a Date as a local calendar YYYY-MM-DD string.
 * Unlike `date.toISOString().slice(0, 10)`, this never jumps ahead to tomorrow
 * during evening hours in North American time zones (e.g., Dec 31 MST -> Jan 1 UTC).
 */
export function localTodayYmd(d: Date = new Date()): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/**
 * Unambiguous fiscal-year badge:
 * - Calendar year (`2026-01-01` .. `2026-12-31`) -> `FY 2026`
 * - Split fiscal year (`2026-10-01` .. `2027-09-30`) -> `FY 2026–27`
 * Eliminates start-year vs end-year off-by-one ambiguity on non-Dec-31 year-ends.
 */
export function formatFiscalYearBadge(
  startYmd?: string | null,
  endYmd?: string | null,
  defaultYear?: string | null,
): string {
  const sy = startYmd && startYmd.length >= 4 ? Number(startYmd.slice(0, 4)) : NaN;
  const ey = endYmd && endYmd.length >= 4 ? Number(endYmd.slice(0, 4)) : NaN;
  if (Number.isFinite(sy) && Number.isFinite(ey)) {
    return sy === ey ? `FY ${sy}` : `FY ${sy}–${String(ey).slice(-2)}`;
  }
  if (defaultYear) return `FY ${defaultYear}`;
  return 'FY';
}

/**
 * Compute the immediately preceding fiscal year range from YYYY-MM-DD bounds
 * without UTC `.toISOString()` timezone shifts.
 */
export function priorFiscalYearRange(
  startYmd?: string | null,
  endYmd?: string | null,
  fallbackNow: Date = new Date(),
): { start: string; end: string } {
  if (startYmd && endYmd) {
    const s = parseLocalDate(startYmd);
    s.setFullYear(s.getFullYear() - 1);
    const e = parseLocalDate(endYmd);
    e.setFullYear(e.getFullYear() - 1);
    return { start: localTodayYmd(s), end: localTodayYmd(e) };
  }
  const prevYear = fallbackNow.getFullYear() - 1;
  return { start: `${prevYear}-01-01`, end: `${prevYear}-12-31` };
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/**
 * Format a `YYYY-MM` key as a short month label (e.g. `Oct` or `Oct '25`)
 * purely from integer year/month parts — never via `new Date("YYYY-MM-01")`,
 * which parses as UTC midnight and shifts backwards by a month in North America.
 */
export function formatYearMonthShort(ym: string, includeYear = false): string {
  const [yStr, mStr] = ym.slice(0, 7).split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  if (!Number.isFinite(y) || !Number.isFinite(m) || m < 1 || m > 12) return ym;
  const label = SHORT_MONTHS[m - 1];
  return includeYear ? `${label} '${String(y).slice(-2)}` : label;
}

/**
 * Exact last calendar day of a `YYYY-MM` month as `YYYY-MM-DD`, honouring
 * 28/29/30/31-day months and leap years via UTC integer math.
 */
export function lastDayOfYearMonth(ym: string): string {
  const [yStr, mStr] = ym.slice(0, 7).split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  if (!Number.isFinite(y) || !Number.isFinite(m) || m < 1 || m > 12) return `${ym}-28`;
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${y}-${pad2(m)}-${pad2(lastDay)}`;
}

/**
 * Generate chronological `YYYY-MM` keys covering `[startYmd, endYmd]` in
 * fiscal-year order using pure integer year/month math (zero timezone shift).
 */
export function listFiscalMonths(startYmd: string, endYmd: string): string[] {
  const [sy, sm] = startYmd.slice(0, 7).split('-').map(Number);
  const [ey, em] = endYmd.slice(0, 7).split('-').map(Number);
  if (!Number.isFinite(sy) || !Number.isFinite(sm) || !Number.isFinite(ey) || !Number.isFinite(em)) {
    return [];
  }
  const out: string[] = [];
  let y = sy;
  let m = sm;
  let guard = 0;
  while ((y < ey || (y === ey && m <= em)) && guard < 120) {
    out.push(`${y}-${pad2(m)}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
    guard += 1;
  }
  return out;
}

