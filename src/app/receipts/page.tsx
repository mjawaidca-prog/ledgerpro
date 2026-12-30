'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { AppShell } from '@/components/shell/AppShell';
import { Button } from '@/components/ui/Button';
import { Card, CardHeader, CardBody } from '@/components/ui/Card';
import { Camera, FileText, Loader2, Paperclip, Trash2, Unlink, Check, Smartphone, Copy, RefreshCw, X, Sparkles, FilePlus2 } from 'lucide-react';
import QRCode from 'qrcode';
import { RECEIPT_ACCEPT } from '@/lib/receipts/validate';
import { readReceiptTextInBrowser } from '@/lib/receipts/client-ocr';

interface ReceiptRow {
  id: string;
  transactionId: string | null;
  originalFileName: string;
  mimeType: string;
  sizeBytes: number;
  status: 'inbox' | 'attached' | 'discarded';
  ocrStatus: string;
  merchant: string | null;
  date: string | null;
  total: number | null;
  taxAmount: number | null;
  confidence: number | null;
  suggestedCategoryId: string | null;
  suggestedCategoryCode: string | null;
  suggestedSource: string | null;
  extractionStatus: 'pending' | 'extracted' | 'failed' | 'unavailable';
  extractionProvider: string | null;
  extractionError: string | null;
  fieldConfidences: {
    vendor: number | null;
    date: number | null;
    total: number | null;
    taxAmount: number | null;
    currency: number | null;
  } | null;
  extractedCurrency: string | null;
  draftBillId: string | null;
  /** Match-proposal state from the server scorer (match-server.ts). */
  matchProposal?:
    | { state: 'confirmed'; transactionId: string }
    | { state: 'none' }
    | {
        state: 'proposed';
        transactionId: string;
        matchKind?: 'exact' | 'close' | 'tip_adjusted' | 'fx_converted';
        tipAmount?: number | null;
        impliedFxRate?: number | null;
        score: number;
        confidence: number;
        tier: 'high' | 'likely';
        reasons: string[];
        transaction: {
          id: string;
          date: string;
          description: string;
          amount: number;
          accountName: string | null;
        };
      }
    | null;
  craVerification?: {
    status: 'verified' | 'review_required' | 'audit_warning';
    gstHstNumber: string | null;
    detectedCurrency: 'CAD' | 'USD' | null;
    isMealsOrEntertainment: boolean;
    breakdown: {
      claimableItc: number;
      nonRecoverableTax: number;
      gstHstAmount: number;
      pstRstAmount: number;
      qstAmount: number;
      tipAmount: number;
      netExpenseBase: number;
    };
    checks: {
      code: string;
      severity: 'ok' | 'warning' | 'error';
      title: string;
      detail: string;
      citation: string;
    }[];
  } | null;
}

/** Fields the AI read with low confidence get the reviewer's eye first. */
const LOW_CONFIDENCE = 0.8;
const lowConf = (receipt: ReceiptRow, field: 'vendor' | 'date' | 'total' | 'taxAmount') =>
  receipt.extractionStatus === 'extracted' &&
  receipt.fieldConfidences?.[field] !== null &&
  receipt.fieldConfidences?.[field] !== undefined &&
  (receipt.fieldConfidences[field] as number) < LOW_CONFIDENCE;

interface TxRow {
  id: string;
  date: string;
  description: string;
  amount: number;
  status: string;
  account: { name: string };
}

interface FinAccountRow {
  id: string;
  name: string;
  kind: string;
}

const FIN_KIND_LABELS: Record<string, string> = {
  checking: 'Chequing',
  savings: 'Savings',
  creditcard: 'Credit card',
  payoutclearing: 'Payout clearing',
  cash: 'Cash',
  loan: 'Loan / Line of credit',
};

interface CoaRow {
  id: string;
  code: string;
  name: string;
  type: string;
}

const money = (n: number | null | undefined) =>
  n === null || n === undefined ? '—' : `$${Math.abs(n).toFixed(2)}`;

export default function ReceiptsPage() {
  const [tab, setTab] = useState<'inbox' | 'attached' | 'all'>('inbox');
  const [receipts, setReceipts] = useState<ReceiptRow[]>([]);
  const [transactions, setTransactions] = useState<TxRow[]>([]);
  const [finAccounts, setFinAccounts] = useState<FinAccountRow[]>([]);
  const [accounts, setAccounts] = useState<CoaRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [phoneOpen, setPhoneOpen] = useState(false);
  const [phoneBusy, setPhoneBusy] = useState(false);
  const [phoneUrl, setPhoneUrl] = useState('');
  const [phoneExpires, setPhoneExpires] = useState('');
  const [qrSrc, setQrSrc] = useState('');
  const [copied, setCopied] = useState(false);
  const [toast, setToast] = useState<{ message: string; ok: boolean } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [rRes, tRes, cRes, aRes] = await Promise.all([
        fetch(`/api/receipts?status=${tab}`),
        fetch('/api/bank-transactions?queue=1&limit=200'),
        fetch('/api/coa'),
        fetch('/api/accounts'),
      ]);
      const rJson = await rRes.json();
      setReceipts(rJson.data ?? []);
      const tJson = await tRes.json();
      setTransactions((tJson.data?.rows ?? []).filter((t: TxRow) => t.status !== 'reconciled'));
      const cJson = await cRes.json();
      setAccounts(cJson.data ?? []);
      const aJson = await aRes.json();
      setFinAccounts(aJson.data ?? []);
    } catch {
      setToast({ message: 'Failed to load receipts.', ok: false });
    } finally {
      setLoading(false);
    }
  }, [tab]);

  useEffect(() => {
    load();
  }, [load]);

  async function mintPhoneLink() {
    setPhoneBusy(true);
    try {
      const res = await fetch('/api/receipts/phone-link', { method: 'POST' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to create the phone link.');
      const url = `${window.location.origin}/receipt-capture/${json.data.token}`;
      setPhoneUrl(url);
      setPhoneExpires(
        new Date(json.data.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
      );
      setQrSrc(await QRCode.toDataURL(url, { width: 232, margin: 1 }));
      setCopied(false);
    } catch (e: any) {
      setToast({ message: e.message, ok: false });
    } finally {
      setPhoneBusy(false);
    }
  }

  function openPhone() {
    setPhoneOpen(true);
    if (!phoneUrl) void mintPhoneLink();
  }

  async function handleUpload(file: File) {
    setUploading(true);
    setToast(null);
    try {
      const form = new FormData();
      form.set('file', file);
      if (file.type.startsWith('image/')) {
        // Read the photo here in the browser and send the text along —
        // server-side OCR never completes in the serverless environment
        // (see client-ocr.ts). Failure just means no text is sent; the
        // upload still proceeds and the receipt lands in the inbox.
        const text = await readReceiptTextInBrowser(file);
        if (text) form.set('extractedText', text);
      }
      const res = await fetch('/api/receipts', { method: 'POST', body: form });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Upload failed.');
      setTab('inbox');
      setToast({
        message:
          json.data.receipt.extractionStatus === 'extracted'
            ? 'Receipt uploaded and read by AI — check the fields below (anything outlined in amber is worth a second look), then attach it or create a draft expense.'
            : json.data.receipt.ocrStatus === 'done'
              ? 'Receipt uploaded — check the suggested fields below, then attach it to its bank transaction.'
              : 'Receipt uploaded. Text could not be read automatically, so type the merchant, date, and total before attaching.',
        ok: true,
      });
      await load();
    } catch (e: any) {
      setToast({ message: e.message || 'Upload failed.', ok: false });
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  return (
    <AppShell>
      <div className="mx-auto max-w-5xl space-y-5 px-4 py-6">
        <div>
          <h1 className="text-xl font-bold text-[var(--text-strong)]">Receipts</h1>
          <p className="mt-1 max-w-2xl text-sm text-[var(--text-muted)]">
            Snap a photo of a receipt (or upload a PDF). LedgerPro reads the merchant, date,
            total, and tax, and suggests a category from your rules — you confirm everything
            before it touches a transaction. The image stays attached to the bank transaction
            as your audit evidence.
          </p>
        </div>

        <Card>
          <CardBody>
            <div className="flex flex-wrap items-center gap-3">
              <input
                ref={fileRef}
                type="file"
                accept={RECEIPT_ACCEPT}
                capture="environment"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) handleUpload(f);
                }}
              />
              <Button onClick={() => fileRef.current?.click()} disabled={uploading}>
                {uploading ? <Loader2 size={16} className="animate-spin" /> : <Camera size={16} />}
                {uploading ? 'Reading receipt…' : 'Add a receipt'}
              </Button>
              <Button variant="secondary" onClick={openPhone}>
                <Smartphone size={16} /> Add from phone
              </Button>
              <span className="text-xs text-[var(--text-muted)]">
                JPEG, PNG, WebP, or PDF, up to 5 MB. iPhone: use “Most Compatible” (JPEG) photos.
              </span>
            </div>
            {phoneOpen && (
              <div className="mt-4 flex flex-wrap items-start gap-4 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] p-4">
                {qrSrc ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={qrSrc} alt="QR code for the phone upload link" className="h-40 w-40 rounded-lg bg-white p-1" />
                ) : (
                  <div className="flex h-40 w-40 items-center justify-center">
                    <Loader2 size={20} className="animate-spin" />
                  </div>
                )}
                <div className="min-w-64 flex-1 space-y-2">
                  <p className="text-sm font-semibold text-[var(--text-strong)]">Scan with your phone camera</p>
                  <p className="text-xs text-[var(--text-muted)]">
                    The page that opens only uploads receipts to this company — no sign-in on the phone — and the link
                    stops working at {phoneExpires || '…'} (30 minutes). Making a new link cancels this one.
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      readOnly
                      value={phoneUrl}
                      onFocus={(e) => e.target.select()}
                      className="min-w-52 flex-1 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-xs text-[var(--text)]"
                    />
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(phoneUrl);
                          setCopied(true);
                        } catch {
                          setCopied(false);
                        }
                      }}
                    >
                      <Copy size={14} /> {copied ? 'Copied' : 'Copy link'}
                    </Button>
                    <Button size="sm" variant="secondary" onClick={mintPhoneLink} disabled={phoneBusy}>
                      <RefreshCw size={14} /> New link
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setPhoneOpen(false)}>
                      <X size={14} /> Close
                    </Button>
                  </div>
                  <p className="text-xs text-[var(--text-muted)]">
                    New receipts from your phone appear here in the inbox — refresh the list to see them.
                  </p>
                </div>
              </div>
            )}
            {toast && (
              <p className={`mt-3 text-sm ${toast.ok ? 'text-[var(--success)]' : 'text-[var(--danger)]'}`}>
                {toast.message}
              </p>
            )}
          </CardBody>
        </Card>

        <div className="flex gap-2">
          {(['inbox', 'attached', 'all'] as const).map((t) => (
            <Button key={t} variant={tab === t ? 'primary' : 'secondary'} size="sm" onClick={() => setTab(t)}>
              {t === 'inbox' ? 'Inbox' : t === 'attached' ? 'Attached' : 'All'}
            </Button>
          ))}
        </div>

        {loading ? (
          <p className="flex items-center gap-2 text-sm text-[var(--text-muted)]">
            <Loader2 size={16} className="animate-spin" /> Loading receipts…
          </p>
        ) : receipts.length === 0 ? (
          <Card>
            <CardBody>
              <p className="text-sm text-[var(--text-muted)]">
                {tab === 'inbox'
                  ? 'No receipts waiting. Add one above — a photo from your phone works best.'
                  : 'Nothing here yet.'}
              </p>
            </CardBody>
          </Card>
        ) : (
          receipts.map((r) => (
            <ReceiptCard
              key={r.id}
              receipt={r}
              transactions={transactions}
              finAccounts={finAccounts}
              accounts={accounts}
              onChanged={load}
              notify={(message, ok) => setToast({ message, ok })}
            />
          ))
        )}
      </div>
    </AppShell>
  );
}

function ReceiptCard({
  receipt,
  transactions,
  finAccounts,
  accounts,
  onChanged,
  notify,
}: {
  receipt: ReceiptRow;
  transactions: TxRow[];
  finAccounts: FinAccountRow[];
  accounts: CoaRow[];
  onChanged: () => Promise<void>;
  notify: (message: string, ok: boolean) => void;
}) {
  const [merchant, setMerchant] = useState(receipt.merchant ?? '');
  const [date, setDate] = useState(receipt.date ?? '');
  const [total, setTotal] = useState(receipt.total?.toString() ?? '');
  const [taxAmount, setTaxAmount] = useState(receipt.taxAmount?.toString() ?? '');
  const [categoryId, setCategoryId] = useState(receipt.suggestedCategoryId ?? '');
  const [txId, setTxId] = useState('');
  const [paidFrom, setPaidFrom] = useState('cash');
  const [busy, setBusy] = useState(false);

  const expenseAccounts = accounts.filter((a) => a.type === 'expense' || a.type === 'asset' || a.type === 'liability');
  const selectedTx = transactions.find((t) => t.id === txId);
  const totalNum = total ? Number(total) : null;
  const amountMismatch =
    selectedTx && totalNum !== null && Math.abs(Math.abs(selectedTx.amount) - totalNum) > 0.01;

  async function patch(body: Record<string, unknown>) {
    const res = await fetch(`/api/receipts/${receipt.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || 'Save failed.');
    return json.data;
  }

  async function saveFields() {
    setBusy(true);
    try {
      await patch({
        merchant: merchant || null,
        date: date || null,
        total: total === '' ? null : Number(total),
        taxAmount: taxAmount === '' ? null : Number(taxAmount),
        categoryId: categoryId || null,
      });
      notify('Receipt details saved.', true);
      await onChanged();
    } catch (e: any) {
      notify(e.message, false);
    } finally {
      setBusy(false);
    }
  }

  async function attachAndCategorize() {
    if (!txId) return;
    setBusy(true);
    try {
      // Persist any edits first so the attach uses the confirmed category.
      await patch({
        merchant: merchant || null,
        date: date || null,
        total: total === '' ? null : Number(total),
        taxAmount: taxAmount === '' ? null : Number(taxAmount),
        categoryId: categoryId || null,
      });
      const res = await fetch(`/api/receipts/${receipt.id}/attach`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transactionId: txId }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Attach failed.');

      const split = json.data?.suggestedSplit;
      if (split) {
        const sRes = await fetch(`/api/bank-transactions/${txId}/split`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ splits: [split], post: false }),
        });
        const sJson = await sRes.json();
        if (!sRes.ok) throw new Error(sJson.error || 'Attached, but categorizing failed — categorize it from Banking.');
        notify('Receipt attached and the transaction is categorized. Post it from Banking when you are ready.', true);
      } else {
        notify('Receipt attached. Pick a category for the transaction from Banking.', true);
      }
      await onChanged();
    } catch (e: any) {
      notify(e.message, false);
    } finally {
      setBusy(false);
    }
  }

  async function confirmProposal() {
    const proposal = receipt.matchProposal;
    if (!proposal || proposal.state !== 'proposed') return;
    setBusy(true);
    try {
      // Persist any edits first so the attach uses the confirmed category.
      await patch({
        merchant: merchant || null,
        date: date || null,
        total: total === '' ? null : Number(total),
        taxAmount: taxAmount === '' ? null : Number(taxAmount),
        categoryId: categoryId || null,
      });
      const res = await fetch(`/api/receipts/${receipt.id}/match-proposals/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transactionId: proposal.transactionId }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Confirming the match failed.');

      const split = json.data?.suggestedSplit;
      if (split) {
        const sRes = await fetch(`/api/bank-transactions/${proposal.transactionId}/split`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ splits: [split], post: false }),
        });
        const sJson = await sRes.json();
        if (!sRes.ok) throw new Error(sJson.error || 'Matched, but categorizing failed — categorize it from Banking.');
        notify('Receipt matched and the transaction is categorized. Post it from Banking when you are ready.', true);
      } else {
        notify('Receipt matched to its bank transaction. Pick a category for the transaction from Banking.', true);
      }
      await onChanged();
    } catch (e: any) {
      notify(e.message, false);
    } finally {
      setBusy(false);
    }
  }

  async function dismissProposal() {
    const proposal = receipt.matchProposal;
    if (!proposal || proposal.state !== 'proposed') return;
    setBusy(true);
    try {
      const res = await fetch(`/api/receipts/${receipt.id}/match-proposals/reject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transactionId: proposal.transactionId }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Dismissing the match failed.');
      notify('Match dismissed — it will not be proposed again for this receipt.', true);
      await onChanged();
    } catch (e: any) {
      notify(e.message, false);
    } finally {
      setBusy(false);
    }
  }

  async function createExpense() {
    setBusy(true);
    try {
      // Persist any edits first so the expense uses the confirmed fields.
      await patch({
        merchant: merchant || null,
        date: date || null,
        total: total === '' ? null : Number(total),
        taxAmount: taxAmount === '' ? null : Number(taxAmount),
        categoryId: categoryId || null,
      });
      const res = await fetch(`/api/receipts/${receipt.id}/create-expense`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paidFrom }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Creating the expense failed.');
      notify(
        json.data?.suggestedSplit
          ? 'Expense created and categorized in Banking, with this receipt attached. Post it from Banking when you are ready.'
          : 'Expense created in Banking with this receipt attached. Categorize and post it from Banking.',
        true,
      );
      await onChanged();
    } catch (e: any) {
      notify(e.message, false);
    } finally {
      setBusy(false);
    }
  }

  async function createDraft() {
    setBusy(true);
    try {
      // Persist any edits first so the draft uses the confirmed fields.
      await patch({
        merchant: merchant || null,
        date: date || null,
        total: total === '' ? null : Number(total),
        taxAmount: taxAmount === '' ? null : Number(taxAmount),
        categoryId: categoryId || null,
      });
      const res = await fetch(`/api/receipts/${receipt.id}/create-draft`, { method: 'POST' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Creating the draft expense failed.');
      notify(
        `Draft expense ${json.data.billId} created in Expenses with this receipt as its source. Review it there and post it when you are ready — nothing has been posted yet.`,
        true,
      );
      await onChanged();
    } catch (e: any) {
      notify(e.message, false);
    } finally {
      setBusy(false);
    }
  }

  async function retryExtract() {
    setBusy(true);
    try {
      const res = await fetch(`/api/receipts/${receipt.id}/extract`, { method: 'POST' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'The AI read failed.');
      notify(
        json.data.extraction.status === 'extracted'
          ? 'AI read complete — check the fields below.'
          : json.data.extraction.status === 'unavailable'
            ? 'AI read is not configured for this workspace yet — the standard read above still applies.'
            : `The AI read failed${json.data.extraction.error ? `: ${json.data.extraction.error}` : '.'}`,
        json.data.extraction.status === 'extracted',
      );
      await onChanged();
    } catch (e: any) {
      notify(e.message, false);
    } finally {
      setBusy(false);
    }
  }

  async function detach() {
    setBusy(true);
    try {
      const res = await fetch(`/api/receipts/${receipt.id}/detach`, { method: 'POST' });
      if (!res.ok) throw new Error('Detach failed.');
      notify('Receipt detached and returned to the inbox.', true);
      await onChanged();
    } catch (e: any) {
      notify(e.message, false);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    try {
      const res = await fetch(`/api/receipts/${receipt.id}`, { method: 'DELETE' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Delete failed.');
      notify('Receipt deleted.', true);
      await onChanged();
    } catch (e: any) {
      notify(e.message, false);
    } finally {
      setBusy(false);
    }
  }

  const inputCls =
    'w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]';
  const labelCls = 'block text-[11px] font-semibold uppercase tracking-wide text-[var(--text-muted)] mb-1';
  // Amber outline for fields the AI read with low confidence — the
  // reviewer's eye should land on those first.
  const flagStyle = (flagged: boolean): React.CSSProperties | undefined =>
    flagged ? { borderColor: '#d97706', boxShadow: '0 0 0 1px #d97706' } : undefined;
  const anyLowConfidence =
    lowConf(receipt, 'vendor') || lowConf(receipt, 'date') || lowConf(receipt, 'total') || lowConf(receipt, 'taxAmount');

  return (
    <Card>
      <CardHeader>
        {receipt.mimeType === 'application/pdf' ? <FileText size={18} /> : <Paperclip size={18} />}
        <span className="min-w-0 flex-1 truncate text-sm font-semibold text-[var(--text-strong)]">
          {receipt.originalFileName}
        </span>
        <span className="text-xs text-[var(--text-muted)]">
          {receipt.ocrStatus === 'done'
            ? `Read automatically${receipt.confidence !== null ? ` · ${Math.round(receipt.confidence * 100)}% of fields found` : ''}`
            : 'Not read automatically — enter the details'}
        </span>
        {receipt.extractionStatus === 'extracted' && (
          <span className="flex items-center gap-1 rounded-full bg-[#eef4ff] px-2 py-0.5 text-[11px] font-semibold text-[#2f4b9b]">
            <Sparkles size={11} /> AI read
          </span>
        )}
        {receipt.extractionStatus === 'failed' && (
          <span className="rounded-full bg-[#fdf0ef] px-2 py-0.5 text-[11px] font-semibold text-[#8f1d17]">
            AI read failed
          </span>
        )}
        {receipt.matchProposal?.state === 'proposed' && (
          <span className="flex items-center gap-1 rounded-full bg-[#eef4ff] px-2 py-0.5 text-[11px] font-semibold text-[#2f4b9b]">
            <Sparkles size={11} /> Match proposed
          </span>
        )}
        <span className="rounded-full bg-[var(--surface-3)] px-2 py-0.5 text-[11px] font-semibold text-[var(--text)]">
          {receipt.status}
        </span>
      </CardHeader>
      <CardBody>
        <div className="flex flex-col gap-4 md:flex-row">
          <div className="shrink-0">
            {receipt.mimeType === 'application/pdf' ? (
              <a
                href={`/api/receipts/${receipt.id}/image`}
                target="_blank"
                rel="noreferrer"
                className="flex h-36 w-28 items-center justify-center rounded-lg border border-[var(--border)] text-xs text-[var(--text-muted)]"
              >
                Open PDF
              </a>
            ) : (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={`/api/receipts/${receipt.id}/image`}
                alt={receipt.originalFileName}
                className="h-36 w-28 rounded-lg border border-[var(--border)] object-cover"
              />
            )}
          </div>

          <div className="grid flex-1 grid-cols-2 gap-3 lg:grid-cols-4">
            <div className="col-span-2">
              <label className={labelCls}>Merchant {lowConf(receipt, 'vendor') ? '· AI is unsure — check' : ''}</label>
              <input className={inputCls} style={flagStyle(lowConf(receipt, 'vendor'))} value={merchant} onChange={(e) => setMerchant(e.target.value)} placeholder="e.g. STAPLES" />
            </div>
            <div>
              <label className={labelCls}>Date {lowConf(receipt, 'date') ? '· check' : ''}</label>
              <input className={inputCls} style={flagStyle(lowConf(receipt, 'date'))} type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </div>
            <div>
              <label className={labelCls}>Total (tax incl.) {lowConf(receipt, 'total') ? '· check' : ''}</label>
              <input className={inputCls} style={flagStyle(lowConf(receipt, 'total'))} inputMode="decimal" value={total} onChange={(e) => setTotal(e.target.value)} placeholder="0.00" />
            </div>
            <div>
              <label className={labelCls}>Tax on receipt {lowConf(receipt, 'taxAmount') ? '· check' : ''}</label>
              <input className={inputCls} style={flagStyle(lowConf(receipt, 'taxAmount'))} inputMode="decimal" value={taxAmount} onChange={(e) => setTaxAmount(e.target.value)} placeholder="0.00" />
            </div>
            <div className="col-span-2">
              <label className={labelCls}>
                Category {receipt.suggestedSource ? `(suggested by ${receipt.suggestedSource === 'manual' ? 'you' : receipt.suggestedSource === 'history' ? 'your history' : 'a rule'})` : ''}
              </label>
              <select className={inputCls} value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
                <option value="">Choose a category…</option>
                {expenseAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.code} — {a.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="col-span-2 flex items-end">
              <Button variant="secondary" size="sm" onClick={saveFields} disabled={busy}>
                <Check size={14} /> Save details
              </Button>
            </div>
          </div>
        </div>
        {anyLowConfidence && (
          <p className="mt-2 text-xs text-[#b45309]">
            Fields outlined in amber were read by AI with low confidence — double-check those against the receipt image.
          </p>
        )}

        {receipt.craVerification && (receipt.craVerification.checks.length > 0 || receipt.craVerification.gstHstNumber) && (
          <div
            className={`mt-3 rounded-lg border p-3 text-xs ${
              receipt.craVerification.status === 'audit_warning'
                ? 'border-[#f4c6c4] bg-[#fdf0ef] text-[#7f1d1d]'
                : receipt.craVerification.status === 'review_required'
                  ? 'border-[#f3d8a0] bg-[#fef9ec] text-[#78350f]'
                  : 'border-[#c7d6fb] bg-[#eef4ff] text-[#1e3a8a]'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 font-semibold">
              <span>
                CRA Pre-Post Tax Check ·{' '}
                {receipt.craVerification.status === 'audit_warning'
                  ? 'Audit warning'
                  : receipt.craVerification.status === 'review_required'
                    ? 'Review ITC split'
                    : 'Verified'}
              </span>
              <span className="font-mono text-[11px]">
                Claimable ITC: {money(receipt.craVerification.breakdown.claimableItc)}
                {receipt.craVerification.breakdown.nonRecoverableTax > 0
                  ? ` · Non-recoverable tax: ${money(receipt.craVerification.breakdown.nonRecoverableTax)}`
                  : ''}
                {receipt.craVerification.gstHstNumber ? ` · BN ${receipt.craVerification.gstHstNumber}` : ''}
              </span>
            </div>
            {receipt.craVerification.checks.length > 0 && (
              <ul className="mt-1.5 space-y-1">
                {receipt.craVerification.checks.map((chk, idx) => (
                  <li key={`${chk.code}-${idx}`}>
                    <span className="font-semibold">{chk.title}:</span> {chk.detail}{' '}
                    <span className="opacity-75">({chk.citation})</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        <div className="mt-4 border-t border-[var(--border)] pt-3">
          {receipt.status === 'attached' ? (
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-sm text-[var(--text-muted)]">
                Attached to its bank transaction — the image is saved as audit evidence.
              </span>
              <Button variant="ghost" size="sm" onClick={detach} disabled={busy}>
                <Unlink size={14} /> Detach
              </Button>
            </div>
          ) : (
            <>
            {receipt.matchProposal?.state === 'proposed' && (
              <div className="mb-3 rounded-lg border border-[#c7d6fb] bg-[#eef4ff] p-3">
                <div className="flex flex-wrap items-center gap-3">
                  <Sparkles size={14} className="text-[#2f4b9b]" />
                  <span className="text-sm text-[var(--text)]">
                    <span className="font-semibold text-[var(--text-strong)]">
                      {receipt.matchProposal.matchKind === 'tip_adjusted'
                        ? 'Tip-adjusted match:'
                        : receipt.matchProposal.matchKind === 'fx_converted'
                          ? 'FX-converted match:'
                          : 'Likely match:'}
                    </span>{' '}
                    {new Date(receipt.matchProposal.transaction.date + 'T12:00:00').toLocaleDateString('en-CA')} —{' '}
                    {receipt.matchProposal.transaction.description} — {money(receipt.matchProposal.transaction.amount)}
                    {receipt.matchProposal.transaction.accountName
                      ? ` (${receipt.matchProposal.transaction.accountName})`
                      : ''}{' '}
                    · {Math.round(receipt.matchProposal.confidence * 100)}% confident
                  </span>
                  <Button size="sm" onClick={confirmProposal} disabled={busy}>
                    <Check size={14} /> Confirm match
                  </Button>
                  <Button variant="ghost" size="sm" onClick={dismissProposal} disabled={busy}>
                    <X size={14} /> Not this one
                  </Button>
                </div>
                {receipt.matchProposal.reasons.length > 0 && (
                  <p className="mt-1.5 text-xs text-[var(--text-muted)]">
                    Why: {receipt.matchProposal.reasons.join(' · ')}
                  </p>
                )}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-3">
              <select className={`${inputCls} max-w-md`} value={txId} onChange={(e) => setTxId(e.target.value)}>
                <option value="">Choose the bank transaction this receipt belongs to…</option>
                {transactions.map((t) => (
                  <option key={t.id} value={t.id}>
                    {new Date(t.date).toLocaleDateString('en-CA')} — {t.description} — {money(t.amount)} ({t.account.name})
                  </option>
                ))}
              </select>
              <Button size="sm" onClick={attachAndCategorize} disabled={busy || !txId}>
                <Paperclip size={14} /> Attach &amp; categorize
              </Button>
              <Button variant="ghost" size="sm" onClick={remove} disabled={busy}>
                <Trash2 size={14} /> Delete
              </Button>
              {amountMismatch && (
                <span className="text-xs text-[var(--danger)]">
                  Heads up: the receipt total ({money(totalNum)}) differs from the bank row ({money(selectedTx?.amount)}).
                  The bank amount is what gets categorized — check the receipt total before attaching.
                </span>
              )}
              <span className="text-xs text-[var(--text-muted)]">Receipt total: {money(receipt.total)}</span>
            </div>
            </>
          )}
          {receipt.status !== 'attached' && (
            <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-dashed border-[var(--border)] pt-3">
              <span className="text-sm text-[var(--text-muted)]">
                No bank transaction for this one (for example, paid in cash)?
              </span>
              <label className="text-xs font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                Paid from
              </label>
              <select className={`${inputCls} max-w-xs`} value={paidFrom} onChange={(e) => setPaidFrom(e.target.value)}>
                <option value="cash">Cash (petty cash)</option>
                {finAccounts
                  .filter((a) => a.kind !== 'cash')
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} ({FIN_KIND_LABELS[a.kind] ?? a.kind})
                    </option>
                  ))}
              </select>
              <Button variant="secondary" size="sm" onClick={createExpense} disabled={busy || !date || !total}>
                <Check size={14} /> Create the expense
              </Button>
              {(!date || !total) && (
                <span className="text-xs text-[var(--text-muted)]">Add a date and a total above first.</span>
              )}
            </div>
          )}
          {receipt.status !== 'attached' && (
            <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-dashed border-[var(--border)] pt-3">
              <Sparkles size={14} className="text-[var(--text-muted)]" />
              {receipt.draftBillId ? (
                <span className="text-sm text-[var(--text-muted)]">
                  Draft expense <span className="font-semibold text-[var(--text)]">{receipt.draftBillId}</span> was
                  created from this receipt —{' '}
                  <a href="/expenses" className="font-semibold text-[var(--text-strong)] underline">
                    review and post it in Expenses
                  </a>
                  . This receipt stays linked as its source document.
                </span>
              ) : receipt.extractionStatus === 'extracted' ? (
                <>
                  <span className="text-sm text-[var(--text-muted)]">
                    Or skip the bank row entirely — turn the AI read into a draft expense with this receipt attached
                    as the source document:
                  </span>
                  <Button variant="secondary" size="sm" onClick={createDraft} disabled={busy}>
                    <FilePlus2 size={14} /> Create draft expense
                  </Button>
                </>
              ) : receipt.extractionStatus === 'failed' ? (
                <>
                  <span className="text-sm text-[var(--text-muted)]">
                    The AI read failed{receipt.extractionError ? ` (${receipt.extractionError})` : ''} — the fields
                    above are from the standard read.
                  </span>
                  <Button variant="ghost" size="sm" onClick={retryExtract} disabled={busy}>
                    <RefreshCw size={14} /> Retry AI read
                  </Button>
                </>
              ) : (
                <span className="text-sm text-[var(--text-muted)]">
                  {receipt.extractionStatus === 'unavailable'
                    ? 'AI read is not configured for this workspace — when it is, extracted receipts can become draft expenses from here.'
                    : 'AI read is pending for this receipt.'}
                </span>
              )}
            </div>
          )}
        </div>
      </CardBody>
    </Card>
  );
}
