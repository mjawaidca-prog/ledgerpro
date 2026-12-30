'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { AppShell } from '@/components/shell/AppShell';
import { Card, CardHeader, CardBody } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { cn } from '@/lib/cn';
import { formatDistanceToNow } from 'date-fns';
import {
  ArrowRight, Loader2, Users, FileText, AlertTriangle,
  Clock, Briefcase, ShieldCheck, HeartPulse, CalendarClock,
} from 'lucide-react';

interface RankedClientSummary {
  companyId: string;
  companyName: string;
  province: string | null;
  role: string;
  planName: string;
  subscriptionStatus: string;
  memberCount: number;
  lastActivity: string | null;
  readinessScore: number;
  urgencyTier: 'critical' | 'action_needed' | 'on_track';
  gstDeadline: {
    periodEnd: string | null;
    dueDate: string | null;
    daysUntilDue: number | null;
    status: 'overdue' | 'due_soon' | 'upcoming' | 'not_registered';
    label: string;
  };
  t2DueDate: string | null;
  booksHealth: {
    needsAttention: number;
    worthALook: number;
    healthy: number;
    craTaxFlags: number;
  };
  unreconciledCount: number;
  overdueInvoices: number;
  topAction: string;
}

interface FirmPortfolioOverview {
  asOf: string;
  totals: {
    clientCount: number;
    criticalCount: number;
    actionNeededCount: number;
    onTrackCount: number;
    totalHealthAlerts: number;
    totalUnreconciled: number;
    totalOverdueInvoices: number;
    averageReadinessScore: number;
  };
  clients: RankedClientSummary[];
}

export default function AccountantPage() {
  const router = useRouter();
  const [portfolio, setPortfolio] = useState<FirmPortfolioOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [switching, setSwitching] = useState<string | null>(null);

  useEffect(() => {
    fetchClientData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function fetchClientData() {
    setLoading(true);
    try {
      const res = await fetch('/api/accountant/portfolio').then((r) => r.json());
      if (res?.data) setPortfolio(res.data);
    } catch {} finally {
      setLoading(false);
    }
  }

  async function handleSwitch(companyId: string, destination = '/dashboard') {
    setSwitching(companyId);
    try {
      await fetch('/api/companies/switch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ companyId }),
      });
      router.push(destination);
    } catch {} finally {
      setSwitching(null);
    }
  }

  const clients = portfolio?.clients ?? [];
  const totals = portfolio?.totals;

  if (!loading && portfolio && totals && totals.clientCount <= 1) {
    return (
      <AppShell>
        <div className="max-w-2xl mx-auto py-16 text-center">
          <div className="w-16 h-16 rounded-2xl bg-[var(--primary-soft)] grid place-items-center mx-auto mb-4">
            <Briefcase size={28} className="text-[var(--primary)]" />
          </div>
          <h2 className="text-xl font-bold text-[var(--text-strong)] mb-2">Accountant Control Center</h2>
          <p className="text-sm text-[var(--text-muted)] max-w-md mx-auto mb-4">
            The CPA Control Center ranks every client company by live Books Health alerts and upcoming CRA GST/HST &amp; T2 deadlines.
            You currently only have one company, so this multi-client view isn&apos;t needed yet.
          </p>
          <p className="text-xs text-[var(--text-faint)]">
            Add another company from the company switcher to unlock firm-wide tracking.
          </p>
        </div>
      </AppShell>
    );
  }

  const urgencyBadge = (tier: RankedClientSummary['urgencyTier']) =>
    tier === 'critical'
      ? { variant: 'overdue' as const, label: 'Critical' }
      : tier === 'action_needed'
        ? { variant: 'pending' as const, label: 'Action needed' }
        : { variant: 'paid' as const, label: 'On track' };

  return (
    <AppShell>
      <div className="max-w-6xl">
        <div className="content-head">
          <div>
            <h1 className="greet">Accountant Control Center</h1>
            <p className="sub">
              Firm-wide Books Health scores, CRA GST/HST &amp; T2 deadlines, and year-end binder readiness ranked by urgency.
            </p>
          </div>
        </div>

        {loading ? (
          <div className="flex items-center justify-center py-20">
            <Loader2 size={28} className="animate-spin text-[var(--text-muted)]" />
          </div>
        ) : (
          <>
            {totals && (
              <div className="grid grid-cols-2 lg:grid-cols-5 gap-4 mb-6">
                <Card>
                  <CardBody className="p-4">
                    <div className="text-[11px] font-mono uppercase text-[var(--text-muted)]">Clients</div>
                    <div className="text-2xl font-bold font-mono tabular-nums text-[var(--text-strong)] mt-1">
                      {totals.clientCount}
                    </div>
                  </CardBody>
                </Card>
                <Card>
                  <CardBody className="p-4">
                    <div className="text-[11px] font-mono uppercase text-[var(--text-muted)]">Critical / CRA Due</div>
                    <div className={cn('text-2xl font-bold font-mono tabular-nums mt-1', totals.criticalCount > 0 ? 'text-[var(--danger)]' : 'text-[#16a063]')}>
                      {totals.criticalCount}
                    </div>
                  </CardBody>
                </Card>
                <Card>
                  <CardBody className="p-4">
                    <div className="text-[11px] font-mono uppercase text-[var(--text-muted)]">Health Alerts</div>
                    <div className={cn('text-2xl font-bold font-mono tabular-nums mt-1', totals.totalHealthAlerts > 0 ? 'text-[#d97706]' : 'text-[#16a063]')}>
                      {totals.totalHealthAlerts}
                    </div>
                  </CardBody>
                </Card>
                <Card>
                  <CardBody className="p-4">
                    <div className="text-[11px] font-mono uppercase text-[var(--text-muted)]">Unreconciled Rows</div>
                    <div className="text-2xl font-bold font-mono tabular-nums text-[var(--text-strong)] mt-1">
                      {totals.totalUnreconciled}
                    </div>
                  </CardBody>
                </Card>
                <Card>
                  <CardBody className="p-4">
                    <div className="text-[11px] font-mono uppercase text-[var(--text-muted)]">Avg Readiness</div>
                    <div className="text-2xl font-bold font-mono tabular-nums text-[#16a063] mt-1">
                      {totals.averageReadinessScore}/100
                    </div>
                  </CardBody>
                </Card>
              </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              {clients.map((c) => {
                const ub = urgencyBadge(c.urgencyTier);
                return (
                  <Card key={c.companyId} className="hover:shadow-[var(--shadow-md)] transition-shadow">
                    <CardHeader>
                      <div className="flex items-center justify-between w-full gap-3">
                        <div className="flex items-center gap-3 min-w-0">
                          <div
                            className="w-10 h-10 shrink-0 rounded-xl grid place-items-center text-white font-bold text-sm"
                            style={{ background: c.urgencyTier === 'critical' ? 'linear-gradient(135deg, #e0484e, #f87171)' : 'linear-gradient(135deg, #1f6feb, #7c3aed)' }}
                          >
                            {c.companyName.charAt(0)}
                          </div>
                          <div className="min-w-0">
                            <h3 className="text-base font-bold text-[var(--text-strong)] truncate">{c.companyName}</h3>
                            <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
                              <span className="text-[10px] font-mono uppercase text-[var(--text-faint)]">
                                {c.role}{c.province ? ` · ${c.province}` : ''}
                              </span>
                              <Badge variant={ub.variant}>{ub.label}</Badge>
                              <Badge variant="info">Readiness {c.readinessScore}/100</Badge>
                            </div>
                          </div>
                        </div>
                        <span className="text-xs font-semibold text-[var(--text-muted)] shrink-0">
                          {c.planName}
                        </span>
                      </div>
                    </CardHeader>
                    <CardBody>
                      <div className="mb-3 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-xs">
                        <div className="flex items-center gap-1.5 font-semibold text-[var(--text-strong)]">
                          <CalendarClock size={13} className={c.gstDeadline.status === 'overdue' ? 'text-[var(--danger)]' : 'text-[var(--primary)]'} />
                          <span>{c.gstDeadline.label}</span>
                          {c.t2DueDate && <span className="text-[var(--text-faint)] font-normal">· T2 due {c.t2DueDate}</span>}
                        </div>
                        <p className="text-[var(--text-muted)] mt-1">{c.topAction}</p>
                      </div>

                      <div className="grid grid-cols-4 gap-2 mb-4">
                        {[
                          { label: 'Health', value: String(c.booksHealth.needsAttention), icon: HeartPulse, color: c.booksHealth.needsAttention > 0 ? 'var(--danger)' : '#16a063' },
                          { label: 'Unreconciled', value: String(c.unreconciledCount), icon: ShieldCheck, color: c.unreconciledCount > 0 ? '#d97706' : 'var(--text-muted)' },
                          { label: 'Overdue AR', value: String(c.overdueInvoices), icon: AlertTriangle, color: c.overdueInvoices > 0 ? 'var(--danger)' : 'var(--text-muted)' },
                          { label: 'Active', value: c.lastActivity ? formatDistanceToNow(new Date(c.lastActivity), { addSuffix: true }) : '—', icon: Clock, color: 'var(--text-muted)', isText: true },
                        ].map((stat) => (
                          <div key={stat.label} className="bg-[var(--surface-2)] rounded-xl p-2.5 text-center">
                            <div className="flex items-center justify-center gap-1 mb-1">
                              <stat.icon size={11} style={{ color: stat.color }} />
                              <span className="text-[10px] font-mono uppercase text-[var(--text-faint)]">{stat.label}</span>
                            </div>
                            <div className={cn('text-xs font-bold truncate', stat.isText ? 'text-[var(--text-muted)]' : 'font-mono')} style={stat.isText ? undefined : { color: stat.color }}>
                              {stat.value}
                            </div>
                          </div>
                        ))}
                      </div>

                      <div className="flex flex-wrap gap-2">
                        <Button
                          variant="secondary"
                          size="sm"
                          className="flex-1"
                          disabled={switching === c.companyId}
                          onClick={() => handleSwitch(c.companyId, '/dashboard')}
                        >
                          {switching === c.companyId ? (
                            <Loader2 size={14} className="animate-spin" />
                          ) : (
                            <><ArrowRight size={14} /> Open Client</>
                          )}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={switching === c.companyId}
                          onClick={() => handleSwitch(c.companyId, '/reports/books-health')}
                          title="Open Books Health"
                        >
                          <HeartPulse size={14} /> Health
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={switching === c.companyId}
                          onClick={() => handleSwitch(c.companyId, '/reports/year-end-package')}
                          title="Open CRA Audit Binder"
                        >
                          <FileText size={14} /> Binder
                        </Button>
                      </div>
                    </CardBody>
                  </Card>
                );
              })}
            </div>
          </>
        )}
      </div>
    </AppShell>
  );
}
