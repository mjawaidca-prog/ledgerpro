'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AppShell } from '@/components/shell/AppShell';
import { ArrowLeft, Loader2, Plus, Trash2, ChevronUp, ChevronDown, Play } from 'lucide-react';
import { cn } from '@/lib/cn';
import { fetchWithTenantHeaders } from '@/lib/tenant-client';
import {
  assessTaxSetupFromApiPayload,
  BANKING_TAX_PRESETS,
  getBankingTaxPreset,
  suggestDefaultTaxCode,
} from '@/lib/banking/tax-presets';
import { filterCategorizableAccounts, groupCategorizableAccounts } from '@/lib/banking/categorizable-accounts';

interface BankRule {
  id: string;
  name: string;
  order: number;
  op: string;
  value: string;
  anyOf: string[];
  scope: { accountIds: string[] | 'all'; direction: string };
  setCategoryCode: string | null;
  setTaxCode: string | null;
  autoPost: boolean;
  appliedCount: number;
  enabled: boolean;
}

interface ChartAcct {
  id: string;
  code: string;
  name: string;
  type: string;
  detailType?: string | null;
  parentCode?: string | null;
  active?: boolean;
}

interface BankAcct {
  id: string;
  name: string;
  mask: string | null;
  glAccountCode: string | null;
}

interface ReplayPreview {
  ruleId: string;
  ruleName: string;
  matched: number;
  total: number;
  samples: { id: string; date: string; description: string; amount: number }[];
  applying: boolean;
}

const EMPTY_FORM = {
  name: '',
  op: 'contains',
  value: '',
  categoryCode: '',
  taxCode: '',
  accountScope: 'all',
  autoPost: false,
  direction: 'both',
};

export default function RulesPage() {
  const router = useRouter();
  const [rules, setRules] = useState<BankRule[] | null>(null);
  const [chartAccounts, setChartAccounts] = useState<ChartAcct[]>([]);
  const [bankAccounts, setBankAccounts] = useState<BankAcct[]>([]);
  const [taxContext, setTaxContext] = useState<{ province: string | null; hasActiveRegistration: boolean }>({
    province: null,
    hasActiveRegistration: false,
  });
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [formTaxHint, setFormTaxHint] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<ReplayPreview | null>(null);
  const [previewLoadingId, setPreviewLoadingId] = useState<string | null>(null);
  const [updatingRuleTaxId, setUpdatingRuleTaxId] = useState<string | null>(null);

  const load = useCallback(() => {
    fetchWithTenantHeaders('/api/bank-rules')
      .then((r) => r.json())
      .then((json) => setRules(json.data ?? []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    load();
    fetchWithTenantHeaders('/api/coa')
      .then((r) => r.json())
      .then((json) => setChartAccounts(Array.isArray(json.data) ? json.data : []))
      .catch(() => {});
    fetchWithTenantHeaders('/api/accounts')
      .then((r) => r.json())
      .then((json) => setBankAccounts(Array.isArray(json.data) ? json.data : []))
      .catch(() => {});
    Promise.all([
      fetchWithTenantHeaders('/api/tax/setup').then((r) => r.json()).catch(() => ({})),
      fetchWithTenantHeaders('/api/companies').then((r) => r.json()).catch(() => ({})),
    ]).then(([taxJson, compJson]) => {
      const companies = Array.isArray(compJson?.data) ? compJson.data : [];
      const activeComp = companies.find((c: any) => c.id === compJson?.activeCompanyId) || companies[0];
      const assessed = assessTaxSetupFromApiPayload(taxJson?.data, activeComp);
      setTaxContext({
        province: assessed.province,
        hasActiveRegistration: assessed.hasActiveRegistration,
      });
    });
  }, [load]);

  const categorizableAccounts = useMemo(
    () =>
      filterCategorizableAccounts(
        chartAccounts,
        bankAccounts.map((a) => a.glAccountCode).filter((c): c is string => Boolean(c)),
      ),
    [chartAccounts, bankAccounts],
  );
  const groupedCategories = useMemo(
    () => groupCategorizableAccounts(categorizableAccounts),
    [categorizableAccounts],
  );
  const coaByCode = useMemo(() => {
    const m = new Map<string, ChartAcct>();
    for (const c of chartAccounts) m.set(c.code, c);
    return m;
  }, [chartAccounts]);
  const coaNameByCode = useMemo(() => {
    const m = new Map<string, string>();
    for (const c of chartAccounts) m.set(c.code, `${c.code} — ${c.name}`);
    return m;
  }, [chartAccounts]);
  const bankNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const a of bankAccounts) m.set(a.id, a.mask ? `${a.name} (··${a.mask})` : a.name);
    return m;
  }, [bankAccounts]);

  const cancelForm = () => {
    setShowForm(false);
    setForm(EMPTY_FORM);
    setFormTaxHint(null);
    setError(null);
  };

  const handleCategoryChange = (categoryCode: string) => {
    const coa = categoryCode ? coaByCode.get(categoryCode) : null;
    if (!coa) {
      setForm((prev) => ({ ...prev, categoryCode, taxCode: '' }));
      setFormTaxHint(null);
      return;
    }
    const suggested = suggestDefaultTaxCode({
      companyProvince: taxContext.province,
      hasActiveRegistration: taxContext.hasActiveRegistration,
      accountCode: coa.code,
      accountName: coa.name,
      accountType: coa.type,
      detailType: coa.detailType ?? null,
      description: form.value || form.name,
    });
    setForm((prev) => ({ ...prev, categoryCode, taxCode: suggested.taxCode }));
    setFormTaxHint(suggested.reason);
  };

  const save = async () => {
    if (!form.name.trim() || !form.value.trim()) {
      setError('Rule name and match text are required.');
      return;
    }
    const selectedCoa = form.categoryCode ? coaByCode.get(form.categoryCode) : null;
    if (form.categoryCode && !selectedCoa) {
      setError('Select a valid category from your Chart of Accounts.');
      return;
    }
    const isOperating = selectedCoa && (selectedCoa.type === 'income' || selectedCoa.type === 'expense');
    if (isOperating && !form.taxCode) {
      setError('Select a Tax Code for operating income/expense rules (choose GST/HST, Exempt, Zero-rated, Out of scope, or No tax).');
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const accountIds: string[] | 'all' = form.accountScope === 'all' ? 'all' : [form.accountScope];
      const preset = getBankingTaxPreset(form.taxCode);
      const res = await fetchWithTenantHeaders('/api/bank-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: form.name.trim(),
          op: form.op,
          value: form.value.trim(),
          scope: { accountIds, direction: form.direction },
          setCategoryCode: form.categoryCode || null,
          setTaxCode: form.taxCode || null,
          setTaxRate: preset && preset.code ? preset.ratePct : null,
          autoPost: form.autoPost,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error || 'Failed to save rule');
      setShowForm(false);
      setForm(EMPTY_FORM);
      setFormTaxHint(null);
      setNotice('Rule saved. Use "Preview & apply" to test it against existing To Review rows.');
      load();
    } catch (e: any) {
      setError(e?.message || 'Failed to save the rule.');
    } finally {
      setSaving(false);
    }
  };

  const previewRule = async (rule: BankRule) => {
    setPreviewLoadingId(rule.id);
    setError(null);
    setNotice(null);
    try {
      const res = await fetchWithTenantHeaders(`/api/bank-rules/${rule.id}/replay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ previewOnly: true }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error || 'Preview failed');
      setPreview({
        ruleId: rule.id,
        ruleName: rule.name,
        matched: Number(json.data?.matched) || 0,
        total: Number(json.data?.total) || 0,
        samples: Array.isArray(json.data?.samples) ? json.data.samples : [],
        applying: false,
      });
    } catch (e: any) {
      setError(e?.message || 'Failed to preview rule.');
    } finally {
      setPreviewLoadingId(null);
    }
  };

  const applyPreviewedRule = async () => {
    if (!preview) return;
    setPreview((p) => (p ? { ...p, applying: true } : null));
    try {
      const res = await fetchWithTenantHeaders(`/api/bank-rules/${preview.ruleId}/replay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ previewOnly: false }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error || 'Apply failed');
      setNotice(`Applied "${preview.ruleName}" to ${json.data?.matched ?? 0} unreviewed transaction(s). Rows remain unposted until you review and Post to GL.`);
      setPreview(null);
      load();
    } catch (e: any) {
      setError(e?.message || 'Failed to apply rule.');
      setPreview((p) => (p ? { ...p, applying: false } : null));
    }
  };

  const toggleAutoPost = async (rule: BankRule) => {
    setError(null);
    const res = await fetchWithTenantHeaders(`/api/bank-rules/${rule.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoPost: !rule.autoPost }),
    });
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      setError(json?.error || 'Failed to update auto-post setting.');
      return;
    }
    load();
  };

  const updateRuleTaxCode = async (rule: BankRule, taxCode: string) => {
    setUpdatingRuleTaxId(rule.id);
    setError(null);
    try {
      const preset = getBankingTaxPreset(taxCode);
      const res = await fetchWithTenantHeaders(`/api/bank-rules/${rule.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          setTaxCode: taxCode || null,
          setTaxRate: preset && preset.code ? preset.ratePct : null,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error || 'Failed to update rule tax code.');
      setNotice(`Updated tax code on "${rule.name}" to ${preset?.shortLabel || taxCode || 'Unset'}.`);
      load();
    } catch (e: any) {
      setError(e?.message || 'Failed to update rule tax code.');
    } finally {
      setUpdatingRuleTaxId(null);
    }
  };

  const remove = async (id: string) => {
    await fetchWithTenantHeaders(`/api/bank-rules/${id}`, { method: 'DELETE' });
    load();
  };

  const move = async (index: number, dir: -1 | 1) => {
    if (!rules) return;
    const target = index + dir;
    if (target < 0 || target >= rules.length) return;
    const ordered = rules.map((r) => r.id);
    [ordered[index], ordered[target]] = [ordered[target], ordered[index]];
    await fetchWithTenantHeaders(`/api/bank-rules/${rules[index].id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderedIds: ordered }),
    });
    load();
  };

  const describeScope = (scope: BankRule['scope']) => {
    if (!scope || scope.accountIds === 'all') return 'All accounts';
    if (Array.isArray(scope.accountIds) && scope.accountIds.length > 0) {
      return scope.accountIds.map((id) => bankNameById.get(id) ?? 'Account').join(', ');
    }
    return 'Selected accounts';
  };

  const [bulkDisableModal, setBulkDisableModal] = useState<{ open: boolean; busy: boolean }>({ open: false, busy: false });
  const [bulkTaxModal, setBulkTaxModal] = useState<{
    open: boolean;
    busy: boolean;
    taxByRuleId: Record<string, string>;
    confirmedIds: Record<string, boolean>;
  }>({ open: false, busy: false, taxByRuleId: {}, confirmedIds: {} });
  const autoPostRules = useMemo(() => (rules ?? []).filter((r) => r.autoPost), [rules]);

  const blankTaxOperatingRules = useMemo(() => {
    return (rules ?? [])
      .filter((r) => {
        if (!r.setCategoryCode || (r.setTaxCode && r.setTaxCode.trim())) return false;
        const coa = coaByCode.get(r.setCategoryCode);
        const type = String(coa?.type || '').toLowerCase();
        return type === 'income' || type === 'expense';
      })
      .map((rule) => {
        const coa = rule.setCategoryCode ? coaByCode.get(rule.setCategoryCode) : undefined;
        const rulePatternText = [rule.name, rule.value, ...(rule.anyOf ?? [])].filter(Boolean).join(' ');
        const suggested = suggestDefaultTaxCode({
          companyProvince: taxContext.province,
          hasActiveRegistration: taxContext.hasActiveRegistration,
          accountCode: coa?.code ?? rule.setCategoryCode,
          accountName: coa?.name ?? null,
          accountType: coa?.type ?? null,
          detailType: coa?.detailType ?? null,
          description: rulePatternText,
        });
        return { rule, coa, suggested };
      });
  }, [rules, coaByCode, taxContext]);

  const blankTaxAutoPostCount = useMemo(
    () => blankTaxOperatingRules.filter((item) => item.rule.autoPost).length,
    [blankTaxOperatingRules],
  );

  const openBulkTaxModal = () => {
    const taxByRuleId: Record<string, string> = {};
    for (const { rule, suggested } of blankTaxOperatingRules) {
      taxByRuleId[rule.id] = suggested.taxCode;
    }
    // Require explicit reviewer confirmation per rule — never pre-check blindly.
    setBulkTaxModal({ open: true, busy: false, taxByRuleId, confirmedIds: {} });
  };

  const confirmedBulkTaxItems = useMemo(
    () =>
      blankTaxOperatingRules.filter(
        ({ rule }) => Boolean(bulkTaxModal.confirmedIds[rule.id]) && Boolean((bulkTaxModal.taxByRuleId[rule.id] || '').trim()),
      ),
    [blankTaxOperatingRules, bulkTaxModal.confirmedIds, bulkTaxModal.taxByRuleId],
  );

  const confirmDisableAllAutoPost = async () => {
    if (autoPostRules.length === 0) {
      setBulkDisableModal({ open: false, busy: false });
      return;
    }
    setBulkDisableModal({ open: true, busy: true });
    setError(null);
    try {
      await Promise.all(
        autoPostRules.map((r) =>
          fetchWithTenantHeaders(`/api/bank-rules/${r.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ autoPost: false }),
          }),
        ),
      );
      setNotice(`Turned off auto-post on ${autoPostRules.length} rule(s). Future matches will wait in review before posting to GL.`);
      setBulkDisableModal({ open: false, busy: false });
      load();
    } catch (e: any) {
      setError(e?.message || 'Failed to update rules.');
      setBulkDisableModal({ open: true, busy: false });
    }
  };

  const confirmAssignDefaultTaxCodes = async () => {
    if (confirmedBulkTaxItems.length === 0) return;
    setBulkTaxModal((prev) => ({ ...prev, busy: true }));
    setError(null);
    try {
      await Promise.all(
        confirmedBulkTaxItems.map(({ rule }) => {
          const chosenCode = bulkTaxModal.taxByRuleId[rule.id];
          const preset = getBankingTaxPreset(chosenCode);
          return fetchWithTenantHeaders(`/api/bank-rules/${rule.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              setTaxCode: chosenCode,
              setTaxRate: preset && preset.code ? preset.ratePct : null,
            }),
          });
        }),
      );
      setNotice(`Assigned confirmed tax codes to ${confirmedBulkTaxItems.length} rule(s). Historical posted entries are untouched.`);
      setBulkTaxModal({ open: false, busy: false, taxByRuleId: {}, confirmedIds: {} });
      load();
    } catch (e: any) {
      setError(e?.message || 'Failed to assign default tax codes.');
      setBulkTaxModal((prev) => ({ ...prev, busy: false }));
    }
  };

  return (
    <AppShell>
      <div className="flex items-center gap-3 mb-[18px]">
        <button
          onClick={() => router.push('/banking')}
          className="w-[38px] h-[38px] grid place-items-center rounded-md border border-[var(--border)] text-[var(--text-muted)] hover:text-[var(--text-strong)] hover:border-[var(--border-strong)] transition-colors"
          aria-label="Back"
        >
          <ArrowLeft size={18} />
        </button>
        <span className="text-[13px] text-[var(--text-muted)]">
          Banking <span className="text-[var(--text-faint)]">›</span> <strong className="text-[var(--text-strong)] font-semibold">Rules</strong>
        </span>
      </div>

      <div className="flex items-end justify-between gap-4 mb-6">
        <div>
          <h1 className="text-2xl font-bold tracking-[var(--tracking-tighter)] text-[var(--text-strong)]">Rules</h1>
          <p className="text-sm text-[var(--text-muted)] mt-1 max-w-[660px]">
            Rules categorize matching bank transactions (and optionally tag GST/HST for ITC splits) in priority order. Auto-post defaults to off so rows stay in review until approved.
          </p>
        </div>
        <button
          onClick={() => (showForm ? cancelForm() : setShowForm(true))}
          className="flex items-center gap-2 rounded-full bg-[var(--primary)] hover:bg-[var(--primary-hover)] text-white text-[13.5px] font-semibold px-4 py-2 transition-colors"
        >
          <Plus size={15} /> New rule
        </button>
      </div>

      {blankTaxOperatingRules.length > 0 && (
        <div className="mb-4 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 flex flex-wrap items-center justify-between gap-3" role="status">
          <div className="text-[13px] text-[var(--text-strong)]">
            <strong>Missing Tax Code on {blankTaxOperatingRules.length} operating rule{blankTaxOperatingRules.length !== 1 ? 's' : ''}:</strong>{' '}
            {blankTaxAutoPostCount > 0
              ? `${blankTaxAutoPostCount} of them have auto-post ON (blocked from silently auto-posting without a tax code). `
              : ''}
            Assign GST/HST, Exempt, Zero-rated, Out of scope, or No tax so tax splits are never skipped.
          </div>
          <button
            type="button"
            onClick={openBulkTaxModal}
            className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-amber-600/40 bg-[var(--surface)] text-amber-800 dark:text-amber-200 hover:bg-amber-500/15 transition-colors whitespace-nowrap"
          >
            Review &amp; assign default tax ({blankTaxOperatingRules.length})
          </button>
        </div>
      )}

      {bulkTaxModal.open && (
        <div
          className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="assign-tax-modal-title"
          onClick={() => !bulkTaxModal.busy && setBulkTaxModal({ open: false, busy: false, taxByRuleId: {}, confirmedIds: {} })}
        >
          <div
            className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl p-6 max-w-2xl w-full shadow-xl space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 id="assign-tax-modal-title" className="text-base font-semibold text-[var(--text-strong)]">
              Review &amp; confirm tax codes for {blankTaxOperatingRules.length} rule{blankTaxOperatingRules.length !== 1 ? 's' : ''}
            </h3>
            <p className="text-sm text-[var(--text-muted)]">
              Suggested defaults are derived from your company&rsquo;s Tax Setup ({taxContext.province || 'Federal'}), each rule&rsquo;s category, and match text. Review each suggestion, adjust any dropdown as needed, and check each rule you confirm. Historical posted journal entries are untouched.
            </p>
            <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
              <span>
                Confirmed: <strong className="text-[var(--text-strong)]">{confirmedBulkTaxItems.length}</strong> of {blankTaxOperatingRules.length}
              </span>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => {
                    const next: Record<string, boolean> = {};
                    for (const { rule } of blankTaxOperatingRules) next[rule.id] = true;
                    setBulkTaxModal((prev) => ({ ...prev, confirmedIds: next }));
                  }}
                  className="underline hover:text-[var(--text-strong)]"
                >
                  Confirm all
                </button>
                <button
                  type="button"
                  onClick={() => setBulkTaxModal((prev) => ({ ...prev, confirmedIds: {} }))}
                  className="underline hover:text-[var(--text-strong)]"
                >
                  Clear all
                </button>
              </div>
            </div>
            <div className="max-h-72 overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--surface-2)] divide-y divide-[var(--border)] text-xs">
              {blankTaxOperatingRules.map(({ rule, suggested }) => {
                const selectedTax = bulkTaxModal.taxByRuleId[rule.id] ?? suggested.taxCode;
                const isConfirmed = Boolean(bulkTaxModal.confirmedIds[rule.id]);
                const confBadge =
                  suggested.confidence === 'high'
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
                    : suggested.confidence === 'medium'
                      ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30'
                      : 'bg-amber-500/15 text-amber-800 dark:text-amber-200 border-amber-500/30';
                return (
                  <div key={rule.id} className="flex items-start justify-between gap-3 px-3 py-2.5">
                    <label className="flex items-start gap-2.5 min-w-0 cursor-pointer flex-1">
                      <input
                        type="checkbox"
                        checked={isConfirmed}
                        onChange={(e) =>
                          setBulkTaxModal((prev) => ({
                            ...prev,
                            confirmedIds: { ...prev.confirmedIds, [rule.id]: e.target.checked },
                          }))
                        }
                        className="mt-0.5 accent-[var(--primary)] shrink-0"
                        aria-label={`Confirm tax code for rule ${rule.name}`}
                      />
                      <div className="min-w-0">
                        <div className="font-medium text-[var(--text-strong)] truncate">{rule.name}</div>
                        <div className="text-[11px] text-[var(--text-muted)] truncate">
                          {rule.setCategoryCode ? (coaNameByCode.get(rule.setCategoryCode) ?? rule.setCategoryCode) : '—'}
                          {' · '}
                          <span className="font-mono">&ldquo;{rule.value}&rdquo;</span>
                        </div>
                        <div className="flex items-center gap-1.5 mt-1 flex-wrap">
                          <span className={cn('inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-semibold uppercase tracking-wide', confBadge)}>
                            {suggested.confidence === 'high' ? 'High' : suggested.confidence === 'medium' ? 'Medium' : 'Review'}
                          </span>
                          <span className="text-[11px] text-[var(--text-muted)]">{suggested.reason}</span>
                        </div>
                      </div>
                    </label>
                    <select
                      aria-label={`Suggested tax code for ${rule.name}`}
                      value={selectedTax}
                      onChange={(e) =>
                        setBulkTaxModal((prev) => ({
                          ...prev,
                          taxByRuleId: { ...prev.taxByRuleId, [rule.id]: e.target.value },
                        }))
                      }
                      className="h-[30px] px-2 text-[11px] font-mono rounded-md border border-[var(--border)] bg-[var(--surface)] text-[var(--text-strong)] shrink-0"
                    >
                      {BANKING_TAX_PRESETS.filter((p) => p.code).map((p) => (
                        <option key={p.code} value={p.code}>{p.shortLabel}</option>
                      ))}
                    </select>
                  </div>
                );
              })}
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={bulkTaxModal.busy}
                onClick={() => setBulkTaxModal({ open: false, busy: false, taxByRuleId: {}, confirmedIds: {} })}
                className="text-sm px-4 h-[36px] rounded-md border border-[var(--border)] text-[var(--text)] hover:bg-[var(--surface-2)]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={bulkTaxModal.busy || confirmedBulkTaxItems.length === 0}
                onClick={confirmAssignDefaultTaxCodes}
                className="text-sm font-medium px-4 h-[36px] rounded-md bg-[var(--primary)] text-white disabled:opacity-45 disabled:cursor-not-allowed"
              >
                {bulkTaxModal.busy
                  ? 'Assigning…'
                  : confirmedBulkTaxItems.length === 0
                    ? 'Confirm rules to assign'
                    : `Assign confirmed (${confirmedBulkTaxItems.length})`}
              </button>
            </div>
          </div>
        </div>
      )}

      {autoPostRules.length > 0 && (
        <div className="mb-4 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 flex flex-wrap items-center justify-between gap-3" role="status">
          <div className="text-[13px] text-[var(--text-strong)]">
            <strong>Auto-post safety review:</strong> {autoPostRules.length} of {rules?.length ?? 0} existing rule{autoPostRules.length !== 1 ? 's have' : ' has'} <strong>auto-post ON</strong>, which posts matching bank rows directly to the General Ledger without manual review.
          </div>
          <button
            type="button"
            onClick={() => setBulkDisableModal({ open: true, busy: false })}
            className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-amber-600/40 bg-[var(--surface)] text-amber-800 dark:text-amber-200 hover:bg-amber-500/15 transition-colors whitespace-nowrap"
          >
            Review &amp; turn off auto-post ({autoPostRules.length})
          </button>
        </div>
      )}

      {bulkDisableModal.open && (
        <div
          className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="disable-autopost-modal-title"
          onClick={() => !bulkDisableModal.busy && setBulkDisableModal({ open: false, busy: false })}
        >
          <div
            className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl p-6 max-w-lg w-full shadow-xl space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 id="disable-autopost-modal-title" className="text-base font-semibold text-[var(--text-strong)]">
              Turn off auto-post on {autoPostRules.length} rule{autoPostRules.length !== 1 ? 's' : ''}?
            </h3>
            <p className="text-sm text-[var(--text-muted)]">
              These rules will remain enabled and will continue suggesting categories, but matched transactions will stay in <strong>To Review</strong> until you approve and Post to GL. Historical posted journal entries are untouched.
            </p>
            <div className="max-h-44 overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--surface-2)] p-3 space-y-1 text-xs font-mono">
              {autoPostRules.map((r) => (
                <div key={r.id} className="flex items-center justify-between gap-2">
                  <span className="truncate text-[var(--text-strong)]">{r.name}</span>
                  <span className="text-[var(--text-muted)] shrink-0">{r.setCategoryCode || 'Uncategorized'}</span>
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={bulkDisableModal.busy}
                onClick={() => setBulkDisableModal({ open: false, busy: false })}
                className="text-sm px-4 h-[36px] rounded-md border border-[var(--border)] text-[var(--text)] hover:bg-[var(--surface-2)]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={bulkDisableModal.busy}
                onClick={confirmDisableAllAutoPost}
                className="text-sm font-medium px-4 h-[36px] rounded-md bg-[var(--primary)] text-white disabled:opacity-45"
              >
                {bulkDisableModal.busy ? 'Updating…' : `Turn off auto-post (${autoPostRules.length})`}
              </button>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="mb-4 rounded-lg border border-[var(--danger)]/40 bg-[var(--danger)]/10 px-3.5 py-2 text-[13px] text-[var(--danger)]" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div className="mb-4 rounded-lg border border-[var(--success)]/40 bg-[var(--success)]/10 px-3.5 py-2 text-[13px] text-[var(--text-strong)]">
          {notice}
        </div>
      )}

      {showForm && (
        <div className="bg-[var(--surface)] border border-[var(--border)] rounded-[var(--r-xl)] p-5 mb-5 space-y-3 max-w-[700px]">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="field">
              <label>Rule name</label>
              <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Petro-Canada fuel" />
            </div>
            <div className="field">
              <label>Match condition</label>
              <select className="input" value={form.op} onChange={(e) => setForm({ ...form, op: e.target.value })}>
                <option value="contains">Description contains</option>
                <option value="is">Description equals</option>
                <option value="starts_with">Description starts with</option>
              </select>
            </div>
          </div>

          <div className="field">
            <label>Match text ({form.op === 'is' ? 'exact payee/description' : form.op === 'starts_with' ? 'prefix' : 'substring'})</label>
            <input className="input" value={form.value} onChange={(e) => setForm({ ...form, value: e.target.value })} placeholder="PETRO-CANADA" />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="field">
              <label>Category (Chart of Accounts)</label>
              <select className="input" value={form.categoryCode} onChange={(e) => handleCategoryChange(e.target.value)}>
                <option value="">Leave for manual review / matching</option>
                {groupedCategories.expenses.length > 0 && (
                  <optgroup label="Expenses">
                    {groupedCategories.expenses.map((c) => (
                      <option key={c.id} value={c.code}>{c.code} — {c.name}</option>
                    ))}
                  </optgroup>
                )}
                {groupedCategories.income.length > 0 && (
                  <optgroup label="Income">
                    {groupedCategories.income.map((c) => (
                      <option key={c.id} value={c.code}>{c.code} — {c.name}</option>
                    ))}
                  </optgroup>
                )}
                {groupedCategories.other.length > 0 && (
                  <optgroup label="Assets &amp; Liabilities">
                    {groupedCategories.other.map((c) => (
                      <option key={c.id} value={c.code}>{c.code} — {c.name}</option>
                    ))}
                  </optgroup>
                )}
              </select>
            </div>

            <div className="field">
              <label>GST / HST tax code {form.categoryCode ? '(required for operating)' : ''}</label>
              <select
                className="input"
                value={form.taxCode}
                onChange={(e) => {
                  setForm({ ...form, taxCode: e.target.value });
                  setFormTaxHint(null);
                }}
              >
                {BANKING_TAX_PRESETS.map((p) => (
                  <option key={p.code || 'none'} value={p.code}>{p.label}</option>
                ))}
              </select>
              {formTaxHint && (
                <p className="text-[11px] text-[var(--text-muted)] mt-1">{formTaxHint}</p>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="field">
              <label>Account scope</label>
              <select className="input" value={form.accountScope} onChange={(e) => setForm({ ...form, accountScope: e.target.value })}>
                <option value="all">All bank &amp; card accounts</option>
                {bankAccounts.map((a) => (
                  <option key={a.id} value={a.id}>{a.name}{a.mask ? ` (··${a.mask})` : ''}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>Direction</label>
              <select className="input" value={form.direction} onChange={(e) => setForm({ ...form, direction: e.target.value })}>
                <option value="both">Both (money in &amp; out)</option>
                <option value="in">Money in (deposits)</option>
                <option value="out">Money out (withdrawals / charges)</option>
              </select>
            </div>
          </div>

          <label className="flex items-start gap-2 text-[13px] text-[var(--text)] pt-1">
            <input type="checkbox" checked={form.autoPost} onChange={(e) => setForm({ ...form, autoPost: e.target.checked })} className="accent-[var(--primary)] mt-0.5" />
            <span>
              Auto-post rows this rule categorizes (off by default — leave unchecked to review before posting to GL)
            </span>
          </label>

          <div className="flex items-center gap-2 pt-2">
            <button onClick={save} disabled={saving} className="rounded-full bg-[var(--primary)] hover:bg-[var(--primary-hover)] disabled:bg-[var(--text-faint)] text-white text-[13px] font-semibold px-4 py-2 transition-colors">
              {saving ? 'Saving…' : 'Save rule'}
            </button>
            <button type="button" onClick={cancelForm} disabled={saving} className="rounded-full border border-[var(--border)] px-4 py-2 text-[13px] font-medium text-[var(--text)] hover:bg-[var(--surface-2)]">
              Cancel
            </button>
          </div>
        </div>
      )}

      {!rules ? (
        <div className="flex items-center justify-center py-16"><Loader2 size={22} className="animate-spin text-[var(--text-muted)]" /></div>
      ) : rules.length === 0 ? (
        <div className="py-16 text-center text-sm text-[var(--text-muted)]">
          No rules yet. Create one and it will apply to the next import — and you can preview &amp; apply it to existing To Review rows.
        </div>
      ) : (
        <div className="bg-[var(--surface)] border border-[var(--border)] rounded-[var(--r-xl)] overflow-x-auto max-w-[1080px]">
          <div className="min-w-[860px]">
            <div className="grid grid-cols-[36px_36px_1fr_200px_130px_64px_76px_104px_36px] px-4 py-2 bg-[var(--surface-2)] border-b border-[var(--border)] font-mono text-[10px] uppercase tracking-[0.08em] text-[var(--text-faint)]">
              <div>#</div><div /><div>Rule &amp; Scope</div><div>Category</div><div>Tax</div><div className="text-right">Applied</div><div className="text-right">Auto-post</div><div className="text-right">Existing</div><div />
            </div>
            {rules.map((rule, i) => {
              const catLabel = rule.setCategoryCode
                ? (coaNameByCode.get(rule.setCategoryCode) ?? rule.setCategoryCode)
                : 'Leave for matching';
              const coa = rule.setCategoryCode ? coaByCode.get(rule.setCategoryCode) : undefined;
              const isOperating = Boolean(coa && (coa.type === 'income' || coa.type === 'expense'));
              const missingTax = isOperating && !(rule.setTaxCode && rule.setTaxCode.trim());
              return (
                <div key={rule.id} className="grid grid-cols-[36px_36px_1fr_200px_130px_64px_76px_104px_36px] px-4 py-2.5 border-b border-[var(--surface-3)] last:border-b-0 items-center text-[13px] gap-1">
                  <div className="font-mono text-[var(--text-faint)]">{i + 1}</div>
                  <div className="flex flex-col">
                    <button onClick={() => move(i, -1)} className="text-[var(--text-faint)] hover:text-[var(--text-strong)] transition-colors" aria-label="Move up"><ChevronUp size={13} /></button>
                    <button onClick={() => move(i, 1)} className="text-[var(--text-faint)] hover:text-[var(--text-strong)] transition-colors" aria-label="Move down"><ChevronDown size={13} /></button>
                  </div>
                  <div className="min-w-0 pr-2">
                    <div className="text-[var(--text-strong)] font-medium truncate">{rule.name}</div>
                    <div className="text-xs text-[var(--text-muted)] truncate">
                      {rule.op} &ldquo;{rule.value}&rdquo;{rule.anyOf.length ? ` or ${rule.anyOf.join(' or ')}` : ''}
                    </div>
                    <div className="font-mono text-[10px] text-[var(--text-faint)] truncate">
                      {describeScope(rule.scope)} · money {rule.scope.direction}
                    </div>
                  </div>
                  <div className="text-[12px] text-[var(--text)] truncate" title={catLabel}>{catLabel}</div>
                  <div>
                    <select
                      aria-label={`Tax code for rule ${rule.name}`}
                      disabled={updatingRuleTaxId === rule.id}
                      value={rule.setTaxCode ?? ''}
                      onChange={(e) => updateRuleTaxCode(rule, e.target.value)}
                      className={cn(
                        'w-full h-[28px] px-1.5 text-[11px] rounded-md border bg-[var(--surface)] text-[var(--text-strong)]',
                        missingTax ? 'border-amber-500/80 text-amber-800 dark:text-amber-200' : 'border-[var(--border)]',
                      )}
                    >
                      <option value="">{missingTax ? 'Missing tax!' : 'No tax / Unset'}</option>
                      {BANKING_TAX_PRESETS.filter((p) => p.code).map((p) => (
                        <option key={p.code} value={p.code}>{p.shortLabel}</option>
                      ))}
                    </select>
                  </div>
                  <div className="font-mono text-right tabular-nums text-[var(--text-muted)]">{rule.appliedCount}</div>
                  <div className="text-right">
                    <button
                      role="switch"
                      aria-checked={rule.autoPost}
                      onClick={() => toggleAutoPost(rule)}
                      className={cn('inline-block w-[34px] h-[20px] rounded-full relative transition-colors', rule.autoPost ? 'bg-[var(--primary)]' : 'bg-[var(--border-strong)]')}
                      title={
                        missingTax && rule.autoPost
                          ? 'Auto-post blocked on operating rule until Tax Code is assigned'
                          : rule.autoPost
                            ? 'Auto-post enabled'
                            : 'Auto-post disabled (safer)'
                      }
                    >
                      <span className={cn('block w-[16px] h-[16px] rounded-full bg-white absolute top-[2px] transition-all', rule.autoPost ? 'left-[16px]' : 'left-[2px]')} />
                    </button>
                  </div>
                  <div className="text-right">
                    <button
                      type="button"
                      disabled={previewLoadingId === rule.id}
                      onClick={() => previewRule(rule)}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] px-2 py-1 text-[11px] font-medium text-[var(--text)] hover:bg-[var(--surface-2)]"
                      title="Preview matching unreviewed rows before applying"
                    >
                      {previewLoadingId === rule.id ? <Loader2 size={11} className="animate-spin" /> : <Play size={11} />}
                      Preview
                    </button>
                  </div>
                  <button onClick={() => remove(rule.id)} className="text-[var(--text-faint)] hover:text-[var(--danger)] transition-colors justify-self-end" aria-label="Delete rule"><Trash2 size={14} /></button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {preview && (
        <div
          className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="rule-replay-preview-title"
          onClick={() => !preview.applying && setPreview(null)}
        >
          <div className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl p-6 max-w-lg w-full shadow-xl space-y-4" onClick={(e) => e.stopPropagation()}>
            <h3 id="rule-replay-preview-title" className="text-base font-semibold text-[var(--text-strong)]">
              Preview rule: {preview.ruleName}
            </h3>
            <p className="text-sm text-[var(--text-muted)]">
              Matches <strong>{preview.matched}</strong> of <strong>{preview.total}</strong> unreviewed transaction(s). Applying will categorize them (and stamp tax if configured) without posting to GL.
            </p>
            {preview.samples.length > 0 && (
              <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-2)] divide-y divide-[var(--border)] text-xs">
                {preview.samples.map((s) => (
                  <div key={s.id} className="flex items-center justify-between gap-2 px-3 py-2">
                    <span className="truncate">{s.description}</span>
                    <span className="font-mono shrink-0">{String(s.date).slice(0, 10)} · {s.amount.toFixed(2)}</span>
                  </div>
                ))}
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" disabled={preview.applying} onClick={() => setPreview(null)} className="text-sm px-4 h-[36px] rounded-md border border-[var(--border)] text-[var(--text)] hover:bg-[var(--surface-2)]">
                Cancel
              </button>
              <button
                type="button"
                disabled={preview.applying || preview.matched === 0}
                onClick={applyPreviewedRule}
                className="text-sm font-medium px-4 h-[36px] rounded-md bg-[var(--primary)] text-white disabled:opacity-45"
              >
                {preview.applying ? 'Applying…' : `Apply to ${preview.matched} row${preview.matched === 1 ? '' : 's'}`}
              </button>
            </div>
          </div>
        </div>
      )}
    </AppShell>
  );
}
