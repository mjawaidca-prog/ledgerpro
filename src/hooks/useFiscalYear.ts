'use client';
import { useState, useEffect } from 'react';
import { anchorMonthDay, fiscalYearRangeContaining, firstFiscalYearOf } from '@/lib/fiscal-year';
import { formatFiscalYearBadge, localTodayYmd, priorFiscalYearRange } from '@/lib/report-format';

function getCookie(name: string): string | null {
  if (typeof document === 'undefined') return null;
  const match = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : null;
}

export interface FiscalYearInfo {
  /** Default fiscal year for report pages: the FY with the most recent income/expense activity (Phase 0), else the current FY. */
  fiscalYearStart: string; // e.g. "2025-10-02"
  fiscalYearEnd: string;   // e.g. "2026-10-01"
  defaultYear: string;     // e.g. "2025" (start year of the default FY — the "FY 2025" label)
  /** Unambiguous badge: "FY 2026" for calendar year, "FY 2026–27" for split-year companies. */
  fyLabel: string;
  lastFyLabel: string;
  loaded: boolean;
}

const FY_CACHE_PREFIX = 'lp-fy-cache:';
const memoryCache = new Map<string, Omit<FiscalYearInfo, 'loaded'>>();

function readCachedFy(companyId: string | null): Omit<FiscalYearInfo, 'loaded'> | null {
  if (!companyId) return null;
  const mem = memoryCache.get(companyId);
  if (mem) return mem;
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(`${FY_CACHE_PREFIX}${companyId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.fiscalYearStart === 'string' && typeof parsed.fyLabel === 'string') {
      memoryCache.set(companyId, parsed);
      return parsed;
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function writeCachedFy(companyId: string | null, value: Omit<FiscalYearInfo, 'loaded'>) {
  if (!companyId) return;
  memoryCache.set(companyId, value);
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(`${FY_CACHE_PREFIX}${companyId}`, JSON.stringify(value));
  } catch {
    // ignore storage errors
  }
}

/**
 * Pure initial state builder for `useFiscalYear()`.
 * Never guesses a calendar year like "FY 2027" before company fiscal defaults
 * load — returns neutral labels until the active company's fiscal year resolves.
 */
export function initialFiscalYearState(cached?: Omit<FiscalYearInfo, 'loaded'> | null): FiscalYearInfo {
  if (cached) {
    return { ...cached, loaded: true };
  }
  return {
    fiscalYearStart: '',
    fiscalYearEnd: '',
    defaultYear: '',
    fyLabel: 'Fiscal Year',
    lastFyLabel: 'Prior FY',
    loaded: false,
  };
}

/**
 * Fiscal-year info for report pages.
 *
 * Defaults come from GET /api/reports/fiscal-defaults, which resolves ONE
 * fiscal-year definition server-side (anchored on the active company's
 * fiscalYearStart month/day) and picks the fiscal year with the latest
 * income/expense activity as the default.
 */
export function useFiscalYear(): FiscalYearInfo {
  const [info, setInfo] = useState<FiscalYearInfo>(() => {
    const activeId = getCookie('lp-active-company-id');
    return initialFiscalYearState(readCachedFy(activeId));
  });

  useEffect(() => {
    let cancelled = false;
    const cookieCompanyId = getCookie('lp-active-company-id');

    async function loadFromDefaults() {
      const res = await fetch('/api/reports/fiscal-defaults');
      if (!res.ok) throw new Error('fiscal-defaults unavailable');
      const json = await res.json();
      const def = json.data?.default;
      if (!def) throw new Error('fiscal-defaults empty');
      if (!cancelled) {
        const prior = priorFiscalYearRange(def.start, def.end);
        const resolved: Omit<FiscalYearInfo, 'loaded'> = {
          fiscalYearStart: def.start,
          fiscalYearEnd: def.end,
          defaultYear: String(def.labelYear),
          fyLabel: formatFiscalYearBadge(def.start, def.end, String(def.labelYear)),
          lastFyLabel: formatFiscalYearBadge(prior.start, prior.end, String(Number(def.labelYear) - 1)),
        };
        writeCachedFy(json.data?.companyId || cookieCompanyId, resolved);
        setInfo({ ...resolved, loaded: true });
      }
    }

    async function loadFallback() {
      const res = await fetch('/api/companies');
      const json = await res.json();
      const companies = json.data || [];
      const activeId = json.activeCompanyId || cookieCompanyId;
      const active = companies.find((c: any) => c.id === activeId) || companies[0];
      if (!cancelled) {
        if (active?.fiscalYearStart) {
          const anchor = anchorMonthDay(String(active.fiscalYearStart));
          const firstYear = firstFiscalYearOf(String(active.fiscalYearStart), active.firstFiscalYearEnd ?? null);
          const today = localTodayYmd();
          const current = fiscalYearRangeContaining(anchor, today, firstYear);
          const prior = priorFiscalYearRange(current.start, current.end);
          const resolved: Omit<FiscalYearInfo, 'loaded'> = {
            fiscalYearStart: current.start,
            fiscalYearEnd: current.end,
            defaultYear: String(current.labelYear),
            fyLabel: formatFiscalYearBadge(current.start, current.end, String(current.labelYear)),
            lastFyLabel: formatFiscalYearBadge(prior.start, prior.end, String(current.labelYear - 1)),
          };
          writeCachedFy(active.id || activeId, resolved);
          setInfo({ ...resolved, loaded: true });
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

