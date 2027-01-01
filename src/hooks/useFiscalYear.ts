'use client';
import { useState, useEffect } from 'react';
import { anchorMonthDay, fiscalYearRangeContaining, firstFiscalYearOf } from '@/lib/fiscal-year';
import { formatFiscalYearBadge, localTodayYmd, priorFiscalYearRange } from '@/lib/report-format';

function getCookie(name: string): string | null {
  if (typeof document === 'undefined') return null;
  const match = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : null;
}

interface FiscalYearInfo {
  /** Default fiscal year for report pages: the FY with the most recent income/expense activity (Phase 0), else the current FY. */
  fiscalYearStart: string; // e.g. "2025-10-02"
  fiscalYearEnd: string;   // e.g. "2026-10-01"
  defaultYear: string;     // e.g. "2025" (start year of the default FY — the "FY 2025" label)
  /** Unambiguous badge: "FY 2026" for calendar year, "FY 2026–27" for split-year companies. */
  fyLabel: string;
  lastFyLabel: string;
  loaded: boolean;
}

/**
 * Fiscal-year info for report pages.
 *
 * Phase 0 (P0-5): defaults now come from GET /api/reports/fiscal-defaults,
 * which resolves ONE fiscal-year definition server-side (anchored on the
 * active company's fiscalYearStart month/day) and picks the fiscal year
 * with the latest income/expense activity as the default — so report
 * pages open on the year that has the books in it, not an empty current
 * year, and the "FY <year>" label (the year the FY begins) means the same
 * thing on every report. The /api/companies fallback below preserves the
 * old current-FY behaviour if the endpoint is unavailable.
 */
export function useFiscalYear(): FiscalYearInfo {
  const initialYear = new Date().getFullYear();
  const [info, setInfo] = useState<FiscalYearInfo>({
    fiscalYearStart: '',
    fiscalYearEnd: '',
    defaultYear: String(initialYear),
    fyLabel: `FY ${initialYear}`,
    lastFyLabel: `FY ${initialYear - 1}`,
    loaded: false,
  });

  useEffect(() => {
    let cancelled = false;

    async function loadFromDefaults() {
      const res = await fetch('/api/reports/fiscal-defaults');
      if (!res.ok) throw new Error('fiscal-defaults unavailable');
      const json = await res.json();
      const def = json.data?.default;
      if (!def) throw new Error('fiscal-defaults empty');
      if (!cancelled) {
        const prior = priorFiscalYearRange(def.start, def.end);
        setInfo({
          fiscalYearStart: def.start,
          fiscalYearEnd: def.end,
          defaultYear: String(def.labelYear),
          fyLabel: formatFiscalYearBadge(def.start, def.end, String(def.labelYear)),
          lastFyLabel: formatFiscalYearBadge(prior.start, prior.end, String(Number(def.labelYear) - 1)),
          loaded: true,
        });
      }
    }

    async function loadFallback() {
      const res = await fetch('/api/companies');
      const json = await res.json();
      const companies = json.data || [];
      const activeId = json.activeCompanyId || getCookie('lp-active-company-id');
      const active = companies.find((c: any) => c.id === activeId) || companies[0];
      if (!cancelled) {
        if (active?.fiscalYearStart) {
          const anchor = anchorMonthDay(String(active.fiscalYearStart));
          const firstYear = firstFiscalYearOf(String(active.fiscalYearStart), active.firstFiscalYearEnd ?? null);
          const today = localTodayYmd();
          const current = fiscalYearRangeContaining(anchor, today, firstYear);
          const prior = priorFiscalYearRange(current.start, current.end);
          setInfo({
            fiscalYearStart: current.start,
            fiscalYearEnd: current.end,
            defaultYear: String(current.labelYear),
            fyLabel: formatFiscalYearBadge(current.start, current.end, String(current.labelYear)),
            lastFyLabel: formatFiscalYearBadge(prior.start, prior.end, String(current.labelYear - 1)),
            loaded: true,
          });
        } else {
          setInfo(prev => ({ ...prev, loaded: true }));
        }
      }
    }

    loadFromDefaults().catch(() => loadFallback().catch(() => {
      if (!cancelled) setInfo(prev => ({ ...prev, loaded: true }));
    }));

    return () => { cancelled = true; };
  }, []);

  return info;
}
