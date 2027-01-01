/**
 * Report date-input safety (Dec 13, 2026 bug).
 *
 * Native <input type="date"> fires onChange on every keystroke with a
 * partial value: typing a year passes through "0002-…", "0020-…",
 * "0202-…" before "2025-…", and typing "0" as the first month digit
 * yields "" (empty). Report pages used to feed those partial values
 * straight into state, which rendered absurd periods ("February 1,
 * 1902") and crashed on format(new Date('')).
 *
 * Rule: only a complete, real calendar date in a sane year range may
 * ever reach report state / the URL / the API.
 */

const MIN_YEAR = 1900;
const MAX_YEAR = 2100;

/** True only for a complete YYYY-MM-DD real calendar date, year 1900–2100. */
export function isCompleteReportDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < MIN_YEAR || year > MAX_YEAR) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(year, month - 1, day);
  return d.getFullYear() === year && d.getMonth() === month - 1 && d.getDate() === day;
}

/** Return value if it is a complete report date, else the fallback. */
export function sanitizeReportDate(value: unknown, fallback: string): string {
  return isCompleteReportDate(value) ? value : fallback;
}

/**
 * Gate for date-input onChange handlers: calls apply() only with a
 * complete valid date. Returns whether the value was applied.
 * Partial keystroke values ("", "0002-02-01", "2026-13-01", …) are
 * ignored, so typing can never crash a report or set an absurd year.
 */
export function applyReportDateInput(value: string, apply: (date: string) => void): boolean {
  if (!isCompleteReportDate(value)) return false;
  apply(value);
  return true;
}

/** Read a validated date query param from the current URL (client only). */
export function readReportDateParam(name: string): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const value = new URLSearchParams(window.location.search).get(name);
    return isCompleteReportDate(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Sync report date params into the URL via history.replaceState (no
 * navigation, no Suspense requirement) so reloads and shared links
 * keep the chosen range. Invalid values are never written.
 */
export function syncReportDateParams(params: Record<string, string>): void {
  if (typeof window === 'undefined') return;
  try {
    const url = new URL(window.location.href);
    let changed = false;
    for (const [name, value] of Object.entries(params)) {
      if (!isCompleteReportDate(value)) continue;
      if (url.searchParams.get(name) !== value) {
        url.searchParams.set(name, value);
        changed = true;
      }
    }
    if (changed) window.history.replaceState(window.history.state, '', url.toString());
  } catch {
    // Non-fatal: report still renders if history.replaceState is blocked.
  }
}
