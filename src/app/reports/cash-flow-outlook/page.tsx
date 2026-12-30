'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { AppShell } from '@/components/shell/AppShell';
import { Card, CardBody, CardHeader } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Alert } from '@/components/ui/Alert';
import { Button } from '@/components/ui/Button';
import { cn } from '@/lib/cn';
import { money } from '@/lib/money';
import {
  Loader2, CalendarClock, AlertTriangle, ChevronDown, ChevronRight, Landmark, ShieldCheck, SlidersHorizontal,
} from 'lucide-react';
import type { CashflowItem, CashflowOutlook } from '@/lib/cashflow/engine';
import {
  simulateCashflowScenario,
  type CashflowScenarioResult,
  type CashflowStressMatrix,
} from '@/lib/cashflow/scenarios';

interface OutlookData extends CashflowOutlook {
  companyName: string;
  stressMatrix?: CashflowStressMatrix;
}

const KIND_LABEL: Record<CashflowItem['kind'], string> = {
  invoice: 'Invoice',
  bill: 'Bill',
  loan: 'Loan',
  recurring: 'Recurring',
  payroll: 'Payroll',
  remittance: 'CRA remittance',
  gst: 'GST/HST',
};

function fmtDate(ymd: string): string {
  return new Date(`${ymd}T00:00:00Z`).toLocaleDateString('en-CA', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

function fmtDateFull(ymd: string): string {
  return new Date(`${ymd}T00:00:00Z`).toLocaleDateString('en-CA', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function ItemRow({ item }: { item: CashflowItem }) {
  return (
    <div className="flex items-baseline gap-3 py-1.5 border-b border-[var(--border)] last:border-0">
      <span className="font-mono text-xs tabular-nums text-[var(--text-muted)] w-16 shrink-0">
        {fmtDate(item.date)}
      </span>
      <div className="min-w-0">
        <span className="text-sm text-[var(--text)]">{item.label}</span>
        <span className="text-xs text-[var(--text-muted)]"> · {KIND_LABEL[item.kind]}</span>
        {item.detail && <span className="text-xs text-[var(--text-muted)]"> · {item.detail}</span>}
        {item.pastDue && (
          <span className="text-xs font-medium text-[var(--danger)]"> · already due — shown in week 1</span>
        )}
      </div>
      <span className="spacer" />
      <span
        className={cn(
          'font-mono tabular-nums text-sm',
          item.direction === 'in' ? 'text-[var(--success)]' : 'text-[var(--text-strong)]'
        )}
      >
        {item.direction === 'in' ? '+' : '−'}{money(item.amountCents / 100)}
      </span>
    </div>
  );
}

type ScenarioPreset = 'base' | 'conservative' | 'severe' | 'custom';

export default function CashFlowOutlookPage() {
  const [data, setData] = useState<OutlookData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<number | null>(null);

  const [preset, setPreset] = useState<ScenarioPreset>('base');
  const [arSlipDays, setArSlipDays] = useState(0);
  const [arCollectionPct, setArCollectionPct] = useState(100);
  const [safetyFloorDollars, setSafetyFloorDollars] = useState(5000);
  const [extraOutflowDollars, setExtraOutflowDollars] = useState(0);
  const [extraOutflowLabel, setExtraOutflowLabel] = useState('Planned purchase / T2 reserve');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/reports/cash-flow-outlook').then((r) => r.json());
      if (res.error) {
        setError(res.error);
        return;
      }
      setData(res.data);
    } catch {
      setError('Failed to build the cash-flow outlook.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  function applyPreset(next: ScenarioPreset) {
    setPreset(next);
    if (next === 'base') {
      setArSlipDays(0);
      setArCollectionPct(100);
      setExtraOutflowDollars(0);
    } else if (next === 'conservative') {
      setArSlipDays(14);
      setArCollectionPct(85);
    } else if (next === 'severe') {
      setArSlipDays(30);
      setArCollectionPct(70);
    }
  }

  const activeScenario: CashflowScenarioResult | null = useMemo(() => {
    if (!data) return null;
    return simulateCashflowScenario(data, {
      name:
        preset === 'base'
          ? 'Base Case'
          : preset === 'conservative'
            ? 'Conservative (+14d AR, 85%)'
            : preset === 'severe'
              ? 'Severe Stress (+30d AR, 70%)'
              : 'Custom Scenario',
      arSlipDays,
      arCollectionPct,
      safetyFloorCents: Math.max(0, Math.round(safetyFloorDollars * 100)),
      extraOutflowCents: Math.max(0, Math.round(extraOutflowDollars * 100)),
      extraOutflowLabel,
    });
  }, [data, preset, arSlipDays, arCollectionPct, safetyFloorDollars, extraOutflowDollars, extraOutflowLabel]);

  if (loading && !data) {
    return (
      <AppShell>
        <div className="flex justify-center py-20">
          <Loader2 size={24} className="animate-spin text-[var(--text-muted)]" />
        </div>
      </AppShell>
    );
  }

  const activeWeeks = activeScenario?.weeks ?? data?.weeks ?? [];
  const neg = activeScenario?.firstNegative ?? data?.firstNegative;
  const totalInflow = activeScenario?.totalInflowCents ?? data?.totalInflowCents ?? 0;
  const totalOutflow = activeScenario?.totalOutflowCents ?? data?.totalOutflowCents ?? 0;

  return (
    <AppShell>
      <div className="max-w-5xl">
        <div className="content-head">
          <div>
            <h1 className="greet">Cash-Flow &amp; CRA Remittance Forecaster</h1>
            <p className="sub">
              Deterministic 13-week lookahead &amp; stress simulator over open AR/AP, loan schedules,
              recurring entries, payroll with CRA remittances on the 15th, and GST/HST owing.
            </p>
          </div>
          <div className="spacer" />
          {data?.payrollPattern && (
            <Badge variant="pending">{data.payrollPattern.description}</Badge>
          )}
        </div>

        {error && <Alert variant="danger" className="mb-4">{error}</Alert>}

        {data && activeScenario && (
          <>
            {/* ── CRA Remittance Coverage & Scenario Simulator (Phase 5E) ── */}
            <Card className="mb-6">
              <CardHeader>
                <div className="flex flex-wrap items-center justify-between gap-3 w-full">
                  <span className="inline-flex items-center gap-2 font-semibold text-sm">
                    <SlidersHorizontal size={15} /> CRA Remittance &amp; What-If Scenario Simulator
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {([
                      { id: 'base', label: 'Base Case' },
                      { id: 'conservative', label: 'Conservative (+14d, 85%)' },
                      { id: 'severe', label: 'Severe (+30d, 70%)' },
                    ] as const).map((p) => (
                      <Button
                        key={p.id}
                        size="sm"
                        variant={preset === p.id ? 'primary' : 'secondary'}
                        onClick={() => applyPreset(p.id)}
                      >
                        {p.label}
                      </Button>
                    ))}
                  </div>
                </div>
              </CardHeader>
              <CardBody className="space-y-4">
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                  <div className="field">
                    <label className="text-xs text-[var(--text-muted)]">AR Slip (days)</label>
                    <input
                      type="number"
                      min={0}
                      max={90}
                      className="input font-mono"
                      value={arSlipDays}
                      onChange={(e) => {
                        setPreset('custom');
                        setArSlipDays(Number(e.target.value) || 0);
                      }}
                    />
                  </div>
                  <div className="field">
                    <label className="text-xs text-[var(--text-muted)]">AR Collection (%)</label>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      className="input font-mono"
                      value={arCollectionPct}
                      onChange={(e) => {
                        setPreset('custom');
                        setArCollectionPct(Number(e.target.value) || 0);
                      }}
                    />
                  </div>
                  <div className="field">
                    <label className="text-xs text-[var(--text-muted)]">Cash Safety Floor ($)</label>
                    <input
                      type="number"
                      min={0}
                      step={500}
                      className="input font-mono"
                      value={safetyFloorDollars}
                      onChange={(e) => setSafetyFloorDollars(Number(e.target.value) || 0)}
                    />
                  </div>
                  <div className="field">
                    <label className="text-xs text-[var(--text-muted)]">Planned Purchase / T2 ($)</label>
                    <input
                      type="number"
                      min={0}
                      step={500}
                      className="input font-mono"
                      value={extraOutflowDollars}
                      onChange={(e) => {
                        setPreset('custom');
                        setExtraOutflowDollars(Number(e.target.value) || 0);
                      }}
                    />
                  </div>
                </div>

                {extraOutflowDollars > 0 && (
                  <div className="field">
                    <label className="text-xs text-[var(--text-muted)]">Planned outflow label (injected in Week 2)</label>
                    <input
                      type="text"
                      className="input"
                      value={extraOutflowLabel}
                      onChange={(e) => setExtraOutflowLabel(e.target.value)}
                    />
                  </div>
                )}

                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                  <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-2)] p-3">
                    <div className="text-[10px] font-mono uppercase text-[var(--text-faint)]">CRA GST + Payroll Due</div>
                    <div className="text-base font-bold font-mono tabular-nums text-[var(--text-strong)] mt-1">
                      {money(activeScenario.craReserve.totalCraObligationsCents / 100)}
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)] mt-0.5">
                      GST {money(activeScenario.craReserve.gstTotalCents / 100)} · Payroll {money(activeScenario.craReserve.payrollRemittanceTotalCents / 100)}
                    </div>
                  </div>
                  <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-2)] p-3">
                    <div className="text-[10px] font-mono uppercase text-[var(--text-faint)]">Free Cash After CRA</div>
                    <div className={cn('text-base font-bold font-mono tabular-nums mt-1', activeScenario.craReserve.freeCashAfterCraCents < 0 ? 'text-[var(--danger)]' : 'text-[var(--text-strong)]')}>
                      {money(activeScenario.craReserve.freeCashAfterCraCents / 100)}
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)] mt-0.5">Opening minus 13-wk CRA</div>
                  </div>
                  <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-2)] p-3">
                    <div className="text-[10px] font-mono uppercase text-[var(--text-faint)]">13-Week Cash Trough</div>
                    <div className={cn('text-base font-bold font-mono tabular-nums mt-1', activeScenario.lowestBalance.closingCents < 0 ? 'text-[var(--danger)]' : 'text-[#16a063]')}>
                      {money(activeScenario.lowestBalance.closingCents / 100)}
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)] mt-0.5">
                      Week {activeScenario.lowestBalance.weekIndex + 1} · {fmtDate(activeScenario.lowestBalance.date)}
                    </div>
                  </div>
                  <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-2)] p-3">
                    <div className="text-[10px] font-mono uppercase text-[var(--text-faint)]">CRA Coverage Verdict</div>
                    <div className="mt-1">
                      <Badge variant={activeScenario.verdict === 'covered' ? 'paid' : activeScenario.verdict === 'tight' ? 'pending' : 'overdue'}>
                        {activeScenario.verdict === 'covered' ? 'Covered' : activeScenario.verdict === 'tight' ? 'Tight' : 'Shortfall'}
                      </Badge>
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)] mt-1">
                      {activeScenario.cashNeededForFloorCents > 0
                        ? `Needs ${money(activeScenario.cashNeededForFloorCents / 100)} for buffer`
                        : 'Buffer intact'}
                    </div>
                  </div>
                </div>

                <Alert variant={activeScenario.verdict === 'covered' ? 'success' : activeScenario.verdict === 'tight' ? 'warning' : 'danger'}>
                  <span className="inline-flex items-center gap-2 text-sm">
                    {activeScenario.verdict === 'covered' ? <ShieldCheck size={15} /> : <AlertTriangle size={15} />}
                    <span><strong>{activeScenario.name}:</strong> {activeScenario.verdictSummary}</span>
                  </span>
                </Alert>
              </CardBody>
            </Card>

            {neg && (
              <Alert variant="danger" className="mb-4">
                <span className="inline-flex items-center gap-2">
                  <AlertTriangle size={15} />
                  <span>
                    <strong>Cash goes negative in week {neg.weekIndex + 1}</strong> — on{' '}
                    {fmtDateFull(neg.date)} the projected balance reaches{' '}
                    <span className="font-mono tabular-nums">{money(neg.closingCents / 100)}</span>.
                  </span>
                </span>
              </Alert>
            )}

            <Card className="mb-6">
              <CardHeader>
                <span className="inline-flex items-center gap-2">
                  <Landmark size={15} /> Opening position — {fmtDateFull(data.windowStart)}
                </span>
                <span className="spacer" />
                <span className="font-mono tabular-nums font-semibold text-[var(--text-strong)]">
                  {money(data.openingCents / 100)}
                </span>
              </CardHeader>
              <CardBody>
                {data.accounts.length === 0 ? (
                  <p className="text-sm text-[var(--text-muted)]">
                    No bank accounts on file — the outlook starts from zero. Add a bank account to
                    anchor it to a real position.
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-x-8 gap-y-1">
                    {data.accounts.map((a) => (
                      <span key={a.name} className="text-sm text-[var(--text-muted)]">
                        {a.name}:{' '}
                        <span className="font-mono tabular-nums text-[var(--text)]">
                          {money(a.balanceCents / 100)}
                        </span>
                      </span>
                    ))}
                  </div>
                )}
              </CardBody>
            </Card>

            <Card className="mb-6">
              <CardBody>
                <div className="grid grid-cols-[28px_1fr_110px_110px_110px_120px] gap-2 pb-2 border-b border-[var(--border)] font-mono text-[10px] uppercase tracking-[0.08em] text-[var(--text-faint)]">
                  <div />
                  <div>Week ({activeScenario.name})</div>
                  <div className="text-right">In</div>
                  <div className="text-right">Out</div>
                  <div className="text-right">Net</div>
                  <div className="text-right">Balance</div>
                </div>
                {activeWeeks.map((week) => {
                  const isOpen = expanded === week.index;
                  return (
                    <div key={week.index} className="border-b border-[var(--surface-3)] last:border-b-0">
                      <button
                        onClick={() => setExpanded(isOpen ? null : week.index)}
                        className="w-full grid grid-cols-[28px_1fr_110px_110px_110px_120px] gap-2 py-2.5 text-left items-baseline hover:bg-[var(--surface-2)] transition-colors"
                      >
                        <span className="text-[var(--text-faint)]">
                          {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        </span>
                        <span className="text-sm text-[var(--text)]">
                          <span className="font-medium text-[var(--text-strong)]">Week {week.index + 1}</span>{' '}
                          <span className="text-[var(--text-muted)]">
                            {fmtDate(week.start)} – {fmtDate(week.end)}
                          </span>
                          {week.items.length > 0 && (
                            <span className="text-xs text-[var(--text-faint)]"> · {week.items.length} item{week.items.length === 1 ? '' : 's'}</span>
                          )}
                        </span>
                        <span className="text-right font-mono tabular-nums text-sm text-[var(--success)]">
                          {week.inflowCents > 0 ? money(week.inflowCents / 100) : '—'}
                        </span>
                        <span className="text-right font-mono tabular-nums text-sm text-[var(--text)]">
                          {week.outflowCents > 0 ? money(week.outflowCents / 100) : '—'}
                        </span>
                        <span className={cn('text-right font-mono tabular-nums text-sm', week.netCents < 0 ? 'text-[var(--danger)]' : 'text-[var(--text)]')}>
                          {week.netCents !== 0 ? money(week.netCents / 100, true) : '—'}
                        </span>
                        <span className={cn('text-right font-mono tabular-nums text-sm font-semibold', week.closingCents < 0 ? 'text-[var(--danger)]' : 'text-[var(--text-strong)]')}>
                          {money(week.closingCents / 100)}
                        </span>
                      </button>
                      {isOpen && (
                        <div className="pb-3 pl-[36px] pr-1">
                          {week.items.length === 0 ? (
                            <p className="text-sm text-[var(--text-muted)] py-1">Nothing due this week.</p>
                          ) : (
                            week.items.map((item, i) => <ItemRow key={`${item.kind}-${item.date}-${i}`} item={item} />)
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
                <div className="grid grid-cols-[28px_1fr_110px_110px_110px_120px] gap-2 pt-2 font-mono text-sm">
                  <div />
                  <div className="font-sans font-medium text-[var(--text-strong)]">13-week total</div>
                  <div className="text-right tabular-nums text-[var(--success)]">{money(totalInflow / 100)}</div>
                  <div className="text-right tabular-nums">{money(totalOutflow / 100)}</div>
                  <div />
                  <div className="text-right tabular-nums font-semibold text-[var(--text-strong)]">
                    {activeWeeks.length > 0 ? money(activeWeeks[activeWeeks.length - 1].closingCents / 100) : '—'}
                  </div>
                </div>
              </CardBody>
            </Card>

            {data.afterWindow.length > 0 && (
              <Card className="mb-6">
                <CardHeader>Just beyond this window</CardHeader>
                <CardBody>
                  {data.afterWindow.map((item, i) => (
                    <ItemRow key={`after-${item.kind}-${item.date}-${i}`} item={item} />
                  ))}
                </CardBody>
              </Card>
            )}

            <Card>
              <CardHeader>
                <span className="inline-flex items-center gap-2">
                  <CalendarClock size={15} /> How this outlook is built
                </span>
              </CardHeader>
              <CardBody>
                <ul className="list-disc pl-5 space-y-1.5">
                  {data.assumptions.map((a) => (
                    <li key={a} className="text-sm text-[var(--text-muted)]">{a}</li>
                  ))}
                </ul>
              </CardBody>
            </Card>
          </>
        )}
      </div>
    </AppShell>
  );
}
