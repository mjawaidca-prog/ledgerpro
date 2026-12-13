/**
 * Regression (Dec 13, 2026): opening an account ledger from Trial Balance
 * showed H1 "General Ledger" with the account buried at the end of the
 * muted subline — and print dropped it entirely (print header renders
 * statementName, not subtitle). The account code + name now live in the
 * heading itself, and the GL CSV carries them on every row.
 */

// ── DOM stubs (jest runs in node env) ──
const clickedLinks: any[] = [];
const blobs: Blob[] = [];
const RealBlob = global.Blob;
class CapturedBlob extends RealBlob {
  constructor(parts?: any, opts?: any) { super(parts, opts); blobs.push(this); }
}
(global as any).Blob = CapturedBlob;
(global as any).URL.createObjectURL = jest.fn(() => 'blob:mock');
(global as any).URL.revokeObjectURL = jest.fn();
(global as any).document = {
  createElement: jest.fn(() => {
    const link: any = { href: '', download: '', click: jest.fn(() => clickedLinks.push(link)) };
    return link;
  }),
  body: { appendChild: jest.fn(), removeChild: jest.fn() },
};

import { generalLedgerTitle } from '@/lib/reporting';
import { exportGL } from '@/lib/export';

beforeEach(() => { clickedLinks.length = 0; blobs.length = 0; });

describe('generalLedgerTitle', () => {
  it('puts code + name in the heading for a single account', () => {
    expect(generalLedgerTitle({ code: '1010', name: 'Business Checking' }))
      .toBe('General Ledger — 1010 Business Checking');
  });

  it('falls back to URL code/name when API account is missing', () => {
    expect(generalLedgerTitle(null, '1010', 'Business Checking'))
      .toBe('General Ledger — 1010 Business Checking');
    expect(generalLedgerTitle(undefined, '1010', ''))
      .toBe('General Ledger — 1010');
  });

  it('stays plain for the all-accounts view', () => {
    expect(generalLedgerTitle(null)).toBe('General Ledger');
    expect(generalLedgerTitle(null, '', '')).toBe('General Ledger');
  });
});

describe('exportGL account identity', () => {
  it('writes account code + name columns into the CSV', async () => {
    exportGL({
      account: { code: '1010', name: 'Business Checking', type: 'asset' },
      rows: [{
        date: '2026-09-28', description: 'Deposit', sourceType: 'payment',
        sourceId: null, debit: 100, credit: 0, balance: 100, glAccountCode: '1010',
      }],
    });
    const csv = await blobs[blobs.length - 1].text();
    expect(csv.split('\n')[0]).toContain('Account Code,Account,Date');
    expect(csv).toContain('"1010","Business Checking"');
    expect(clickedLinks[0].download).toBe('general-ledger-1010.csv');
  });
});
