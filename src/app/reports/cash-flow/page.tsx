'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { AppShell } from '@/components/shell/AppShell';
import { Card, CardHeader, CardBody } from '@/components/ui/Card';
import { cn } from '@/lib/cn';
import { money } from '@/lib/money';
import { format, startOfMonth, subMonths, endOfMonth, startOfQuarter } from 'date-fns';
import { ArrowLeft, TrendingUp, TrendingDown, Loader2, Calendar, Printer } from 'lucide-react';
import { useFiscalYear } from '@/hooks/useFiscalYear';
import { ReportHeader } from '@/components/reports/ReportHeader';
import { formatReportPeriod, formatYearMonthShort, lastDayOfYearMonth, localTodayYmd, priorFiscalYearRange } from '@/lib/report-format';
import { ReportDateInput } from '@/components/reports/ReportDateInput';
import { readReportDateParam, syncReportDateParams } from '@/lib/report-date';

interface CashFlowData {
  companyName: string;
  period: { year: string; startDate: string; endDate: string };
  summary: {
    cashFromCustomers: number;
    cashPaidToVendors: number;
    operatingInflows: number;
    operatingOutflows: number;
    netOperatingCash: number;
    netCashFlow: number;
  };
  monthly: { month: string; inflow: number; outflow: number; net: number }[];
}

export default function CashFlowPage() {
  const router = useRouter();
  const [data, setData] = useState<CashFlowData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const fy = useFiscalYear();
  const now = new Date();
  const today = localTodayYmd(now);
  const fyLabel = fy.fyLabel;
  const lastFYLabel = fy.lastFyLabel;

  const [startDate, setStartDate] = useState(fy.fiscalYearStart || `${now.getFullYear()}-01-01`);
  const [endDate, setEndDate] = useState(fy.fiscalYearEnd || today);
  const [activePreset, setActivePreset] = useState(fyLabel);

  const hadInitialUrlDate = useRef(false);
  const [fyApplied, setFyApplied] = useState(false);

  // Init from URL (?start=&end=) so shared links/reloads keep the range.
  useEffect(() => {
    const s = readReportDateParam('start');
    const e = readReportDateParam('end');
    if (s && e) {
      hadInitialUrlDate.current = true;
      setStartDate(s);
      setEndDate(e);
      setActivePreset('Custom');
      setFyApplied(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (fyApplied || hadInitialUrlDate.current) syncReportDateParams({ start: startDate, end: endDate });
  }, [startDate, endDate, fyApplied]);

  useEffect(() => {
    if (fy.loaded && !hadInitialUrlDate.current) {
      if (fy.fiscalYearStart && fy.fiscalYearEnd) {
        setStartDate(fy.fiscalYearStart);
        setEndDate(fy.fiscalYearEnd);
        setActivePreset(fy.fyLabel);
      }
      setFyApplied(true);
    }
  }, [fy.loaded, fy.fiscalYearStart, fy.fiscalYearEnd, fy.fyLabel]);

  const datePresets = [
    { label: 'This month', get: () => ({ start: format(startOfMonth(now), 'yyyy-MM-dd'), end: today }) },
    { label: 'Last month', get: () => ({ start: format(startOfMonth(subMonths(now, 1)), 'yyyy-MM-dd'), end: format(endOfMonth(subMonths(now, 1)), 'yyyy-MM-dd') }) },
    { label: 'This quarter', get: () => ({ start: format(startOfQuarter(now), 'yyyy-MM-dd'), end: today }) },
    { label: fyLabel, get: () => ({ start: fy.fiscalYearStart || `${now.getFullYear()}-01-01`, end: fy.fiscalYearEnd || today }) },
    { label: lastFYLabel, get: () => priorFiscalYearRange(fy.fiscalYearStart, fy.fiscalYearEnd, now) },
    { label: 'Custom', get: () => ({ start: startDate, end: endDate }) },
  ];

  function applyPreset(preset: typeof datePresets[0]) {
    const { start, end } = preset.get();
    setStartDate(start);
    setEndDate(end);
    setActivePreset(preset.label);
  }

  const fetchData = useCallback(async () => {
    if (!fyApplied && !hadInitialUrlDate.current) return;
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ startDate, endDate });
      const res = await fetch(`/api/reports/cash-flow?${params.toString()}`);
      if (!res.ok) throw new Error('Failed to fetch cash flow');
      const json = await res.json();
      setData(json.data);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [startDate, endDate, fyApplied]);

  useEffect(() => { fetchData(); }, [fetchData]);

  if (loading) {
    return (
      <AppShell>
        <div className="flex items-center justify-center h-64">
          <Loader2 className="animate-spin text-[var(--text-muted)]" size={28} />
        </div>
      </AppShell>
    );
  }

  if (error || !data) {
    return (
      <AppShell>
        <div className="text-center py-16 text-[var(--text-muted)]">{error || 'No data'}</div>
      </AppShell>
    );
  }

  const maxAbs = Math.max(
    ...data.monthly.map((m) => Math.max(m.inflow, m.outflow, 0)),
    1000
  );

  return (
    <AppShell>
      <div className="flex items-center justify-between mb-6">
        <div className="flex items-center gap-4">
          <button onClick={() => router.push('/reports')} className="p-2 rounded-lg hover:bg-[var(--surface-3)] transition-colors">
            <ArrowLeft size={18} className="text-[var(--text-muted)]" />
          </button>
          <div>
            <ReportHeader
              companyName={data.companyName}
              statementName="Cash Flow Statement"
              periodLabel={formatReportPeriod('period-range', endDate, startDate)}
            />
          </div>
        </div>
        <button onClick={() => window.print()} className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text-strong)] bg-[var(--surface-3)] px-3 py-1.5 rounded-full transition-colors print:hidden">
          <Printer size={13} /> Print
        </button>
      </div>

      {/* Date presets */}
      <div className="flex items-center gap-2 mb-4 flex-wrap">
        <Calendar size={14} className="text-[var(--text-muted)]" />
        {datePresets.map((preset) => (
          <button
            key={preset.label}
            onClick={() => applyPreset(preset)}
            className={cn(
              'text-xs px-3 py-1.5 rounded-full font-medium transition-colors',
              activePreset === preset.label
                ? 'bg-[var(--primary)] text-white'
                : 'bg-[var(--surface-3)] text-[var(--text-muted)] hover:text-[var(--text)]'
            )}
          >
            {preset.label}
          </button>
        ))}
        {activePreset === 'Custom' && (
          <div className="flex items-center gap-2">
            <ReportDateInput value={startDate} onCommit={(d) => { setStartDate(d); setActivePreset('Custom'); }} className="text-xs border border-[var(--border)] rounded px-2 py-1.5 bg-[var(--surface)]" />
            <span className="text-xs text-[var(--text-faint)]">to</span>
            <ReportDateInput value={endDate} onCommit={(d) => { setEndDate(d); setActivePreset('Custom'); }} className="text-xs border border-[var(--border)] rounded px-2 py-1.5 bg-[var(--surface)]" />
          </div>
        )}
      </div>

      {/* Summary cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <Card><CardBody className="p-4"><div className="text-xs text-[var(--text-muted)]">Cash from Customers</div><div className="text-lg font-mono font-bold text-[var(--success)] mt-1">{money(data.summary.cashFromCustomers)}</div></CardBody></Card>
        <Card><CardBody className="p-4"><div className="text-xs text-[var(--text-muted)]">Paid to Vendors</div><div className="text-lg font-mono font-bold text-[var(--danger)] mt-1">{money(data.summary.cashPaidToVendors)}</div></CardBody></Card>
        <Card><CardBody className="p-4"><div className="text-xs text-[var(--text-muted)]">Operating Inflows</div><div className="text-lg font-mono font-bold text-[var(--success)] mt-1">{money(data.summary.operatingInflows)}</div></CardBody></Card>
        <Card><CardBody className="p-4"><div className="text-xs text-[var(--text-muted)]">Net Cash Flow</div><div className={cn('text-lg font-mono font-bold mt-1', data.summary.netCashFlow >= 0 ? 'text-[var(--success)]' : 'text-[var(--danger)]')}>{money(data.summary.netCashFlow, true)}</div></CardBody></Card>
      </div>

      {/* Monthly bar chart */}
      <Card>
        <CardHeader><h2 className="text-lg font-semibold text-[var(--text-strong)]">Monthly Cash Flow</h2></CardHeader>
        <CardBody>
          <div className="space-y-2">
            {(() => {
              const years = new Set(data.monthly.map((m) => m.month.slice(0, 4)));
              const includeYear = years.size > 1;
              return data.monthly.map((m) => (
                <div
                  key={m.month}
                  onClick={() => router.push(`/reports/general-ledger?start=${m.month}-01&end=${lastDayOfYearMonth(m.month)}`)}
                  className="flex items-center gap-3 cursor-pointer hover:bg-[var(--primary-soft)] rounded px-1 py-0.5 transition-colors group"
                >
                  <div className="w-16 text-xs text-[var(--text-muted)] text-right shrink-0">{formatYearMonthShort(m.month, includeYear)}</div>
                  <div className="flex-1 flex gap-0.5 h-6">
                    <div className="bg-[var(--success)] rounded-l-sm h-full transition-all" style={{ width: `${(m.inflow / maxAbs) * 100}%`, minWidth: m.inflow > 0 ? '2px' : '0' }} title={`Inflow: ${money(m.inflow)}`} />
                    <div className="bg-[var(--danger)] rounded-r-sm h-full transition-all" style={{ width: `${(m.outflow / maxAbs) * 100}%`, minWidth: m.outflow > 0 ? '2px' : '0' }} title={`Outflow: ${money(m.outflow)}`} />
                  </div>
                  <div className={cn('w-24 text-xs font-mono text-right', m.net >= 0 ? 'text-[var(--success)]' : 'text-[var(--danger)]')}>{money(m.net, true)}</div>
                </div>
              ));
            })()}
          </div>
          <div className="flex items-center gap-4 mt-4 text-xs text-[var(--text-muted)] justify-center">
            <span className="flex items-center gap-1"><span className="w-3 h-3 rounded bg-[var(--success)]" /> Inflow</span>
            <span className="flex items-center gap-1"><span className="w-3 h-3 rounded bg-[var(--danger)]" /> Outflow</span>
          </div>
        </CardBody>
      </Card>
    </AppShell>
  );
}
