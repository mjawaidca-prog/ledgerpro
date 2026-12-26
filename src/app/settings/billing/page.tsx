'use client';

import { useState, useEffect, Suspense } from 'react';
import { AppShell } from '@/components/shell/AppShell';
import { Card, CardHeader, CardBody } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Alert } from '@/components/ui/Alert';
import { cn } from '@/lib/cn';
import { billingSwitchRoute } from '@/lib/billing';
import { money } from '@/lib/money';
import { format } from 'date-fns';
import {
  ArrowLeft, CreditCard, Check, Loader2, ExternalLink,
  Building2, Users, Download, FileText, ArrowRight,
} from 'lucide-react';
import { useRouter, useSearchParams } from 'next/navigation';

interface Plan {
  id: string;
  name: string;
  monthlyPrice: number;
  annualPrice: number;
  maxUsers: number;
  maxCompanies: number;
  maxTransactions: number;
  maxBankAccounts: number;
  csvExport: boolean;
  pdfReports: boolean;
  bankFeeds: boolean;
  customReports: boolean;
  prioritySupport: boolean;
  whiteLabel: boolean;
}

interface SubscriptionData {
  id: string;
  planId: string;
  status: string;
  stripeSubscriptionId?: string | null;
  trialEndsAt: string | null;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  plan: Plan;
}

function BillingContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const checkoutStatus = searchParams.get('checkout');

  const [subscription, setSubscription] = useState<SubscriptionData | null>(null);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [loading, setLoading] = useState(true);
  const [switching, setSwitching] = useState<string | null>(null);
  const [interval, setBillingInterval] = useState<'month' | 'year'>('month');
  const [managing, setManaging] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'danger'; text: string } | null>(null);

  useEffect(() => {
    if (checkoutStatus === 'success') {
      setMessage({ type: 'success', text: 'Payment successful! Your subscription has been updated.' });
      // Clean the URL
      window.history.replaceState({}, '', '/settings/billing');
    } else if (checkoutStatus === 'canceled') {
      setMessage({ type: 'danger', text: 'Checkout was canceled. Your plan has not been changed.' });
      window.history.replaceState({}, '', '/settings/billing');
    }
  }, [checkoutStatus]);

  useEffect(() => {
    async function load() {
      try {
        const [subRes, plansRes] = await Promise.all([
          fetch('/api/subscriptions').then((r) => r.json()),
          fetch('/api/subscriptions/plans').then((r) => r.json()),
        ]);
        setSubscription(subRes.data);
        setPlans(plansRes.data || []);
      } catch {} finally {
        setLoading(false);
      }
    }
    load();
  }, []);

  async function handleSwitchPlan(plan: Plan) {
    const planId = plan.id;
    setSwitching(planId);
    setMessage(null);

    // Free (direct downgrade) and Owner (platform-admin comp grant —
    // only listed for platform admins) go through PUT
    // /api/subscriptions; decidePlanSwitch enforces who may do what
    // server-side. Routing Owner to Stripe Checkout instead made the
    // comp grant unreachable: checkout rejects it unconditionally
    // with owner_plan_platform_only.
    if (billingSwitchRoute(plan) === 'direct') {
      try {
        const res = await fetch('/api/subscriptions', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ planId }),
        });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || 'Failed to switch plan');
        setSubscription(json.data);
        setMessage({
          type: 'success',
          text: `Switched to ${json.data.plan.name}.${json.warning ? ` ${json.warning}` : ''}`,
        });
      } catch (err: any) {
        setMessage({ type: 'danger', text: err.message });
      } finally {
        setSwitching(null);
      }
      return;
    }

    // A live Stripe subscription is changed/canceled in the billing
    // portal (proration handled by Stripe). A fresh Checkout would
    // double-bill, and a direct switch here would leave Stripe
    // charging for a plan no longer held — the API enforces the same
    // rule server-side (409 portal_required).
    const hasLiveStripeSub =
      !!subscription?.stripeSubscriptionId &&
      (subscription.status === 'active' || subscription.status === 'past_due');
    if (hasLiveStripeSub) {
      setSwitching(null);
      await handleManageBilling();
      return;
    }

    // Paid plans — Stripe Checkout at the selected interval. The plan
    // is applied by the webhook once payment succeeds.
    try {
      const res = await fetch('/api/stripe/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planId, interval }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to start checkout');
      if (json.data?.url) {
        window.location.href = json.data.url;
      } else {
        throw new Error('No checkout URL returned');
      }
    } catch (err: any) {
      setMessage({ type: 'danger', text: err.message });
    } finally {
      setSwitching(null);
    }
  }

  async function handleManageBilling() {
    setManaging(true);
    setMessage(null);
    try {
      const res = await fetch('/api/stripe/portal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const json = await res.json();
      // Prefer the human-readable message when the API sends one
      // (e.g. combo customers are directed to Nexvar Pay); `error`
      // may be a machine code.
      if (!res.ok) throw new Error(json.message || json.error || 'Failed to open billing portal');
      if (json.data?.url) {
        window.location.href = json.data.url;
      }
    } catch (err: any) {
      setMessage({ type: 'danger', text: err.message });
    } finally {
      setManaging(false);
    }
  }

  if (loading) {
    return (
      <AppShell companyName="Billing" companyPlan="">
        <div className="flex items-center justify-center h-64">
          <Loader2 size={24} className="animate-spin text-[var(--text-muted)]" />
        </div>
      </AppShell>
    );
  }

  const currentPlan = subscription?.plan;
  // Combo is sold/managed in Nexvar Pay: it never appears as a
  // standalone plan card here, but renders above as the current plan.
  const isComboCurrent = currentPlan?.id === 'plan_combo' || currentPlan?.name === 'Combo';
  const visiblePlans = plans.filter((plan) => plan.id !== 'plan_combo' && plan.name !== 'Combo');
  const isTrialing = subscription?.status === 'trialing';
  const isActive = subscription?.status === 'active';
  const trialEnd = subscription?.trialEndsAt ? format(new Date(subscription.trialEndsAt), 'MMM d, yyyy') : null;

  return (
    <AppShell companyName="Billing" companyPlan={currentPlan?.name || ''}>
      <div className="max-w-4xl">
        {/* Header */}
        <div className="flex items-center gap-4 mb-6">
          <button onClick={() => router.push('/settings')} className="p-2 rounded-lg hover:bg-[var(--surface-3)]">
            <ArrowLeft size={18} className="text-[var(--text-muted)]" />
          </button>
          <div>
            <h1 className="text-2xl font-bold text-[var(--text-strong)]">Billing & Plans</h1>
            <p className="text-sm text-[var(--text-muted)]">Manage your subscription and plan.</p>
          </div>
        </div>

        {message && <Alert variant={message.type} className="mb-4">{message.text}</Alert>}

        {/* Current plan */}
        {currentPlan && (
          <Card className="mb-6">
            <CardHeader>
              <h3 className="font-semibold text-[var(--text-strong)]">
                <CreditCard size={16} className="inline mr-2" />
                Current Plan
              </h3>
            </CardHeader>
            <CardBody>
              <div className="flex items-center justify-between">
                <div>
                  <div className="flex items-center gap-2 mb-1">
                    <span className="text-lg font-bold text-[var(--text-strong)]">{currentPlan.name}</span>
                    {isTrialing && <Badge variant="pending">Trial</Badge>}
                    {isActive && <Badge variant="paid">Active</Badge>}
                    {subscription?.status === 'past_due' && <Badge variant="overdue">Past Due</Badge>}
                    {subscription?.status === 'canceled' && <Badge variant="draft">Canceled</Badge>}
                  </div>
                  <p className="text-sm text-[var(--text-muted)]">
                    ${currentPlan.monthlyPrice}/month or ${currentPlan.annualPrice}/year
                    {isComboCurrent && ' · Books + Payroll Combo, includes 2 employees (+$2/employee/month after that), CAD before tax. Billed and managed in Nexvar Pay — one subscription covers both apps.'}
                  </p>
                  {isTrialing && trialEnd && (
                    <p className="text-xs text-[var(--text-muted)] mt-1">
                      Trial ends {trialEnd}. You won&apos;t be charged until then.
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-3">
                  <div className="flex items-center gap-3 text-xs text-[var(--text-muted)]">
                    <span className="flex items-center gap-1"><Users size={13} /> {currentPlan.maxUsers} user{currentPlan.maxUsers !== 1 ? 's' : ''}</span>
                    <span className="flex items-center gap-1"><Building2 size={13} /> {currentPlan.maxBankAccounts} accounts</span>
                    <span className="flex items-center gap-1"><FileText size={13} /> {currentPlan.maxTransactions.toLocaleString()} txs</span>
                  </div>
                  {isComboCurrent ? (
                    <a href="https://nexvarpay.nexvarlab.com" target="_blank" rel="noreferrer">
                      <Button variant="secondary" size="sm">
                        <ExternalLink size={14} /> Manage in Nexvar Pay
                      </Button>
                    </a>
                  ) : (subscription?.status === 'active' || subscription?.status === 'past_due') && (
                    <Button variant="secondary" size="sm" onClick={handleManageBilling} disabled={managing}>
                      {managing ? <Loader2 size={14} className="animate-spin" /> : <ExternalLink size={14} />}
                      Manage Billing
                    </Button>
                  )}
                </div>
              </div>
            </CardBody>
          </Card>
        )}

        {/* Plan comparison */}
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-lg font-bold text-[var(--text-strong)]">Available Plans</h3>
          <div className="flex items-center gap-1 rounded-lg border border-[var(--border)] p-1">
            <button
              onClick={() => setBillingInterval('month')}
              className={cn('px-3 py-1 text-sm rounded-md', interval === 'month' ? 'bg-[var(--primary)] text-white' : 'text-[var(--text-muted)]')}
            >
              Monthly
            </button>
            <button
              onClick={() => setBillingInterval('year')}
              className={cn('px-3 py-1 text-sm rounded-md', interval === 'year' ? 'bg-[var(--primary)] text-white' : 'text-[var(--text-muted)]')}
            >
              Annual (2 months free)
            </button>
          </div>
        </div>
        <p className="text-xs text-[var(--text-muted)] mb-4">Prices in CAD, before tax. Applicable GST/HST/PST/QST is calculated at checkout when tax collection is enabled.</p>
        <div className="grid grid-cols-4 gap-4">
          {visiblePlans.map((plan) => {
            const isCurrent = plan.id === currentPlan?.id;
            return (
              <Card
                key={plan.id}
                className={cn(
                  'transition-all',
                  isCurrent && 'ring-2 ring-[var(--border-focus)] border-[var(--border-focus)]'
                )}
              >
                <CardHeader>
                  <h4 className="font-bold text-[var(--text-strong)]">{plan.name}</h4>
                  <div className="mt-2">
                    <span className="text-2xl font-bold text-[var(--text-strong)]">${interval === 'year' ? plan.annualPrice : plan.monthlyPrice}</span>
                    <span className="text-sm text-[var(--text-muted)]">{interval === 'year' ? '/yr' : '/mo'}</span>
                  </div>
                </CardHeader>
                <CardBody className="space-y-3">
                  <ul className="space-y-2 text-sm">
                    <li className="flex items-center gap-2 text-[var(--text-muted)]">
                      <Check size={13} className="text-[var(--success)] flex-none" />
                      {plan.maxUsers} user{plan.maxUsers !== 1 ? 's' : ''}
                    </li>
                    <li className="flex items-center gap-2 text-[var(--text-muted)]">
                      <Check size={13} className="text-[var(--success)] flex-none" />
                      {plan.maxBankAccounts} bank accounts
                    </li>
                    <li className="flex items-center gap-2 text-[var(--text-muted)]">
                      <Check size={13} className="text-[var(--success)] flex-none" />
                      {plan.maxTransactions.toLocaleString()} transactions
                    </li>
                    {plan.csvExport && (
                      <li className="flex items-center gap-2 text-[var(--text-muted)]">
                        <Check size={13} className="text-[var(--success)] flex-none" />
                        CSV Export
                      </li>
                    )}
                    {plan.pdfReports && (
                      <li className="flex items-center gap-2 text-[var(--text-muted)]">
                        <Check size={13} className="text-[var(--success)] flex-none" />
                        PDF Reports
                      </li>
                    )}
                    {plan.bankFeeds && (
                      <li className="flex items-center gap-2 text-[var(--text-muted)]">
                        <Check size={13} className="text-[var(--success)] flex-none" />
                        Bank Feeds
                      </li>
                    )}
                    {plan.customReports && (
                      <li className="flex items-center gap-2 text-[var(--text-muted)]">
                        <Check size={13} className="text-[var(--success)] flex-none" />
                        Custom Reports
                      </li>
                    )}
                    {plan.prioritySupport && (
                      <li className="flex items-center gap-2 text-[var(--text-muted)]">
                        <Check size={13} className="text-[var(--success)] flex-none" />
                        Priority Support
                      </li>
                    )}
                  </ul>
                  {isCurrent ? (
                    <Button variant="secondary" disabled className="w-full">Current Plan</Button>
                  ) : isComboCurrent ? (
                    <Button variant="secondary" disabled className="w-full">Managed in Nexvar Pay</Button>
                  ) : (
                    <Button
                      variant={plan.monthlyPrice > (currentPlan?.monthlyPrice || 0) ? 'primary' : 'secondary'}
                      className="w-full"
                      onClick={() => handleSwitchPlan(plan)}
                      disabled={switching === plan.id}
                    >
                      {switching === plan.id ? (
                        <Loader2 size={14} className="animate-spin" />
                      ) : (
                        <ArrowRight size={14} />
                      )}
                      {currentPlan?.monthlyPrice === 0 && plan.monthlyPrice > 0
                        ? 'Subscribe'
                        : plan.monthlyPrice > (currentPlan?.monthlyPrice || 0)
                        ? 'Upgrade'
                        : plan.id === 'plan_free'
                        ? 'Cancel Subscription'
                        : 'Switch'}
                    </Button>
                  )}
                </CardBody>
              </Card>
            );
          })}
        </div>

        {/* Stripe note */}
        <p className="text-xs text-[var(--text-faint)] mt-6 text-center">
          Payments are processed securely via Stripe. You can cancel anytime.
          {(subscription?.status === 'active' || subscription?.status === 'past_due') && (
            <> <button onClick={handleManageBilling} disabled={managing} className="text-[var(--accent)] hover:underline">Manage billing, payment methods, and invoices</button>.</>
          )}
        </p>
      </div>
    </AppShell>
  );
}

export default function BillingPage() {
  return (
    <Suspense fallback={
      <AppShell companyName="Billing" companyPlan="">
        <div className="flex items-center justify-center h-64">
          <Loader2 size={24} className="animate-spin text-[var(--text-muted)]" />
        </div>
      </AppShell>
    }>
      <BillingContent />
    </Suspense>
  );
}
