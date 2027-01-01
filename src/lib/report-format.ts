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
