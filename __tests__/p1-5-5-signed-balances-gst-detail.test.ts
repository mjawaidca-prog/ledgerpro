/**
 * P1.5-5 regression tests:
 * 1. Signed money formatting across negative assets (overdraft bank), negative liabilities
 *    (overpaid credit card / loan), COA section headers & rows, Dashboard bank cards, and GL opening balance.
 * 2. GST detail signed tie-out (GST collected +, direct debit/ITC reduction −, net matches Line 103),
 *    derived taxable base from sibling income/expense lines, ITC > collected refund (negative Line 109),
 *    and $0 GST lines with sales (uncoded-tax warning emptyReason) + empty company ($0 sales & $0 GST).
 */
import fs from 'node:fs';
import path from 'node:path';
import { moneySigned } from '@/lib/money';
import { computeGstHstReturn } from '@/lib/tax/gst-return';
import { buildGstWorksheet } from '@/lib/tax/gst-worksheet';

describe('P1.5-5: Consistent signed currency presentation across COA, Dashboard & Banking', () => {
  it('preserves minus sign for negative asset (bank overdraft) and negative liability', () => {
    expect(moneySigned(-7808.17)).toBe('−$7,808.17');
    expect(moneySigned(-59194.75)).toBe('−$59,194.75');
    expect(moneySigned(20721.38)).toBe('$20,721.38');
    expect(moneySigned(0)).toBe('$0.00');
  });

  it('uses moneySigned (never unsigned money) for COA section totals, parent rows, child rows, and Dashboard bank cards', () => {
    const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

    const coa = read('src/app/chart-of-accounts/page.tsx');
    expect(coa).toContain('{moneySigned(typeTotal)}');
    expect(coa).toContain('{moneySigned(Number(parent.balance))}');
    expect(coa).toContain('{moneySigned(Number(child.balance))}');
    expect(coa).not.toContain('{money(typeTotal)}');
    expect(coa).not.toContain('{money(Number(parent.balance))}');
    expect(coa).not.toContain('{money(Number(child.balance))}');

    const dash = read('src/app/dashboard/page.tsx');
    expect(dash).toContain('{moneySigned(acct.balance)}');
    expect(dash).not.toContain('{money(acct.balance)}');
  });
});

describe('P1.5-5: GST detail signed tie-out, derived taxable base, refund & $0 empty-state explanation', () => {
  it('signs direct debit/ITC reduction on 2300 as negative so drillItems sum cleanly to Line 103 net total', () => {
    const result = computeGstHstReturn({
      outputAccountCode: '2300',
      recoverableAccountCode: '2310',
      lines: [
        { id: 'l1', entryId: 'je-sale', date: '2026-01-15', accountCode: '4000', accountType: 'income', description: 'Sales', debit: 0, credit: 171595 },
        { id: 'l2', entryId: 'je-sale', date: '2026-01-15', accountCode: '2300', accountType: 'liability', description: 'GST collected', debit: 0, credit: 8579.75 },
        { id: 'l3', entryId: 'je-itc', date: '2026-02-10', accountCode: '2300', accountType: 'liability', description: 'ITC posted to 2300', debit: 3600.7, credit: 0 },
      ],
    });

    const ws = buildGstWorksheet({
      result,
      periodStart: '2025-10-01',
      periodEnd: '2026-09-30',
      registration: { registrationNumber: '123456789RT0001', filingFrequency: 'annual', province: 'AB' },
      filed: null,
      accountNames: { '2300': 'GST/HST Payable', '2310': 'GST/HST Recoverable — ITC', '4000': 'Sales' },
      control: {
        output: { accountCode: '2300', opening: 0, closingPerGl: 4979.05 },
        recoverable: { accountCode: '2310', opening: 0, closingPerGl: 0 },
      },
      engineDetail: null,
      glTaxableBaseByEntryId: { 'je-sale': 171595, 'je-itc': 72014 },
    });

    const check103 = ws.reconciliations.find((c) => c.id === 'output-vs-tax-engine')!;
    expect(check103.drillItems).toHaveLength(2);
    expect(check103.drillItems![0].taxAmount).toBe(8579.75);
    expect(check103.drillItems![0].taxableBase).toBe(171595);
    expect(check103.drillItems![1].taxAmount).toBe(-3600.7);
    expect(check103.drillItems![1].taxableBase).toBe(72014);
    expect(check103.drillItems![1].reason).toMatch(/reduces Line 103 net total/i);

    const signedSum = Math.round(check103.drillItems!.reduce((s, d) => s + d.taxAmount, 0) * 100) / 100;
    expect(signedSum).toBe(4979.05);
    expect(signedSum).toBe(result.lines['103']);

    // Line 106 is $0.00 -> must expose explicit emptyReason explaining why $0 despite Line 101 sales
    const check106 = ws.reconciliations.find((c) => c.id === 'itc-vs-tax-engine')!;
    expect(check106.drillItems).toHaveLength(0);
    expect(check106.emptyReason).toMatch(/0 postings to GL 2310.*Line 101 sales/i);
  });

  it('handles GST refund (ITC > GST collected -> negative Line 109) and empty company ($0 sales & $0 GST)', () => {
    const refundResult = computeGstHstReturn({
      outputAccountCode: '2300',
      recoverableAccountCode: '2310',
      lines: [
        { id: 'r1', entryId: 'je1', date: '2026-05-01', accountCode: '2300', accountType: 'liability', description: 'GST on sales', debit: 0, credit: 200 },
        { id: 'r2', entryId: 'je2', date: '2026-05-02', accountCode: '2310', accountType: 'asset', description: 'GST ITC on equipment', debit: 750, credit: 0 },
      ],
    });
    expect(refundResult.lines['109']).toBe(-550);
    expect(refundResult.lines['114']).toBe(550);
    expect(refundResult.lines['115']).toBe(0);
    expect(moneySigned(refundResult.lines['109'])).toBe('−$550.00');

    const emptyResult = computeGstHstReturn({
      outputAccountCode: '2300',
      recoverableAccountCode: '2310',
      lines: [],
    });
    const emptyWs = buildGstWorksheet({
      result: emptyResult,
      periodStart: '2027-01-01',
      periodEnd: '2027-12-31',
      registration: null,
      filed: null,
      accountNames: { '2300': 'GST/HST Payable', '2310': 'GST/HST Recoverable — ITC' },
      control: {
        output: { accountCode: '2300', opening: 0, closingPerGl: 0 },
        recoverable: { accountCode: '2310', opening: 0, closingPerGl: 0 },
      },
      engineDetail: null,
    });
    const empty103 = emptyWs.reconciliations.find((c) => c.id === 'output-vs-tax-engine')!;
    expect(empty103.emptyReason).toMatch(/Line 103 is \$0\.00/);
  });

  it('uses moneySigned and renders Net tie-out footer + Why $0.00 detail on /reports/gst-hst-return', () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), 'src/app/reports/gst-hst-return/page.tsx'),
      'utf8',
    );
    expect(src).toContain('moneySigned(Number(item.taxAmount) || 0)');
    expect(src).toContain('Net tie-out total');
    expect(src).toContain('Why $0.00? (Show detail)');
  });
});
