'use client';

import { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { AppShell } from '@/components/shell/AppShell';
import { Card, CardHeader, CardBody } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Alert } from '@/components/ui/Alert';
import { BUSINESS_TYPES, PROVINCE_OPTIONS } from '@/lib/taxes';
import { derivedFiscalYearEnd, validateFiscalYearEnd } from '@/lib/fiscal-year';
import { activeCompanyFromCompaniesResponse } from '@/lib/active-company';
import { ArrowLeft, Building2, CreditCard, Users, Save, Loader2, Calendar, Download, Upload, DatabaseBackup, Trash2, AlertTriangle, Mail, Copy, RefreshCw } from 'lucide-react';

export default function SettingsPage() {
  const router = useRouter();
  const [company, setCompany] = useState<any>(null);
  const [subscription, setSubscription] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({
    name: '', legalName: '', businessType: 'corporation', businessNumber: '', gstNumber: '',
    province: 'AB', fiscalYearStart: '', fiscalYearEnd: '', firstFiscalYearEnd: '', currency: 'CAD', locale: 'en-CA', timezone: 'America/Edmonton',
  });
  const [message, setMessage] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreResult, setRestoreResult] = useState<{ type: 'success' | 'danger'; text: string } | null>(null);
  const restoreInputRef = useRef<HTMLInputElement>(null);
  // Phase 0.2 — Danger Zone: the user's OTHER companies (the active one
  // can never be deleted from here, or anywhere: the API refuses it).
  const [otherCompanies, setOtherCompanies] = useState<any[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<any>(null);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteMessage, setDeleteMessage] = useState<string | null>(null);
  // Magic Inbox: the active company's email-in receipt address.
  const [inboxAddress, setInboxAddress] = useState('');
  const [inboxBusy, setInboxBusy] = useState(false);
  const [inboxCopied, setInboxCopied] = useState(false);
  const [inboxMessage, setInboxMessage] = useState<string | null>(null);

  useEffect(() => {
    async function load() {
      try {
        const [compRes, subRes, inboxRes] = await Promise.all([
          fetch('/api/companies').then(r => r.json()),
          fetch('/api/subscriptions').then(r => r.json()),
          fetch('/api/receipts/inbox-address').then(r => r.json()).catch(() => null),
        ]);
        if (inboxRes?.data?.address) setInboxAddress(inboxRes.data.address);
        // Phase 0 (P0-1): the ACTIVE company — not data[0] (the oldest
        // membership). Saving this form PUTs to the active company, so the
        // values displayed here must come from that same company.
        const comp: any = activeCompanyFromCompaniesResponse(compRes);
        // Danger Zone list: every company EXCEPT the active one.
        if (Array.isArray(compRes?.data)) {
          setOtherCompanies(compRes.data.filter((c: any) => c.id !== comp?.id));
        }
        if (comp) {
          setCompany(comp);
          setForm({
            name: comp.name || '', legalName: comp.legalName || '',
            businessType: comp.businessType || 'corporation',
            businessNumber: comp.businessNumber || '', gstNumber: comp.gstNumber || '',
            province: comp.province || 'AB',
            fiscalYearStart: comp.fiscalYearStart ? new Date(comp.fiscalYearStart).toISOString().slice(0, 10) : '',
            fiscalYearEnd: comp.fiscalYearEnd ? new Date(comp.fiscalYearEnd).toISOString().slice(0, 10) : '',
            firstFiscalYearEnd: comp.firstFiscalYearEnd ? new Date(comp.firstFiscalYearEnd).toISOString().slice(0, 10) : '',
            currency: comp.currency || 'CAD', locale: comp.locale || 'en-CA', timezone: comp.timezone || 'America/Edmonton',
          });
        }
        setSubscription(subRes.data);
      } catch {} finally { setLoading(false); }
    }
    load();
  }, []);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true); setMessage(null);
    try {
      const res = await fetch('/api/companies', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      });
      if (!res.ok) {
        // Surface the server's reason (e.g. the fiscal year-end
        // 371-day validation) instead of a bare failure.
        const err = await res.json().catch(() => null);
        throw new Error(err?.error || 'Failed');
      }
      setMessage('Settings saved.');
    } catch (err: any) { setMessage(err?.message && err.message !== 'Failed' ? err.message : 'Failed to save.'); }
    finally { setSaving(false); }
  }

  async function handleRotateInbox() {
    if (!confirm('Create a new inbox address? The current address stops working immediately — update anyone who sends receipts to it. Receipts already in the inbox are not affected.')) return;
    setInboxBusy(true); setInboxMessage(null);
    try {
      const res = await fetch('/api/receipts/inbox-address', { method: 'POST' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed');
      setInboxAddress(json.data.address);
      setInboxCopied(false);
      setInboxMessage('New inbox address created. The old one no longer works.');
    } catch { setInboxMessage('Failed to create a new address.'); }
    finally { setInboxBusy(false); }
  }

  async function handleExport() {
    setExporting(true);
    try {
      const res = await fetch('/api/backup/export');
      if (!res.ok) throw new Error('Export failed');
      const blob = await res.blob();
      const disposition = res.headers.get('Content-Disposition') || '';
      const match = disposition.match(/filename="(.+)"/);
      const fileName = match?.[1] || `ledgerpro-backup-${new Date().toISOString().slice(0, 10)}.json`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = fileName; a.click();
      URL.revokeObjectURL(url);
    } catch {
      setRestoreResult({ type: 'danger', text: 'Failed to export backup.' });
    } finally {
      setExporting(false);
    }
  }

  async function handleRestoreFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!confirm('Restore this backup into a brand-new company? Your existing company data will not be touched.')) return;

    setRestoring(true);
    setRestoreResult(null);
    try {
      const text = await file.text();
      const bundle = JSON.parse(text);
      const res = await fetch('/api/backup/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bundle }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Restore failed');
      setRestoreResult({ type: 'success', text: `Restored into new company "${json.data.name}". Use the company switcher to open it.` });
    } catch (err: any) {
      setRestoreResult({ type: 'danger', text: err.message || 'Failed to restore backup — check the file is a valid LedgerPro backup.' });
    } finally {
      setRestoring(false);
    }
  }

  async function handleDeleteCompany() {
    if (!deleteTarget) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await fetch(`/api/companies/${deleteTarget.id}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmName: deleteConfirmText.trim() }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'Failed to delete company');
      setOtherCompanies(prev => prev.filter(c => c.id !== deleteTarget.id));
      setDeleteMessage(`"${deleteTarget.name}" and all of its data were permanently deleted.`);
      setDeleteTarget(null);
      setDeleteConfirmText('');
    } catch (err: any) {
      setDeleteError(err.message || 'Failed to delete company');
    } finally {
      setDeleting(false);
    }
  }

  // Manual first fiscal year end (Nov 2026): the end field shows the
  // manual end when one is set, else the derived end. Inline validation
  // mirrors the API rule (on/after start, at most 371 days).
  const fyEndShown = form.firstFiscalYearEnd || form.fiscalYearEnd;
  const fyEndProblem = form.fiscalYearStart && fyEndShown ? validateFiscalYearEnd(form.fiscalYearStart, fyEndShown) : null;

  if (loading) return <AppShell companyName="Settings" companyPlan=""><div className="flex items-center justify-center h-64"><Loader2 className="animate-spin text-[var(--text-muted)]" size={24} /></div></AppShell>;

  return (
    <AppShell companyName={company?.name || 'Settings'} companyPlan={subscription?.plan?.name || 'Free Trial'}>
      <div className="max-w-2xl">
        <div className="flex items-center gap-4 mb-6">
          <button onClick={() => router.back()} className="p-2 rounded-lg hover:bg-[var(--surface-3)]"><ArrowLeft size={18} className="text-[var(--text-muted)]" /></button>
          <div><h1 className="text-2xl font-bold text-[var(--text-strong)]">Settings</h1><p className="text-sm text-[var(--text-muted)]">Manage your company and subscription.</p></div>
        </div>

        {message && <Alert variant="success" className="mb-4">{message}</Alert>}
        {(!form.businessNumber.trim() || !form.gstNumber.trim() || !form.fiscalYearStart) && (
          <Alert variant="warning" className="mb-4">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span>
                <strong>Tax &amp; CRA setup incomplete:</strong>{' '}
                {[
                  !form.businessNumber.trim() ? 'CRA Business Number (BN)' : null,
                  !form.gstNumber.trim() ? 'GST/HST RT number' : null,
                  !form.fiscalYearStart ? 'Fiscal Year Start' : null,
                ].filter(Boolean).join(', ')}{' '}
                missing. Complete these before filing GST/HST or T2 returns.
              </span>
              <button
                type="button"
                onClick={() => router.push('/settings/tax')}
                className="font-semibold underline whitespace-nowrap"
              >
                Open Tax Setup →
              </button>
            </div>
          </Alert>
        )}

        <div className="space-y-6">
          {/* Company Profile */}
          <Card>
            <CardHeader><div className="flex items-center gap-2"><Building2 size={16} className="text-[var(--text-muted)]" /><h2 className="text-sm font-semibold">Company Profile</h2></div></CardHeader>
            <CardBody>
              <form onSubmit={handleSave} className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="field"><label>Company Name</label><input type="text" className="input" value={form.name} onChange={e => setForm({...form, name: e.target.value})} /></div>
                  <div className="field"><label>Legal Name</label><input type="text" className="input" value={form.legalName} onChange={e => setForm({...form, legalName: e.target.value})} /></div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="field"><label>Business Type</label><select className="input" value={form.businessType} onChange={e => setForm({...form, businessType: e.target.value})}>{BUSINESS_TYPES.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}</select></div>
                  <div className="field"><label>Province</label><select className="input" value={form.province} onChange={e => setForm({...form, province: e.target.value})}>{PROVINCE_OPTIONS.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}</select></div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="field"><label>Business Number (BN)</label><input type="text" className="input" value={form.businessNumber} onChange={e => setForm({...form, businessNumber: e.target.value})} maxLength={9} placeholder="9-digit CRA BN" /></div>
                  <div className="field"><label>GST/HST Number</label><input type="text" className="input" value={form.gstNumber} onChange={e => setForm({...form, gstNumber: e.target.value})} placeholder="e.g. 123456789RT0001" /></div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  <div className="field"><label>Fiscal Year Start</label><input type="date" className="input" value={form.fiscalYearStart} onChange={e => { const start = e.target.value; const derived = start ? derivedFiscalYearEnd(start) : ''; setForm({...form, fiscalYearStart: start, fiscalYearEnd: derived || form.fiscalYearEnd, firstFiscalYearEnd: derived}); }} /></div>
                  {/* Manual first-year end (Nov 2026): defaults to the derived end (start + 1 year − 1 day, the Phase 0 rule) but the owner can set a shorter or longer FIRST fiscal year. Later years then run from the day after this date to its anniversary. Setting it back to the derived date restores automatic behaviour. */}
                  <div className="field"><label>First Fiscal Year End</label><input type="date" className="input" value={fyEndShown} onChange={e => setForm({...form, firstFiscalYearEnd: e.target.value, fiscalYearEnd: e.target.value})} /></div>
                  <div className="field"><label>Currency</label><select className="input" value={form.currency} onChange={e => setForm({...form, currency: e.target.value})}><option>CAD</option><option>USD</option><option>EUR</option><option>GBP</option></select></div>
                </div>
                <p className="text-xs text-[var(--text-muted)]">
                  {form.firstFiscalYearEnd
                    ? 'Manual year-end: your first fiscal year ends on this date; later years run from the day after it to its anniversary. Set it back to the automatic date to remove the manual year-end.'
                    : 'Automatic year-end: the first fiscal year ends one year minus a day after the start. Change the date to set a shorter or longer first fiscal year (up to 371 days).'}
                </p>
                {fyEndProblem && <p className="text-xs text-[var(--danger)]">{fyEndProblem}</p>}
                <Button type="submit" disabled={saving}>{saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} Save Changes</Button>
              </form>
            </CardBody>
          </Card>

          {/* Receipt Inbox (Magic Inbox) */}
          <Card>
            <CardHeader><div className="flex items-center gap-2"><Mail size={16} className="text-[var(--text-muted)]" /><h2 className="text-sm font-semibold">Receipt Inbox</h2></div></CardHeader>
            <CardBody>
              <p className="text-sm text-[var(--text-muted)] mb-4">
                Email or forward receipts and supplier bills to this company&apos;s address and they land in the
                Receipts inbox, read automatically like an upload — nothing posts until you review them there.
                Anyone who knows the address can send to it, so share it only with people who send you receipts.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  readOnly
                  value={inboxAddress}
                  placeholder="Loading…"
                  onFocus={(e) => e.target.select()}
                  className="input min-w-64 flex-1"
                />
                <Button
                  variant="secondary"
                  onClick={async () => {
                    try { await navigator.clipboard.writeText(inboxAddress); setInboxCopied(true); }
                    catch { setInboxCopied(false); }
                  }}
                  disabled={!inboxAddress}
                >
                  <Copy size={14} /> {inboxCopied ? 'Copied' : 'Copy'}
                </Button>
                <Button variant="ghost" onClick={handleRotateInbox} disabled={inboxBusy || !inboxAddress}>
                  {inboxBusy ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />} New address
                </Button>
              </div>
              {inboxMessage && <p className="text-xs text-[var(--text-muted)] mt-3">{inboxMessage}</p>}
            </CardBody>
          </Card>

          {/* Data Backup & Restore */}
          <Card>
            <CardHeader><div className="flex items-center gap-2"><DatabaseBackup size={16} className="text-[var(--text-muted)]" /><h2 className="text-sm font-semibold">Data Backup</h2></div></CardHeader>
            <CardBody>
              {restoreResult && <Alert variant={restoreResult.type} className="mb-4">{restoreResult.text}</Alert>}
              <p className="text-sm text-[var(--text-muted)] mb-4">
                Your database is automatically backed up by our hosting provider (Neon), which supports point-in-time recovery.
                This is a self-serve copy of your own data, independent of that — useful for your own records or migrating to a new company.
              </p>
              <div className="flex items-center gap-3">
                <Button variant="secondary" onClick={handleExport} disabled={exporting}>
                  {exporting ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} Download Backup
                </Button>
                <Button variant="ghost" onClick={() => restoreInputRef.current?.click()} disabled={restoring}>
                  {restoring ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />} Restore into New Company
                </Button>
                <input ref={restoreInputRef} type="file" accept="application/json" className="hidden" onChange={handleRestoreFile} disabled={restoring} />
              </div>
              <div className="mt-4 pt-4 border-t border-[var(--border)]">
                <Button variant="ghost" onClick={() => router.push('/settings/import-trial-balance')} className="text-sm">
                  Import Opening Trial Balance (from QBO or another system)
                </Button>
                <Button variant="ghost" onClick={() => router.push('/settings/exchange-rates')} className="text-sm">
                  Manage FX Rates (for consolidated reports)
                </Button>
                <Button variant="ghost" onClick={() => router.push('/settings/currencies')} className="text-sm">
                  Currency Setup (home currency, rate source, FX accounts)
                </Button>
                <Button variant="ghost" onClick={() => router.push('/settings/tax')} className="text-sm">
                  Tax Setup (registrations, GST/HST accounts, Tax Workpapers)
                </Button>
              </div>
              <p className="text-xs text-[var(--text-faint)] mt-3">
                Restoring always creates a brand-new company — it never overwrites an existing one. Bank feed connections, audit
                log history, and import batch history are not included in backups.
              </p>
            </CardBody>
          </Card>

          {/* Subscription */}
          <Card>
            <CardHeader><div className="flex items-center gap-2"><CreditCard size={16} className="text-[var(--text-muted)]" /><h2 className="text-sm font-semibold">Subscription</h2></div></CardHeader>
            <CardBody>
              {subscription ? (
                <div className="space-y-3">
                  <div className="flex justify-between text-sm"><span className="text-[var(--text-muted)]">Plan</span><span className="font-medium text-[var(--text-strong)]">{subscription.plan?.name || 'Free Trial'}</span></div>
                  <div className="flex justify-between text-sm"><span className="text-[var(--text-muted)]">Status</span><span className="font-medium text-[var(--accent)]">{subscription.status}</span></div>
                  {subscription.trialEndsAt && <div className="flex justify-between text-sm"><span className="text-[var(--text-muted)]">Trial Ends</span><span className="font-medium text-[var(--text)]">{new Date(subscription.trialEndsAt).toLocaleDateString()}</span></div>}
                  <div className="flex justify-between text-sm"><span className="text-[var(--text-muted)]">Price</span><span className="font-medium text-[var(--text)]">${Number(subscription.plan?.monthlyPrice || 0)}/mo</span></div>
                </div>
              ) : <p className="text-sm text-[var(--text-muted)]">No active subscription.</p>}
              <div className="mt-4 pt-4 border-t border-[var(--border)]">
                <Button variant="ghost" onClick={() => router.push('/settings/billing')} className="text-sm">Upgrade Plan</Button>
              </div>
            </CardBody>
          </Card>

          {/* Team */}
          <Card>
            <CardHeader><div className="flex items-center gap-2"><Users size={16} className="text-[var(--text-muted)]" /><h2 className="text-sm font-semibold">Team</h2></div></CardHeader>
            <CardBody>
              <p className="text-sm text-[var(--text-muted)] mb-3">Invite team members to collaborate.</p>
              <Button variant="ghost" onClick={() => router.push('/settings/team')}>Manage Team</Button>
            </CardBody>
          </Card>

          {/* Danger Zone — Phase 0.2: permanent company deletion.
              Only NON-active companies are listed: the API refuses to
              delete the active company or your only company, and only
              owners ever succeed (the API answers 403 otherwise). */}
          <Card className="border-[var(--danger-soft-border)]">
            <CardHeader><div className="flex items-center gap-2"><AlertTriangle size={16} className="text-[var(--danger)]" /><h2 className="text-sm font-semibold text-[var(--danger)]">Danger Zone</h2></div></CardHeader>
            <CardBody>
              {deleteMessage && <Alert variant="success" className="mb-4">{deleteMessage}</Alert>}
              <h3 className="text-sm font-semibold text-[var(--text-strong)] mb-1">Delete a company</h3>
              <p className="text-sm text-[var(--text-muted)] mb-4">
                Permanently delete one of your other companies and ALL of its data — accounts, transactions,
                journal entries, invoices, bills, contacts and settings. This cannot be undone. Your active
                company ({company?.name || 'this company'}) is not listed and cannot be deleted here; switch
                to another company first if you ever need to delete it.
              </p>
              {otherCompanies.length === 0 ? (
                <p className="text-sm text-[var(--text-faint)]">You have no other companies.</p>
              ) : (
                <div className="divide-y divide-[var(--border)] border border-[var(--border)] rounded-lg">
                  {otherCompanies.map((c: any) => (
                    <div key={c.id} className="flex items-center justify-between px-4 py-3">
                      <div>
                        <div className="text-sm font-medium text-[var(--text-strong)]">{c.name}</div>
                        <div className="text-xs text-[var(--text-faint)]">{c.plan || 'Free Trial'}{c.role ? ` · your role: ${c.role}` : ''}</div>
                      </div>
                      <Button variant="destructive" size="sm" onClick={() => { setDeleteTarget(c); setDeleteConfirmText(''); setDeleteError(null); }}>
                        <Trash2 size={14} /> Delete
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </CardBody>
          </Card>
        </div>
      </div>

      {/* Delete confirmation dialog — requires typing the exact name */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label={`Delete ${deleteTarget.name}`}>
          <div className="w-full max-w-md rounded-xl bg-[var(--surface)] border border-[var(--border)] shadow-xl p-6">
            <div className="flex items-center gap-2 mb-3">
              <AlertTriangle size={18} className="text-[var(--danger)]" />
              <h2 className="text-base font-semibold text-[var(--text-strong)]">Delete “{deleteTarget.name}” permanently?</h2>
            </div>
            <p className="text-sm text-[var(--text-muted)] mb-4">
              This permanently deletes <strong className="text-[var(--text-strong)]">{deleteTarget.name}</strong> and
              all of its data — accounts, transactions, journal entries, invoices, bills, contacts and settings.
              There is no undo and no recovery. Consider downloading a backup from Data Backup above first.
            </p>
            {deleteError && <Alert variant="danger" className="mb-4">{deleteError}</Alert>}
            <div className="field mb-4">
              <label>Type the company name exactly to confirm: <strong>{deleteTarget.legalName || deleteTarget.name}</strong></label>
              <input
                type="text"
                className="input"
                value={deleteConfirmText}
                onChange={e => setDeleteConfirmText(e.target.value)}
                placeholder={deleteTarget.legalName || deleteTarget.name}
                autoFocus
              />
            </div>
            <div className="flex justify-end gap-3">
              <Button variant="ghost" onClick={() => setDeleteTarget(null)} disabled={deleting}>Cancel</Button>
              <Button
                variant="destructive"
                onClick={handleDeleteCompany}
                disabled={deleting || (deleteConfirmText.trim() !== deleteTarget.name && deleteConfirmText.trim() !== (deleteTarget.legalName || ''))}
              >
                {deleting ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />} Delete permanently
              </Button>
            </div>
          </div>
        </div>
      )}
    </AppShell>
  );
}
