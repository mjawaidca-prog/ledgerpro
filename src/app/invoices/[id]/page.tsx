'use client';

import { useState, useEffect, useCallback } from 'react';
import { useRouter, useParams } from 'next/navigation';
import { AppShell } from '@/components/shell/AppShell';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Alert } from '@/components/ui/Alert';
import { cn } from '@/lib/cn';
import { money } from '@/lib/money';
import { format } from 'date-fns';
import {
  ArrowLeft, Plus, Trash2, Save, Send, Search, X, Loader2, MoreHorizontal, Printer, Mail, Download,
} from 'lucide-react';

interface CustomerOption {
  id: string; name: string; companyName: string | null; email: string | null;
}

interface CategoryOption {
  id: string; code: string; name: string;
}

interface LineItem {
  key: string; id?: string; description: string; quantity: number; unitPrice: number; amount: number; categoryId: string | null;
  taxSnapshot?: { netAmount: number; taxAmount: number; grossAmount: number; taxCodeVersion: { taxCode: { code: string; name: string } }; components: Array<{ type: string; rate: number; taxAmount: number }> } | null;
}

let lineKey = 0;
function newLine(): LineItem {
  return { key: `line-${lineKey++}`, description: '', quantity: 1, unitPrice: 0, amount: 0, categoryId: null };
}

export default function EditInvoicePage() {
  const router = useRouter();
  const params = useParams();
  const id = params.id as string;

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'danger' } | null>(null);

  const [selectedCustomer, setSelectedCustomer] = useState<CustomerOption | null>(null);
  const [issueDate, setIssueDate] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [terms, setTerms] = useState('Net 30');
  const [notes, setNotes] = useState('');
  const [status, setStatus] = useState<string>('draft');
  const [lines, setLines] = useState<LineItem[]>([]);
  const [documentCurrency, setDocumentCurrency] = useState('CAD');
  const [taxRate, setTaxRate] = useState(8.5);
  const [savedTotals, setSavedTotals] = useState<{ subtotal: number; tax: number; total: number } | null>(null);
  const [paidAmount, setPaidAmount] = useState(0);
  const [paidAt, setPaidAt] = useState<string | null>(null);
  const [categories, setCategories] = useState<CategoryOption[]>([]);

  // Fetch categories. Existing documents retain their saved historical rate.
  useEffect(() => {
    fetch('/api/coa?type=income')
      .then((r) => r.json())
      .then((json) => setCategories(Array.isArray(json.data) ? json.data : []))
      .catch(() => {});
  }, []);

  // Fetch invoice
  useEffect(() => {
    async function load() {
      try {
        const res = await fetch(`/api/invoices/${id}`);
        if (!res.ok) throw new Error('Invoice not found');
        const json = await res.json();
        const inv = json.data;

        setSelectedCustomer(inv.customer);
        setIssueDate(format(new Date(inv.issueDate), 'yyyy-MM-dd'));
        setDueDate(format(new Date(inv.dueDate), 'yyyy-MM-dd'));
        setTerms(inv.terms ?? 'Net 30');
        setNotes(inv.notes ?? '');
        setStatus(inv.status);
        setDocumentCurrency(inv.currency ?? 'CAD');
        setTaxRate(Number(inv.taxRate ?? 0));
        setSavedTotals({ subtotal: Number(inv.subtotal), tax: Number(inv.taxAmount), total: Number(inv.total) });
        setPaidAmount(Number(inv.paidAmount ?? 0));
        setPaidAt(inv.paidAt ? String(inv.paidAt) : null);
        setLines(
          inv.lineItems.map((li: any) => ({
            key: `line-${lineKey++}`,
            id: li.id,
            description: li.description,
            quantity: Number(li.quantity),
            unitPrice: Number(li.unitPrice),
            amount: Number(li.amount),
            categoryId: li.categoryId,
            taxSnapshot: li.taxSnapshot,
          }))
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load invoice');
      } finally {
        setLoading(false);
      }
    }
    load();
  }, [id]);

  const hasReviewedTax = lines.some(line => Boolean(line.taxSnapshot));
  const subtotal = hasReviewedTax && savedTotals ? savedTotals.subtotal : lines.reduce((sum, l) => sum + l.amount, 0);
  const taxAmount = hasReviewedTax && savedTotals ? savedTotals.tax : subtotal * (taxRate / 100);
  const total = hasReviewedTax && savedTotals ? savedTotals.total : subtotal + taxAmount;
  const isLocked = status === 'paid' || status === 'void' || hasReviewedTax;

  function updateLine(key: string, field: keyof LineItem, value: any) {
    setLines((prev) => prev.map((l) => {
      if (l.key !== key) return l;
      const updated = { ...l, [field]: value };
      if (field === 'quantity' || field === 'unitPrice') {
        updated.amount = updated.quantity * updated.unitPrice;
      }
      return updated;
    }));
  }

  function removeLine(key: string) {
    setLines((prev) => (prev.length === 1 ? prev : prev.filter((l) => l.key !== key)));
  }

  function addLine() {
    setLines((prev) => [...prev, newLine()]);
  }

  async function handleSave(newStatus: string) {
    if (!selectedCustomer) { setError('Please select a customer.'); return; }
    if (lines.some((l) => !l.description.trim())) { setError('All line items need a description.'); return; }
    if (newStatus === 'sent' && lines.some((l) => !l.categoryId)) {
      setError('All line items need a revenue category selected before sending.');
      return;
    }

    setSaving(true);
    setError(null);

    const payload = {
      customerId: selectedCustomer.id,
      issueDate, dueDate, terms, subtotal, taxRate, taxAmount, total,
      status: newStatus,
      notes: notes.trim() || null,
      lineItems: lines.map((l, i) => ({
        description: l.description.trim(),
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        amount: l.amount,
        categoryId: l.categoryId,
        sortOrder: i,
      })),
    };

    try {
      const res = await fetch(`/api/invoices/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error('Save failed');
      setToast({ message: 'Invoice saved.', type: 'success' });
      if (newStatus === 'sent') setStatus('sent');
    } catch (err) {
      setToast({ message: 'Save failed.', type: 'danger' });
    } finally {
      setSaving(false);
    }
  }

  async function handleVoid() {
    if (!confirm('Void this invoice? This cannot be undone.')) return;
    setSaving(true);
    try {
      await fetch(`/api/invoices/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'void' }),
      });
      setToast({ message: 'Invoice voided.', type: 'success' });
      setStatus('void');
    } catch {
      setToast({ message: 'Failed to void invoice.', type: 'danger' });
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <AppShell>
        <div className="flex items-center justify-center h-64 text-[var(--text-muted)]">
          <Loader2 size={24} className="animate-spin" />
        </div>
      </AppShell>
    );
  }

  if (error && !selectedCustomer) {
    return (
      <AppShell>
        <Alert variant="danger">{error}</Alert>
      </AppShell>
    );
  }

  const statusVariant =
    status === 'paid' ? 'paid' as const : status === 'overdue' ? 'overdue' as const :
    status === 'draft' ? 'draft' as const : status === 'void' ? 'draft' as const : 'pending' as const;

  return (
    <AppShell>
      {/* Header */}
      <div className="flex items-center gap-4 mb-6">
        <button
          onClick={() => router.push('/invoices')}
          className="w-[38px] h-[38px] grid place-items-center rounded-md border border-[var(--border)] text-[var(--text-muted)] hover:text-[var(--text-strong)] hover:border-[var(--border-strong)] transition-colors"
        >
          <ArrowLeft size={18} />
        </button>
        <div className="flex-1">
          <h1 className="t-h1">Invoice {id}</h1>
          <p className="text-sm text-[var(--text-muted)] mt-1">
            {selectedCustomer?.companyName || selectedCustomer?.name}
          </p>
        </div>
        <Badge variant={statusVariant}>{status === 'void' ? 'Void' : status.charAt(0).toUpperCase() + status.slice(1)}</Badge>
        {status === 'paid' && (
          <span className="text-sm text-[var(--success)] font-medium">
            Paid {money(paidAmount)}{paidAt ? ` on ${format(new Date(paidAt), 'MMM d, yyyy')}` : ''}
          </span>
        )}
        {!isLocked && (
          <>
            <Button variant="secondary" onClick={() => handleSave('draft')} disabled={saving}>
              <Save size={16} /> Save
            </Button>
            <Button variant="secondary" onClick={() => window.open(`/pay/${id}`, '_blank')}>
              <Printer size={14} /> Print / PDF
            </Button>
            <Button variant="secondary" onClick={() => window.open(`/api/invoices/${id}/pdf`, '_blank')}>
              <Download size={14} /> Download PDF
            </Button>
            <Button variant="secondary" onClick={async () => {
              const email = prompt('Send invoice to email:', selectedCustomer?.email || '');
              if (!email) return;
              try {
                const res = await fetch('/api/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ invoiceId: id, to: email }) });
                const json = await res.json();
                alert(json.data?.success ? 'Invoice emailed successfully!' : 'Failed to send: ' + (json.data?.error || json.error));
              } catch { alert('Failed to send email'); }
            }}>
              <Mail size={14} /> Email
            </Button>
            <Button onClick={() => handleSave('sent')} disabled={saving}>
              {saving ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
              {status === 'draft' ? 'Send Invoice' : 'Update'}
            </Button>
          </>
        )}
        {!isLocked && status !== 'void' && (
          <Button variant="destructive" size="sm" onClick={handleVoid}>
            Void
          </Button>
        )}
        {hasReviewedTax && status !== 'void' && <>
          <Button variant="secondary" onClick={() => window.open(`/pay/${id}`, '_blank')}><Printer size={14} /> Print / PDF</Button>
          <Button variant="secondary" onClick={() => window.open(`/api/invoices/${id}/pdf`, '_blank')}><Download size={14} /> Download PDF</Button>
          <Button variant="destructive" size="sm" onClick={handleVoid}>Void</Button>
        </>}
      </div>

      {error && <Alert variant="danger" className="mb-4">{error}</Alert>}

      <div className={cn('grid grid-cols-[1fr_340px] gap-6', isLocked && 'pointer-events-none opacity-60')}>
        {/* Left column */}
        <div className="space-y-5">
          {/* Customer */}
          <div className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl shadow-[var(--shadow-sm)] p-5">
            <label className="font-mono text-micro uppercase tracking-[0.08em] text-[var(--text-muted)] block mb-2">Bill To</label>
            {selectedCustomer && (
              <div className="flex items-center gap-3">
                <div className="w-[38px] h-[38px] rounded-full bg-[var(--primary)] text-white grid place-items-center font-bold text-sm">
                  {selectedCustomer.name.charAt(0)}
                </div>
                <div className="flex-1">
                  <div className="text-sm font-semibold text-[var(--text-strong)]">
                    {selectedCustomer.companyName || selectedCustomer.name}
                  </div>
                  {selectedCustomer.companyName && (
                    <div className="text-xs text-[var(--text-muted)]">{selectedCustomer.name}</div>
                  )}
                  {selectedCustomer.email && (
                    <div className="text-xs text-[var(--text-muted)]">{selectedCustomer.email}</div>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Line items */}
          <div className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl shadow-[var(--shadow-sm)] overflow-hidden">
            <div className="px-5 py-3 border-b border-[var(--border)] font-mono text-micro uppercase tracking-[0.08em] text-[var(--text-muted)] flex items-center gap-4">
              <span className="flex-1">Item</span>
              <span className="w-[160px]">Category</span>
              <span className="w-[80px] text-right">Qty</span>
              <span className="w-[120px] text-right">Price</span>
              <span className="w-[120px] text-right">Amount</span>
              {!isLocked && <span className="w-[40px]" />}
            </div>
            <div className="divide-y divide-[var(--border)]">
              {lines.map((line) => (
                <div key={line.key} className="px-5 py-3">
                  <div className="flex items-center gap-4">
                  <input
                    type="text" placeholder="Description" value={line.description}
                    onChange={(e) => updateLine(line.key, 'description', e.target.value)}
                    readOnly={isLocked}
                    className="flex-1 h-[34px] px-2 rounded-md border border-transparent bg-transparent text-sm text-[var(--text-strong)] placeholder:text-[var(--text-faint)] focus:outline-none focus:border-[var(--border-focus)] focus:bg-[var(--surface-2)]"
                  />
                  <select
                    value={line.categoryId ?? ''}
                    onChange={(e) => updateLine(line.key, 'categoryId', e.target.value || null)}
                    disabled={isLocked}
                    className="w-[160px] h-[34px] px-2 rounded-md border border-transparent bg-transparent text-sm text-[var(--text-strong)] focus:outline-none focus:border-[var(--border-focus)] focus:bg-[var(--surface-2)]"
                  >
                    <option value="">Select...</option>
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>{c.code} — {c.name}</option>
                    ))}
                  </select>
                  <input
                    type="number" min="0.01" step="any" value={line.quantity || ''}
                    onChange={(e) => updateLine(line.key, 'quantity', parseFloat(e.target.value) || 0)}
                    readOnly={isLocked}
                    className="w-[80px] h-[34px] px-2 text-right rounded-md border border-transparent bg-transparent font-mono text-sm text-[var(--text-strong)] focus:outline-none focus:border-[var(--border-focus)] focus:bg-[var(--surface-2)] [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                  />
                  <input
                    type="number" min="0" step="0.01" value={line.unitPrice || ''}
                    onChange={(e) => updateLine(line.key, 'unitPrice', parseFloat(e.target.value) || 0)}
                    readOnly={isLocked}
                    className="w-[120px] h-[34px] px-2 text-right rounded-md border border-transparent bg-transparent font-mono text-sm text-[var(--text-strong)] focus:outline-none focus:border-[var(--border-focus)] focus:bg-[var(--surface-2)] [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                  />
                  <span className="w-[120px] text-right font-mono tabular-nums text-sm font-medium text-[var(--text-strong)]">
                    {money(Number(line.taxSnapshot?.netAmount ?? line.amount))}
                  </span>
                  {!isLocked && (
                    <button
                      onClick={() => removeLine(line.key)}
                      className="w-[34px] h-[34px] grid place-items-center rounded-md text-[var(--text-faint)] hover:text-[var(--danger)] hover:bg-[var(--danger-soft)] transition-colors"
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                  </div>
                  {line.taxSnapshot && <div className="mt-1 pl-2 text-xs text-[var(--text-muted)] print:text-gray-700">
                    {line.taxSnapshot.taxCodeVersion.taxCode.code}: {line.taxSnapshot.components.map(component => `${component.type.toUpperCase()} ${Number(component.rate)}% (${money(Number(component.taxAmount))})`).join(' + ')}
                  </div>}
                </div>
              ))}
            </div>
            {!isLocked && (
              <div className="px-5 py-3 border-t border-[var(--border)]">
                <Button variant="ghost" size="sm" onClick={addLine}>
                  <Plus size={14} /> Add Line
                </Button>
              </div>
            )}
          </div>

          {/* Notes */}
          <div className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl shadow-[var(--shadow-sm)] p-5">
            <label className="font-mono text-micro uppercase tracking-[0.08em] text-[var(--text-muted)] block mb-2">Notes</label>
            <textarea
              rows={3} placeholder="Payment instructions or internal notes..."
              value={notes} onChange={(e) => setNotes(e.target.value)}
              readOnly={isLocked}
              className="w-full px-3 py-2 rounded-md border border-[var(--border-strong)] bg-[var(--surface)] text-sm text-[var(--text-strong)] placeholder:text-[var(--text-faint)] focus:outline-none focus:border-[var(--border-focus)] focus:shadow-[0_0_0_3px_var(--ring)] resize-none"
            />
          </div>
        </div>

        {/* Right column */}
        <div className="space-y-4">
          <div className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl shadow-[var(--shadow-sm)] p-5 space-y-4">
            <div className="field">
              <label>Issue Date</label>
              <input type="date" value={issueDate} onChange={(e) => setIssueDate(e.target.value)} className="input" readOnly={isLocked} />
            </div>
            <div className="field">
              <label>Payment Terms</label>
              <div className="grid grid-cols-3 gap-2">
                {['Net 15', 'Net 30', 'Net 60'].map((t) => (
                  <button key={t} type="button" disabled={isLocked}
                    onClick={() => setTerms(t)}
                    className={cn(
                      'py-2 px-2 text-xs font-semibold rounded-md border transition-all',
                      terms === t ? 'border-[var(--border-focus)] bg-[var(--primary-soft)] text-[var(--primary)]' : 'border-[var(--border)] text-[var(--text-muted)] hover:text-[var(--text-strong)]'
                    )}
                  >{t}</button>
                ))}
              </div>
            </div>
            <div className="field">
              <label>Due Date</label>
              <input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} className="input" readOnly={isLocked} />
            </div>
          </div>

          <div className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl shadow-[var(--shadow-sm)] overflow-hidden">
            <div className="px-5 py-3 border-b border-[var(--border)]">
              <h3 className="font-semibold text-[var(--text-strong)] text-sm">Invoice Total</h3>
            </div>
            <div className="px-5 py-4 space-y-3">
              <div className="flex justify-between text-sm">
                <span className="text-[var(--text-muted)]">Subtotal</span>
                <span className="font-mono tabular-nums text-[var(--text-strong)]">{money(subtotal)}</span>
              </div>
              {!hasReviewedTax && <div className="flex justify-between items-center text-sm">
                <span className="text-[var(--text-muted)]">Tax Rate</span>
                <div className="flex items-center gap-2">
                  <input type="number" min="0" max="100" step="0.1" value={taxRate}
                    onChange={(e) => setTaxRate(parseFloat(e.target.value) || 0)}
                    readOnly={isLocked}
                    className="w-[70px] h-[30px] px-2 text-right rounded-md border border-[var(--border-strong)] bg-[var(--surface)] font-mono text-sm text-[var(--text-strong)] focus:outline-none focus:border-[var(--border-focus)] [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                  />
                  <span className="text-sm text-[var(--text-muted)]">%</span>
                </div>
              </div>}
              <div className="flex justify-between text-sm">
                <span className="text-[var(--text-muted)]">{hasReviewedTax ? 'GST/HST/QST/PST' : `Tax (${taxRate}%)`}</span>
                <span className="font-mono tabular-nums text-[var(--text-strong)]">{money(taxAmount)}</span>
              </div>
              <div className="flex justify-between pt-3 border-t border-[var(--border)]">
                <span className="text-sm font-semibold text-[var(--text-strong)]">Total ({documentCurrency})</span>
                <span className="font-mono tabular-nums text-lg font-semibold text-[var(--text-strong)]">{money(total)}</span>
              </div>
              {status === 'paid' && (
                <div className="flex justify-between pt-2 border-t border-[var(--success-soft-border)]">
                  <span className="text-sm font-medium text-[var(--success)]">Paid</span>
                  <span className="font-mono tabular-nums text-sm font-semibold text-[var(--success)]">
                    {money(paidAmount)}
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Toast */}
      {toast && (
        <div className="toast-stack">
          <div className={cn('toast', toast.type === 'danger' && 'danger')}>
            <span className="t-ico">
              {toast.type === 'success' ? (
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M20 6 9 17l-5-5" />
                </svg>
              ) : (
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 9v4M12 17h.01" /><circle cx="12" cy="12" r="10" />
                </svg>
              )}
            </span>
            <div className="t-body"><div>{toast.message}</div></div>
            <button className="t-close" onClick={() => setToast(null)}>
              <X size={15} />
            </button>
          </div>
        </div>
      )}
    </AppShell>
  );
}
