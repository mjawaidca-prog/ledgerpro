'use client';

import { useState, useEffect, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { AppShell } from '@/components/shell/AppShell';
import { Button } from '@/components/ui/Button';
import { Card, CardBody } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { cn } from '@/lib/cn';
import { money } from '@/lib/money';
import { Plus, FileText, ChevronRight, Loader2, Search, Download, RotateCcw } from 'lucide-react';

interface JournalLine {
  glAccountCode: string;
  description: string | null;
  debit: number;
  credit: number;
}

interface JournalEntry {
  id: string;
  entryDate: string;
  description: string;
  sourceType: string;
  sourceId: string | null;
  voidedAt?: string | null;
  reversalOfId?: string | null;
  lines: JournalLine[];
  createdAt: string;
}

function formatUtcDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
  return d.toLocaleDateString('en-CA', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
}

function escapeCsvCell(val: string | number): string {
  const s = String(val ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export default function JournalListPage() {
  const router = useRouter();
  const [entries, setEntries] = useState<JournalEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [totalCount, setTotalCount] = useState(0);

  // Filters
  const [search, setSearch] = useState('');
  const [sourceType, setSourceType] = useState('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  // In-app Void modal (replaces misleading Delete icon / browser confirm)
  const [voidTarget, setVoidTarget] = useState<JournalEntry | null>(null);
  const [voiding, setVoiding] = useState(false);
  const [voidError, setVoidError] = useState<string | null>(null);

  const loadEntries = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(page), limit: '25' });
      if (search.trim()) params.set('search', search.trim());
      if (sourceType && sourceType !== 'all') params.set('sourceType', sourceType);
      if (fromDate) params.set('from', fromDate);
      if (toDate) params.set('to', toDate);
      const res = await fetch(`/api/journal?${params.toString()}`);
      const json = await res.json();
      setEntries(Array.isArray(json.data) ? json.data : []);
      setTotalPages(Math.max(1, json.pagination?.totalPages || 1));
      setTotalCount(Number(json.pagination?.total) || 0);
    } catch {
      setEntries([]);
    } finally {
      setLoading(false);
    }
  }, [page, search, sourceType, fromDate, toDate]);

  useEffect(() => {
    loadEntries();
  }, [loadEntries]);

  useEffect(() => {
    setPage(1);
  }, [search, sourceType, fromDate, toDate]);

  const sourceLabels: Record<string, string> = {
    invoice: 'Invoice',
    bill: 'Bill',
    payment: 'Payment',
    transfer: 'Transfer',
    manual: 'Manual',
    payroll: 'Payroll — Nexvar Pay',
    loan: 'Loan',
    revaluation: 'FX Revaluation',
    fixed_asset: 'Fixed Asset',
    cca_writeback: 'CCA Writeback',
  };

  async function confirmVoidEntry() {
    if (!voidTarget) return;
    setVoiding(true);
    setVoidError(null);
    try {
      const res = await fetch(`/api/journal/${voidTarget.id}`, { method: 'DELETE' });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'Failed to void entry');
      setVoidTarget(null);
      loadEntries();
    } catch (e) {
      setVoidError(e instanceof Error ? e.message : 'Void failed');
    } finally {
      setVoiding(false);
    }
  }

  function exportCsv() {
    const header = ['Entry Date', 'Source', 'Status', 'Description', 'GL Account', 'Line Memo', 'Debit', 'Credit'];
    const rows: string[] = [header.join(',')];
    for (const entry of entries) {
      const dateStr = String(entry.entryDate).slice(0, 10);
      const status = entry.voidedAt ? 'Voided' : entry.reversalOfId ? 'Reversal' : 'Posted';
      for (const line of entry.lines) {
        rows.push([
          escapeCsvCell(dateStr),
          escapeCsvCell(sourceLabels[entry.sourceType] || entry.sourceType),
          escapeCsvCell(status),
          escapeCsvCell(entry.description),
          escapeCsvCell(line.glAccountCode),
          escapeCsvCell(line.description || ''),
          escapeCsvCell(Number(line.debit || 0).toFixed(2)),
          escapeCsvCell(Number(line.credit || 0).toFixed(2)),
        ].join(','));
      }
    }
    const blob = new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `journal-entries-page-${page}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const [deleteAllModalOpen, setDeleteAllModalOpen] = useState(false);
  const [deleteAllConfirmText, setDeleteAllConfirmText] = useState('');
  const [deletingAll, setDeletingAll] = useState(false);
  const [deleteAllError, setDeleteAllError] = useState<string | null>(null);

  function openDeleteAllModal() {
    setDeleteAllConfirmText('');
    setDeleteAllError(null);
    setDeleteAllModalOpen(true);
  }

  async function confirmDeleteAllEntries() {
    if (deleteAllConfirmText !== 'DELETE ALL') return;
    setDeletingAll(true);
    setDeleteAllError(null);
    try {
      const res = await fetch('/api/journal?all=true', { method: 'DELETE' });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'Failed to delete journal entries');
      setEntries([]);
      setDeleteAllModalOpen(false);
      setDeleteAllConfirmText('');
    } catch (e) {
      setDeleteAllError(e instanceof Error ? e.message : 'Delete failed');
    } finally {
      setDeletingAll(false);
    }
  }

  const journalDates = entries.map((e) => String(e.entryDate).slice(0, 10)).sort();
  const journalDateRange = journalDates.length > 1 && journalDates[0] !== journalDates[journalDates.length - 1]
    ? `${journalDates[0]} to ${journalDates[journalDates.length - 1]}`
    : journalDates[0] || 'n/a';
  const journalTotalDebits = entries.reduce(
    (sum, e) => sum + e.lines.reduce((s, l) => s + Number(l.debit || 0), 0),
    0,
  );

  let runningDebits = 0;

  return (
    <AppShell>
      <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
        <div>
          <h1 className="text-2xl font-bold tracking-[-0.02em] text-[var(--text-strong)]">Journal Entries</h1>
          <p className="text-sm text-[var(--text-muted)] mt-0.5">
            Complete audit trail of all financial activity{totalCount > 0 ? ` · ${totalCount} entries` : ''}.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            onClick={exportCsv}
            disabled={entries.length === 0}
            title={entries.length === 0 ? 'No matching journal entries to export for the current filter' : 'Export matching journal entries to CSV'}
          >
            <Download size={15} /> Export CSV
          </Button>
          {entries.length > 0 && (
            <Button variant="ghost" onClick={openDeleteAllModal} className="text-[var(--danger)]" title="Owner/admin only. Prefer voiding entries — voiding keeps the audit trail; bulk delete does not.">
              Delete All (Admin)
            </Button>
          )}
          <Button onClick={() => router.push('/journal/new')}>
            <Plus size={16} /> New Entry
          </Button>
        </div>
      </div>

      {/* Filter bar (search, source, transaction date range) */}
      <div className="flex flex-wrap items-center gap-2.5 mb-4">
        <div className="relative flex-1 min-w-[200px] max-w-[320px]">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-faint)]" />
          <input
            type="text"
            aria-label="Search journal entries"
            placeholder="Search description or GL code…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full h-[36px] pl-9 pr-3 rounded-md border border-[var(--border-strong)] bg-[var(--surface)] text-sm text-[var(--text-strong)]"
          />
        </div>
        <select
          aria-label="Filter by source"
          value={sourceType}
          onChange={(e) => setSourceType(e.target.value)}
          className="h-[36px] px-2.5 rounded-md border border-[var(--border-strong)] bg-[var(--surface)] text-sm text-[var(--text-strong)]"
        >
          <option value="all">All sources</option>
          {Object.entries(sourceLabels).map(([k, label]) => (
            <option key={k} value={k}>{label}</option>
          ))}
        </select>
        <label className="flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
          <span>From</span>
          <input
            type="date"
            aria-label="From date"
            value={fromDate}
            onChange={(e) => setFromDate(e.target.value)}
            className="h-[36px] px-2.5 rounded-md border border-[var(--border-strong)] bg-[var(--surface)] text-sm text-[var(--text-strong)] font-mono"
          />
        </label>
        <label className="flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
          <span>To</span>
          <input
            type="date"
            aria-label="To date"
            value={toDate}
            onChange={(e) => setToDate(e.target.value)}
            className="h-[36px] px-2.5 rounded-md border border-[var(--border-strong)] bg-[var(--surface)] text-sm text-[var(--text-strong)] font-mono"
          />
        </label>
        {(search || sourceType !== 'all' || fromDate || toDate) && (
          <Button variant="ghost" onClick={() => { setSearch(''); setSourceType('all'); setFromDate(''); setToDate(''); }}>
            Clear
          </Button>
        )}
      </div>

      {loading ? (
        <div className="flex items-center justify-center h-48"><Loader2 className="animate-spin text-[var(--text-muted)]" size={24} /></div>
      ) : (
        <Card>
          <CardBody className="p-0 overflow-x-auto">
            {entries.length === 0 ? (
              <div className="text-center py-12 text-[var(--text-muted)]">
                <FileText size={40} className="mx-auto mb-3 opacity-30" />
                <p>No journal entries match your filters.</p>
                <Button variant="ghost" onClick={() => router.push('/journal/new')} className="mt-2">
                  <Plus size={14} /> Create your first entry
                </Button>
              </div>
            ) : (
              <div className="min-w-[640px]">
                {entries.map((entry) => {
                  const totalDebit = entry.lines.reduce((s, l) => s + Number(l.debit), 0);
                  runningDebits += totalDebit;
                  const glCodes = Array.from(new Set(entry.lines.map((l) => l.glAccountCode))).slice(0, 4).join(', ');
                  return (
                    <div
                      key={entry.id}
                      onClick={() => router.push(`/journal/${entry.id}`)}
                      className={cn(
                        'flex flex-wrap sm:flex-nowrap items-center justify-between gap-3 px-4 py-3 border-b border-[var(--border)] last:border-0 hover:bg-[var(--surface-3)] transition-colors cursor-pointer group',
                        entry.voidedAt && 'opacity-60',
                      )}
                    >
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <div className={cn(
                          'w-9 h-9 rounded-lg grid place-items-center flex-none',
                          entry.sourceType === 'manual' ? 'bg-[var(--warning-soft)] text-[var(--warning)]' :
                          entry.sourceType === 'invoice' ? 'bg-[var(--primary-soft)] text-[var(--accent)]' :
                          entry.sourceType === 'payroll' ? 'bg-[var(--success-soft)] text-[var(--success)]' :
                          'bg-[var(--neutral-soft)] text-[var(--text-muted)]'
                        )}>
                          <FileText size={16} />
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className={cn('text-sm font-medium text-[var(--text-strong)] truncate group-hover:text-[var(--primary)] transition-colors', entry.voidedAt && 'line-through')}>
                              {entry.description}
                            </span>
                            {entry.voidedAt && <Badge variant="draft">Voided</Badge>}
                            {entry.reversalOfId && <Badge variant="pending">Reversal</Badge>}
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[var(--text-muted)] mt-0.5">
                            <span className="font-mono" title="Transaction date (UTC)">{formatUtcDate(entry.entryDate)}</span>
                            <span>·</span>
                            <Badge variant="neutral">{sourceLabels[entry.sourceType] || entry.sourceType}</Badge>
                            <span>·</span>
                            <span>{entry.lines.length} line{entry.lines.length !== 1 ? 's' : ''}</span>
                            {glCodes && (
                              <>
                                <span>·</span>
                                <span className="font-mono text-[11px]">GL {glCodes}</span>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-3 shrink-0 ml-auto">
                        <div className="text-right">
                          <div className="font-mono tabular-nums text-sm font-medium text-[var(--text-strong)]">{money(totalDebit)}</div>
                          <div className="font-mono tabular-nums text-[10px] text-[var(--text-faint)]" title="Cumulative page debits">
                            Run {money(runningDebits)}
                          </div>
                        </div>
                        {!entry.voidedAt && !entry.reversalOfId && (
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); setVoidError(null); setVoidTarget(entry); }}
                            className="inline-flex items-center gap-1 px-2 h-[28px] rounded-md border border-[var(--border)] text-xs text-[var(--text-muted)] hover:text-[var(--danger)] hover:border-[var(--danger)] transition-colors"
                            title="Void & post reversing entry (preserves audit trail)"
                          >
                            <RotateCcw size={12} /> Void
                          </button>
                        )}
                        <ChevronRight size={16} className="text-[var(--text-faint)] group-hover:text-[var(--text)] transition-colors" />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardBody>
        </Card>
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-center gap-2 mt-4">
          <Button variant="ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button>
          <span className="text-sm text-[var(--text-muted)] font-mono">Page {page} of {totalPages}</span>
          <Button variant="ghost" disabled={page >= totalPages} onClick={() => setPage(page + 1)}>Next</Button>
        </div>
      )}

      {voidTarget && (
        <div
          className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="journal-void-modal-title"
          onClick={() => !voiding && setVoidTarget(null)}
        >
          <div className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl p-6 max-w-md w-full shadow-xl space-y-4" onClick={(e) => e.stopPropagation()}>
            <h3 id="journal-void-modal-title" className="text-base font-semibold text-[var(--text-strong)]">
              Void &amp; reverse journal entry?
            </h3>
            <p className="text-sm text-[var(--text-muted)]">
              Voiding posts a linked reversing journal entry to preserve the audit trail — nothing is permanently erased.
            </p>
            <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-2)] p-3 text-xs font-mono space-y-1">
              <div>Date: <strong>{formatUtcDate(voidTarget.entryDate)}</strong></div>
              <div>Description: <strong>{voidTarget.description}</strong></div>
              <div>Amount: <strong>{money(voidTarget.lines.reduce((s, l) => s + Number(l.debit || 0), 0))}</strong></div>
            </div>
            {voidError && (
              <div className="rounded-lg border border-[var(--danger)]/40 bg-[var(--danger)]/10 px-3 py-2 text-xs text-[var(--danger)]" role="alert">
                {voidError}
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" disabled={voiding} onClick={() => setVoidTarget(null)}>Cancel</Button>
              <button
                type="button"
                disabled={voiding}
                onClick={confirmVoidEntry}
                className="text-sm font-medium px-4 h-[36px] rounded-md bg-[var(--danger)] text-white disabled:opacity-45"
              >
                {voiding ? 'Voiding…' : 'Void & reverse'}
              </button>
            </div>
          </div>
        </div>
      )}

      {deleteAllModalOpen && (
        <div
          className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="journal-delete-all-title"
          onClick={() => !deletingAll && setDeleteAllModalOpen(false)}
        >
          <div
            className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl p-6 max-w-lg w-full shadow-xl space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 id="journal-delete-all-title" className="text-base font-semibold text-[var(--danger)]">
              Permanently delete ALL journal entries? (Admin only)
            </h3>
            <p className="text-sm text-[var(--text-muted)]">
              LedgerPro&apos;s normal correction path is to <strong>VOID</strong> an entry, which preserves a full audit trail. Bulk delete removes the trail permanently and reverses ALL account balances.
            </p>
            <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-2)] p-3 text-xs font-mono space-y-1">
              <div>Visible entries (current page): <strong>{entries.length}</strong>{totalPages > 1 ? ` (across ${totalPages} pages — deletes ALL company journal entries)` : ''}</div>
              <div>Date range (visible): <strong>{journalDateRange}</strong></div>
              <div>Total debits (visible): <strong>{money(journalTotalDebits)}</strong></div>
            </div>
            {deleteAllError && (
              <div className="rounded-lg border border-[var(--danger)]/40 bg-[var(--danger)]/10 px-3 py-2 text-xs text-[var(--danger)]" role="alert">
                {deleteAllError}
              </div>
            )}
            <div className="field">
              <label htmlFor="journal-delete-all-input" className="text-xs font-medium text-[var(--text-strong)]">
                Type <span className="font-mono font-bold">DELETE ALL</span> to confirm
              </label>
              <input
                id="journal-delete-all-input"
                type="text"
                className="input mt-1 font-mono"
                value={deleteAllConfirmText}
                onChange={(e) => setDeleteAllConfirmText(e.target.value)}
                placeholder="DELETE ALL"
                autoComplete="off"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" disabled={deletingAll} onClick={() => setDeleteAllModalOpen(false)}>
                Cancel
              </Button>
              <button
                type="button"
                disabled={deletingAll || deleteAllConfirmText !== 'DELETE ALL'}
                onClick={confirmDeleteAllEntries}
                className="text-sm font-medium px-4 h-[36px] rounded-md bg-[var(--danger)] text-white disabled:opacity-45 disabled:cursor-not-allowed"
              >
                {deletingAll ? 'Deleting…' : 'Delete all journal entries'}
              </button>
            </div>
          </div>
        </div>
      )}
    </AppShell>
  );
}
