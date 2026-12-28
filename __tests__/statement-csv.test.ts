import Papa from 'papaparse';
import {
  buildStatementCsv,
  escapeCsvCell,
  statementCsvFileName,
} from '@/lib/banking/statement-csv';
import { suggestColumnMap } from '@/lib/banking/suggest-map';

// Raw rows exactly as the PDF geometry parser emits them for an
// RBC-style statement (Amount_1 = debits, Amount_2 = credits,
// Amount_3 = balance), mapped as the wizard auto-suggests.
const pdfRows = [
  { raw: { Date: '2026-11-03', Description: 'TSG DEPOSIT', Amount_1: '', Amount_2: '10440.00', Amount_3: '150000.00' } },
  { raw: { Date: '2026-11-16', Description: 'TELUS, "MOBILITY"', Amount_1: '203.76', Amount_2: '', Amount_3: '149796.24' } },
  { raw: { Date: '2026-11-20', Description: 'Monthly fee', Amount_1: '6.00', Amount_2: '', Amount_3: '149790.24' } },
];
const pdfMap = {
  Date: 'date',
  Description: 'description',
  Amount_1: 'amount_debit',
  Amount_2: 'amount_credit',
  Amount_3: 'statement_balance',
};

describe('buildStatementCsv (PDF → CSV tool)', () => {
  it('converts debit/credit PDF rows to signed normalized CSV', () => {
    const out = buildStatementCsv({ rows: pdfRows, map: pdfMap, dateFormat: 'YYYY_MM_DD', amountMode: 'debit_credit' });
    expect(out.headers).toEqual(['Date', 'Description', 'Amount', 'Balance']);
    expect(out.rows).toHaveLength(3);
    expect(out.skipped).toEqual([]);
    expect(out.totals).toEqual({ moneyIn: 10440, moneyOut: -209.76, net: 10230.24 });
    expect(out.csv).toContain('2026-11-03,TSG DEPOSIT,10440.00,150000.00');
    expect(out.csv).toContain('2026-11-16,"TELUS, ""MOBILITY""",-203.76,149796.24');
  });

  it('downloaded CSV re-imports with zero mapping (headers auto-recognised)', () => {
    const out = buildStatementCsv({ rows: pdfRows, map: pdfMap, dateFormat: 'YYYY_MM_DD', amountMode: 'debit_credit' });
    const parsed = Papa.parse<Record<string, string>>(out.csv, { header: true, skipEmptyLines: true });
    expect(parsed.errors).toEqual([]);
    expect(parsed.data).toHaveLength(3);
    expect(parsed.data[1]).toMatchObject({ Date: '2026-11-16', Description: 'TELUS, "MOBILITY"', Amount: '-203.76' });
    expect(suggestColumnMap(out.headers, 'csv')).toEqual({
      Date: 'date', Description: 'description', Amount: 'amount_signed', Balance: 'statement_balance',
    });
  });

  it('handles signed amounts, $/comma/parentheses money, and MDY dates', () => {
    const out = buildStatementCsv({
      rows: [
        { raw: { D: '11/3/2026', T: 'Deposit', A: '$1,234.50', B: '' } },
        { raw: { D: '11/4/2026', T: 'Rent', A: '(900.00)', B: '334.50' } },
      ],
      map: { D: 'date', T: 'description', A: 'amount_signed', B: 'statement_balance' },
      dateFormat: 'MDY',
      amountMode: 'signed',
    });
    expect(out.rows.map((r) => [r.date, r.amount, r.balance])).toEqual([
      ['2026-11-03', 1234.5, null],
      ['2026-11-04', -900, 334.5],
    ]);
    expect(out.csv).toContain('2026-11-03,Deposit,1234.50,');
  });

  it('reports unreadable rows as skipped instead of writing $0', () => {
    const out = buildStatementCsv({
      rows: [
        ...pdfRows,
        { raw: { Date: 'not-a-date', Description: 'Garbled', Amount_1: '10.00', Amount_2: '', Amount_3: '' } },
        { raw: { Date: '2026-11-21', Description: 'Zero row', Amount_1: '', Amount_2: '', Amount_3: '' } },
      ],
      map: pdfMap,
      dateFormat: 'YYYY_MM_DD',
      amountMode: 'debit_credit',
    });
    expect(out.rows).toHaveLength(3);
    expect(out.skipped.map((s) => s.rowIndex)).toEqual([3, 4]);
    expect(out.csv).not.toContain('Zero row');
    expect(out.csv).not.toContain('Garbled');
  });

  it('refuses with a plain message when mapping is incomplete or nothing readable', () => {
    expect(() =>
      buildStatementCsv({ rows: pdfRows, map: { Date: 'date' }, dateFormat: 'YYYY_MM_DD', amountMode: 'signed' })
    ).toThrow(/Map a Date column and a Description column/);
    expect(() =>
      buildStatementCsv({
        rows: [{ raw: { Date: '2026-11-03', Description: 'x', Amount_1: '', Amount_2: '', Amount_3: '' } }],
        map: pdfMap, dateFormat: 'YYYY_MM_DD', amountMode: 'debit_credit',
      })
    ).toThrow(/No readable transactions/);
  });

  it('neutralizes spreadsheet formula injection in statement text', () => {
    expect(escapeCsvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"');
    expect(escapeCsvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(escapeCsvCell('-203.76')).toBe('-203.76');
    expect(escapeCsvCell('plain')).toBe('plain');
  });

  it('names the download after the PDF, merged name for several', () => {
    expect(statementCsvFileName(['RBC Nov 2026.pdf'])).toBe('RBC Nov 2026.csv');
    expect(statementCsvFileName(['jan.pdf', 'feb.pdf', 'mar.pdf'])).toBe('jan-and-2-more.csv');
    expect(statementCsvFileName([])).toBe('statement.csv');
  });
});
