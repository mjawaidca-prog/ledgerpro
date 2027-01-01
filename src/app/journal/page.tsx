'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { AppShell } from '@/components/shell/AppShell';
import { Button } from '@/components/ui/Button';
import { Card, CardHeader, CardBody } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { cn } from '@/lib/cn';
import { money } from '@/lib/money';
import { format } from 'date-fns';
import { Plus, FileText, ChevronRight, Loader2 } from 'lucide-react';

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
  lines: JournalLine[];
  createdAt: string;
}

export default function JournalListPage() {
  const router = useRouter();
  const [entries, setEntries] = useState<JournalEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);

  useEffect(() => {
    async function load() {
      setLoading(true);
      try {
        const res = await fetch(`/api/journal?page=${page}&limit=25`);
        const json = await res.json();
        setEntries(Array.isArray(json.data) ? json.data : []);
        setTotalPages(json.pagination?.totalPages || 1);
      } catch { setEntries([]); } finally { setLoading(false); }
    }
    load();
  }, [page]);

  const sourceLabels: Record<string, string> = {
    invoice: 'Invoice', bill: 'Bill', payment: 'Payment',
    transfer: 'Transfer', manual: 'Manual', payroll: 'Payroll \u2014 Nexvar Pay',
  };

  async function deleteEntry(id: string) {
    if (!window.confirm('Delete this journal entry? Balances will be reversed. This cannot be undone.')) return;
    try {
      const res = await fetch(`/api/journal/${id}`, { method: 'DELETE' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed');
      setEntries(prev => prev.filter(e => e.id !== id));
    } catch (e) {
      alert(e instanceof Error ? e.message : 'Delete failed');
    }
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

  return (
    <AppShell>
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-2xl font-bold tracking-[-0.02em] text-[var(--text-strong)]">Journal Entries</h1>
          <p className="text-sm text-[var(--text-muted)] mt-0.5">
            Complete audit trail of all financial activity.
          </p>
        </div>
        <div className="flex items-center gap-2">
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

      {loading ? (
        <div className="flex items-center justify-center h-48"><Loader2 className="animate-spin text-[var(--text-muted)]" size={24} /></div>
      ) : (
        <Card>
          <CardBody className="p-0">
            {entries.length === 0 ? (
              <div className="text-center py-12 text-[var(--text-muted)]">
                <FileText size={40} className="mx-auto mb-3 opacity-30" />
                <p>No journal entries yet.</p>
                <Button variant="ghost" onClick={() => router.push('/journal/new')} className="mt-2">
                  <Plus size={14} /> Create your first entry
                </Button>
              </div>
            ) : (
              <div>
                {entries.map((entry) => {
                  const totalDebit = entry.lines.reduce((s, l) => s + Number(l.debit), 0);
                  return (
                    <div key={entry.id} onClick={() => router.push(`/journal/${entry.id}`)} className="flex items-center justify-between px-4 py-3 border-b border-[var(--border)] last:border-0 hover:bg-[var(--surface-3)] transition-colors cursor-pointer group">
                      <div className="flex items-center gap-4 min-w-0">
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
                          <div className="text-sm font-medium text-[var(--text-strong)] truncate group-hover:text-[var(--primary)] transition-colors">
                            {entry.description}
                          </div>
                          <div className="flex items-center gap-2 text-xs text-[var(--text-muted)] mt-0.5">
                            <span>{format(new Date(entry.entryDate), 'MMM d, yyyy h:mm a')}</span>
                            <span>·</span>
                            <Badge variant="neutral">{sourceLabels[entry.sourceType] || entry.sourceType}</Badge>
                            <span>·</span>
                            <span>{entry.lines.length} line{entry.lines.length !== 1 ? 's' : ''}</span>
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="font-mono text-sm font-medium text-[var(--text)]">{money(totalDebit)}</span>
                        <button
                          onClick={(e) => { e.stopPropagation(); deleteEntry(entry.id); }}
                          className="w-[28px] h-[28px] grid place-items-center rounded-md border border-[var(--border)] text-[var(--text-faint)] hover:text-[var(--danger)] hover:border-[var(--danger)] transition-colors"
                          title="Delete"
                        >
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
                        </button>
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
          <span className="text-sm text-[var(--text-muted)]">Page {page} of {totalPages}</span>
          <Button variant="ghost" disabled={page >= totalPages} onClick={() => setPage(page + 1)}>Next</Button>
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
