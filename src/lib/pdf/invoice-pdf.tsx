/**
 * Invoice PDF rendering (@react-pdf/renderer).
 *
 * Renders the same invoice the public pay page shows — company, customer,
 * lines (with per-line reviewed-tax notes), tax breakdown, totals — from the
 * existing Invoice model. No new fields: everything here comes off the
 * invoice, its company, its customer, and its line items' tax snapshots.
 */
import React from 'react';
import {
  Document,
  Page,
  View,
  Text,
  StyleSheet,
  renderToBuffer,
} from '@react-pdf/renderer';
import { money } from '@/lib/money';

// Palette mirrors the public invoice (pay) page.
const INK = '#131a24';
const BODY = '#364150';
const MUTED = '#697587';
const TINT = '#f6f8fb';
const BORDER = '#e3e8ef';
const ACCENT = '#1f6feb';

const STATUS_COLORS: Record<string, string> = {
  paid: '#16a063',
  sent: '#d6961f',
  overdue: '#e0484e',
  draft: '#697587',
  void: '#697587',
};
const STATUS_LABELS: Record<string, string> = {
  paid: 'Paid',
  sent: 'Open',
  overdue: 'Overdue',
  draft: 'Draft',
  void: 'Void',
};

export interface InvoicePdfLine {
  description: string;
  quantity: number;
  rate: number;
  amount: number;
  taxNote: string | null;
}

export interface InvoicePdfData {
  id: string;
  status: string;
  currency: string;
  issueDate: Date;
  dueDate: Date;
  terms: string | null;
  notes: string | null;
  company: {
    name: string;
    gstNumber: string | null;
  };
  customer: {
    name: string;
    companyName: string | null;
    email: string | null;
    address: string | null;
  };
  lines: InvoicePdfLine[];
  subtotal: number;
  /** Per-component tax rows (GST, HST, …) when lines carry tax snapshots. */
  taxBreakdown: Array<{ label: string; amount: number }>;
  taxAmount: number;
  total: number;
  paidAmount: number;
}

const styles = StyleSheet.create({
  page: {
    fontFamily: 'Helvetica',
    fontSize: 10,
    color: BODY,
    paddingTop: 48,
    paddingBottom: 48,
    paddingHorizontal: 48,
    backgroundColor: '#ffffff',
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    marginBottom: 28,
  },
  companyName: { fontSize: 20, fontFamily: 'Helvetica-Bold', color: INK },
  companyMeta: { fontSize: 9, color: MUTED, marginTop: 3 },
  invoiceId: {
    fontSize: 16,
    fontFamily: 'Courier-Bold',
    color: INK,
    textAlign: 'right',
  },
  status: { fontSize: 10, fontFamily: 'Helvetica-Bold', textAlign: 'right', marginTop: 4 },
  billToBox: {
    backgroundColor: TINT,
    borderRadius: 6,
    padding: 12,
    marginBottom: 20,
  },
  billToLabel: { fontSize: 9, fontFamily: 'Helvetica-Bold', color: INK, marginBottom: 4 },
  billToName: { fontSize: 11, color: INK },
  billToMeta: { fontSize: 9, color: MUTED, marginTop: 2 },
  datesRow: { flexDirection: 'row', gap: 28, marginBottom: 20 },
  dateLabel: { color: MUTED },
  dateValue: { fontFamily: 'Helvetica-Bold', color: INK },
  tableHeader: {
    flexDirection: 'row',
    backgroundColor: TINT,
    borderTopLeftRadius: 6,
    borderTopRightRadius: 6,
    paddingVertical: 7,
    paddingHorizontal: 10,
  },
  th: {
    fontSize: 8,
    fontFamily: 'Helvetica-Bold',
    textTransform: 'uppercase',
    color: MUTED,
  },
  row: {
    flexDirection: 'row',
    paddingVertical: 7,
    paddingHorizontal: 10,
    borderBottomWidth: 1,
    borderBottomColor: BORDER,
  },
  colDesc: { flex: 1, paddingRight: 8 },
  colQty: { width: 44, textAlign: 'right' },
  colRate: { width: 76, textAlign: 'right' },
  colAmount: { width: 84, textAlign: 'right' },
  lineDesc: { color: INK },
  lineTaxNote: { fontSize: 8, color: MUTED, marginTop: 2 },
  num: { fontFamily: 'Courier', color: MUTED },
  numStrong: { fontFamily: 'Courier-Bold', color: INK },
  totals: { marginTop: 6 },
  totalRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    paddingVertical: 4,
    paddingHorizontal: 10,
  },
  totalLabel: { width: 204, textAlign: 'right', color: BODY },
  totalValue: { width: 84, textAlign: 'right', fontFamily: 'Courier', color: INK },
  grandRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    paddingVertical: 8,
    paddingHorizontal: 10,
  },
  grandLabel: { width: 204, textAlign: 'right', fontSize: 14, fontFamily: 'Helvetica-Bold', color: INK },
  grandValue: { width: 84, textAlign: 'right', fontSize: 14, fontFamily: 'Courier-Bold', color: ACCENT },
  paidLabel: { width: 204, textAlign: 'right', color: '#16a063', fontFamily: 'Helvetica-Bold' },
  paidValue: { width: 84, textAlign: 'right', fontFamily: 'Courier-Bold', color: '#16a063' },
  notes: {
    borderTopWidth: 1,
    borderTopColor: BORDER,
    marginTop: 20,
    paddingTop: 12,
    fontSize: 9,
    color: MUTED,
    lineHeight: 1.5,
  },
  footer: {
    position: 'absolute',
    bottom: 24,
    left: 48,
    right: 48,
    textAlign: 'center',
    fontSize: 8,
    color: MUTED,
  },
});

function formatDate(d: Date): string {
  return d.toLocaleDateString('en-CA', { year: 'numeric', month: 'long', day: 'numeric' });
}

export function InvoicePdfDocument({ data }: { data: InvoicePdfData }) {
  const statusColor = STATUS_COLORS[data.status] ?? MUTED;
  const statusLabel = STATUS_LABELS[data.status] ?? data.status;
  const balanceDue = Math.round((data.total - data.paidAmount) * 100) / 100;

  return (
    <Document title={`Invoice ${data.id}`}>
      <Page size="A4" style={styles.page}>
        {/* Header */}
        <View style={styles.header}>
          <View>
            <Text style={styles.companyName}>{data.company.name}</Text>
            {data.company.gstNumber ? (
              <Text style={styles.companyMeta}>GST/HST: {data.company.gstNumber}</Text>
            ) : null}
          </View>
          <View>
            <Text style={styles.invoiceId}>{data.id}</Text>
            <Text style={[styles.status, { color: statusColor }]}>{statusLabel}</Text>
          </View>
        </View>

        {/* Bill To */}
        <View style={styles.billToBox}>
          <Text style={styles.billToLabel}>Bill To:</Text>
          <Text style={styles.billToName}>{data.customer.companyName || data.customer.name}</Text>
          {data.customer.companyName ? (
            <Text style={styles.billToMeta}>{data.customer.name}</Text>
          ) : null}
          {data.customer.address ? <Text style={styles.billToMeta}>{data.customer.address}</Text> : null}
          {data.customer.email ? <Text style={styles.billToMeta}>{data.customer.email}</Text> : null}
        </View>

        {/* Dates */}
        <View style={styles.datesRow}>
          <Text>
            <Text style={styles.dateLabel}>Issue Date: </Text>
            <Text style={styles.dateValue}>{formatDate(data.issueDate)}</Text>
          </Text>
          <Text>
            <Text style={styles.dateLabel}>Due Date: </Text>
            <Text style={styles.dateValue}>{formatDate(data.dueDate)}</Text>
          </Text>
          {data.terms ? (
            <Text>
              <Text style={styles.dateLabel}>Terms: </Text>
              <Text style={styles.dateValue}>{data.terms}</Text>
            </Text>
          ) : null}
        </View>

        {/* Line items */}
        <View style={styles.tableHeader}>
          <Text style={[styles.th, styles.colDesc]}>Description</Text>
          <Text style={[styles.th, styles.colQty]}>Qty</Text>
          <Text style={[styles.th, styles.colRate]}>Rate</Text>
          <Text style={[styles.th, styles.colAmount]}>Amount</Text>
        </View>
        {data.lines.map((line, i) => (
          <View key={i} style={styles.row}>
            <View style={styles.colDesc}>
              <Text style={styles.lineDesc}>{line.description}</Text>
              {line.taxNote ? <Text style={styles.lineTaxNote}>{line.taxNote}</Text> : null}
            </View>
            <Text style={[styles.num, styles.colQty]}>{line.quantity}</Text>
            <Text style={[styles.num, styles.colRate]}>{money(line.rate)}</Text>
            <Text style={[styles.numStrong, styles.colAmount]}>{money(line.amount)}</Text>
          </View>
        ))}

        {/* Totals */}
        <View style={styles.totals}>
          <View style={styles.totalRow}>
            <Text style={styles.totalLabel}>Subtotal</Text>
            <Text style={styles.totalValue}>{money(data.subtotal)}</Text>
          </View>
          {data.taxBreakdown.length > 0
            ? data.taxBreakdown.map((row) => (
                <View key={row.label} style={styles.totalRow}>
                  <Text style={[styles.totalLabel, { color: MUTED }]}>{row.label}</Text>
                  <Text style={styles.totalValue}>{money(row.amount)}</Text>
                </View>
              ))
            : data.taxAmount > 0
              ? (
                <View style={styles.totalRow}>
                  <Text style={[styles.totalLabel, { color: MUTED }]}>Tax</Text>
                  <Text style={styles.totalValue}>{money(data.taxAmount)}</Text>
                </View>
              )
              : null}
          <View style={styles.grandRow}>
            <Text style={styles.grandLabel}>Total ({data.currency})</Text>
            <Text style={styles.grandValue}>{money(data.total)}</Text>
          </View>
          {data.paidAmount > 0 ? (
            <>
              <View style={styles.totalRow}>
                <Text style={styles.paidLabel}>Paid</Text>
                <Text style={styles.paidValue}>{money(data.paidAmount)}</Text>
              </View>
              {balanceDue > 0 ? (
                <View style={styles.totalRow}>
                  <Text style={styles.totalLabel}>Balance Due</Text>
                  <Text style={styles.totalValue}>{money(balanceDue)}</Text>
                </View>
              ) : null}
            </>
          ) : null}
        </View>

        {data.notes ? <Text style={styles.notes}>{data.notes}</Text> : null}

        <Text style={styles.footer}>
          Invoice {data.id} · {data.company.name}
        </Text>
      </Page>
    </Document>
  );
}

/**
 * Map a Prisma invoice (with company, customer, and lineItems incl.
 * taxSnapshot → components + taxCodeVersion → taxCode) into PDF data.
 * Mirrors the public pay page: snapshot lines price at their net amount and
 * the tax rows aggregate the snapshot components by type.
 */
export function buildInvoicePdfData(invoice: any): InvoicePdfData {
  const taxBreakdown = new Map<string, number>();
  for (const line of invoice.lineItems ?? []) {
    for (const component of line.taxSnapshot?.components ?? []) {
      const label = String(component.type).toUpperCase();
      taxBreakdown.set(label, (taxBreakdown.get(label) ?? 0) + Number(component.taxAmount));
    }
  }

  return {
    id: invoice.id,
    status: invoice.status,
    currency: invoice.currency ?? 'CAD',
    issueDate: new Date(invoice.issueDate),
    dueDate: new Date(invoice.dueDate),
    terms: invoice.terms ?? null,
    notes: invoice.notes ?? null,
    company: {
      name: invoice.company?.name ?? 'Company',
      gstNumber: invoice.company?.gstNumber ?? null,
    },
    customer: {
      name: invoice.customer?.name ?? '',
      companyName: invoice.customer?.companyName ?? null,
      email: invoice.customer?.email ?? null,
      address: invoice.customer?.address ?? null,
    },
    lines: (invoice.lineItems ?? []).map((li: any) => {
      const qty = Number(li.quantity || 1);
      const snapshot = li.taxSnapshot ?? null;
      return {
        description: li.description,
        quantity: qty,
        rate: snapshot ? Number(snapshot.netAmount) / qty : Number(li.unitPrice || 0),
        amount: Number(snapshot?.netAmount ?? li.amount),
        taxNote: snapshot
          ? `${snapshot.taxCodeVersion.taxCode.code}: ${snapshot.components
              .map((c: any) => `${String(c.type).toUpperCase()} ${Number(c.rate)}%`)
              .join(' + ')}`
          : null,
      };
    }),
    subtotal: Number(invoice.subtotal || 0),
    taxBreakdown: Array.from(taxBreakdown.entries()).map(([label, amount]) => ({ label, amount })),
    taxAmount: Number(invoice.taxAmount || 0),
    total: Number(invoice.total || 0),
    paidAmount: Number(invoice.paidAmount || 0),
  };
}

export async function renderInvoicePdf(data: InvoicePdfData): Promise<Buffer> {
  return renderToBuffer(<InvoicePdfDocument data={data} />);
}
