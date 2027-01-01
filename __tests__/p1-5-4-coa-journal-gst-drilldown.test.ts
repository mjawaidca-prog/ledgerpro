/**
 * P1.5-4 regression tests:
 * 1. COA section headers & summary cards both display consistent `total (top-level, sub)` labels.
 * 2. Journal date filters have explicit From/To labels and Export CSV stays visible (disabled when empty).
 * 3. GST Line 103/106 reconciliation checks expose underlying document & GL drill-down items
 *    with tax code, taxable base, GST/ITC, status (included / gl_only / excluded), and reason.
 */
import fs from 'node:fs';
import path from 'node:path';
import { computeGstHstReturn } from '@/lib/tax/gst-return';
import { buildGstWorksheet } from '@/lib/tax/gst-worksheet';

describe('P1.5-4: GST Line 103 / 106 document & GL drill-down', () => {
  it('populates gl_only drillItems when GL control postings exist without document tax snapshots (REVIEW state)', () => {
    const result = computeGstHstReturn({
      outputAccountCode: '2300',
      recoverableAccountCode: '2310',
      lines: [
        { id: 'l1', entryId: 'je1', date: '2026-03-10', accountCode: '4000', accountType: 'income', description: 'Consulting revenue', debit: 0, credit: 10000 },
        { id: 'l2', entryId: 'je1', date: '2026-03-10', accountCode: '2300', accountType: 'liability', description: 'GST collected on sales', debit: 0, credit: 500 },
        { id: 'l3', entryId: 'je2', date: '2026-03-15', accountCode: '2310', accountType: 'asset', description: 'GST ITC on supplies', debit: 125, credit: 0 },
      ],
    });

    const ws = buildGstWorksheet({
      result,
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      registration: { registrationNumber: '123456789RT0001', filingFrequency: 'annual', province: 'AB' },
      filed: null,
      accountNames: { '2300': 'GST/HST Payable', '2310': 'GST/HST Recoverable — ITC', '4000': 'Product Sales' },
      control: {
        output: { accountCode: '2300', opening: 0, closingPerGl: 500 },
        recoverable: { accountCode: '2310', opening: 0, closingPerGl: 125 },
      },
      engineDetail: null,
    });

    const check103 = ws.reconciliations.find((c) => c.id === 'output-vs-tax-engine')!;
    const check106 = ws.reconciliations.find((c) => c.id === 'itc-vs-tax-engine')!;
    expect(check103.status).toBe('warn');
    expect(check103.drillItems).toHaveLength(1);
    expect(check103.drillItems![0].status).toBe('gl_only');
    expect(check103.drillItems![0].taxAmount).toBe(500);
    expect(check103.drillItems![0].reason).toMatch(/without a tax-engine document snapshot/i);

    expect(check106.status).toBe('warn');
    expect(check106.drillItems).toHaveLength(1);
    expect(check106.drillItems![0].status).toBe('gl_only');
    expect(check106.drillItems![0].taxAmount).toBe(125);
  });

  it('includes both included and excluded tax-engine document snapshots with tax code & taxable base', () => {
    const result = computeGstHstReturn({
      outputAccountCode: '2300',
      recoverableAccountCode: '2310',
      lines: [
        { id: 'l1', entryId: 'je1', date: '2026-04-01', accountCode: '2300', accountType: 'liability', description: 'HST 13% Invoice #101', debit: 0, credit: 130 },
      ],
    });

    const ws = buildGstWorksheet({
      result,
      periodStart: '2026-04-01',
      periodEnd: '2026-06-30',
      registration: { registrationNumber: '987654321RT0001', filingFrequency: 'quarterly', province: 'ON' },
      filed: null,
      accountNames: { '2300': 'GST/HST Payable', '2310': 'GST/HST Recoverable — ITC' },
      control: {
        output: { accountCode: '2300', opening: 0, closingPerGl: 130 },
        recoverable: { accountCode: '2310', opening: 0, closingPerGl: 0 },
      },
      engineDetail: {
        outputTax: 130,
        recoverableTax: 0,
        snapshotCount: 1,
        documents: [
          {
            id: 'snap-1',
            date: '2026-04-01',
            direction: 'sale',
            source: 'Invoice line (000101)',
            taxCode: 'HST13',
            treatment: 'taxable',
            taxableBase: 1000,
            taxAmount: 130,
            included: true,
            reason: 'Included — CRA GST/HST document tax snapshot',
          },
          {
            id: 'snap-2',
            date: '2026-04-05',
            direction: 'sale',
            source: 'Invoice line (000102)',
            taxCode: 'EXEMPT',
            treatment: 'exempt',
            taxableBase: 500,
            taxAmount: 0,
            included: false,
            reason: 'Excluded — exempt',
          },
        ],
      },
    });

    const check103 = ws.reconciliations.find((c) => c.id === 'output-vs-tax-engine')!;
    expect(check103.status).toBe('pass');
    expect(check103.drillItems).toHaveLength(2);
    expect(check103.drillItems![0]).toMatchObject({ taxCode: 'HST13', taxableBase: 1000, taxAmount: 130, status: 'included' });
    expect(check103.drillItems![1]).toMatchObject({ taxCode: 'EXEMPT', taxableBase: 500, taxAmount: 0, status: 'excluded' });
  });
});

describe('P1.5-4: COA section header labels & Journal date filter / Export CSV contracts', () => {
  const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

  it('uses consistent total (top-level, sub) label on COA summary cards and section headers', () => {
    const src = read('src/app/chart-of-accounts/page.tsx');
    expect(src).toContain('top-level, ${subCount} sub');
    expect(src).toContain('top-level, ${sectionSubCount} sub');
  });

  it('renders visible From/To labels and keeps Export CSV visible (disabled when empty) on /journal', () => {
    const src = read('src/app/journal/page.tsx');
    expect(src).toContain('<span>From</span>');
    expect(src).toContain('<span>To</span>');
    expect(src).toContain('disabled={entries.length === 0}');
    expect(src).toContain('No matching journal entries to export');
  });

  it('renders expandable document & GL drill-down table on /reports/gst-hst-return', () => {
    const src = read('src/app/reports/gst-hst-return/page.tsx');
    expect(src).toContain('Show document & GL detail');
    expect(src).toContain('Taxable Base');
    expect(src).toContain('GST / ITC');
  });
});
