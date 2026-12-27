import * as fs from 'fs';
import { parseCSV, parseOFX, rowsFromPdfItems } from '@/lib/import-parser';
import { suggestColumnMap, inferAmountMode } from '@/lib/banking/suggest-map';

describe('import parsers (PapaParse / ofx-js / pdf.js via unpdf)', () => {
  it('parses debit/credit CSV with quoted commas', () => {
    const r = parseCSV('Date,Description,Debit,Credit,Balance\n2026-01-02,"Fee, monthly",6,,167959.71\n2026-01-09,Deposit,,4873.05,172485.76');
    expect(r.headers).toEqual(['Date','Description','Debit','Credit','Balance']);
    expect(r.rows).toHaveLength(2);
    expect(r.rows[0].raw.Description).toBe('Fee, monthly');
    expect(r.rows[1].raw.Credit).toBe('4873.05');
  });
  it('parses semicolon CSV', () => {
    const r = parseCSV('Date;Description;Amount\n2026-01-02;Fee;-6.00');
    expect(r.rows[0].raw.Amount).toBe('-6.00');
  });
  it('parses OFX with FITID', () => {
    const ofx = '<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>' +
      '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260102<TRNAMT>-6.00<NAME>Monthly fee<FITID>123</STMTTRN>' +
      '<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260109<TRNAMT>4873.05<NAME>Deposit<FITID>124</STMTTRN>' +
      '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>';
    const r = parseOFX(ofx);
    expect(r.rows).toHaveLength(2);
    expect(r.rows[0].amount).toBe(-6);
    expect(r.rows[0].raw.FITID).toBe('123');
    expect(r.rows[1].date).toBe('2026-01-09');
  });
  it('parses Spartans 129-row signed CSV', () => {
    const p = '/home/hatch/workspace/goals/khuram-tauheed-client-onboarding/files/Spartans-2026-Import-Signed.csv';
    if (!fs.existsSync(p)) return;
    const r = parseCSV(fs.readFileSync(p, 'utf8'));
    expect(r.rows).toHaveLength(129);
    const sum = r.rows.reduce((a, row) => a + Number(row.raw.Amount || 0), 0);
    expect(Math.round(sum * 100) / 100).toBe(-23654.02);
  });
  it('auto-maps signed and debit/credit headers', () => {
    expect(suggestColumnMap(['Date','Description','Amount','Balance'])).toEqual(
      { Date:'date', Description:'description', Amount:'amount_signed', Balance:'statement_balance' });
    const dc = suggestColumnMap(['Date','Description','Debit','Credit','Balance']);
    expect(dc.Debit).toBe('amount_debit'); expect(dc.Credit).toBe('amount_credit');
    expect(inferAmountMode(dc)).toBe('debit_credit');
  });
  it('extracts RBC-style PDF rows by column geometry (25 Nov, debit/credit/balance)', () => {
    const item = (x:number,y:number,str:string)=>({x,y,str});
    const rows = rowsFromPdfItems([[
      item(370,664,'November 22, 2024 to December 24, 2024'),
      item(45,322,'Date'), item(90,322,'Description'),
      item(316,322,'Cheques & Debits ($)'), item(418,322,'Deposits & Credits ($)'), item(555,322,'Balance ($)'),
      item(45,293,'25 Nov'), item(90,293,'Misc Payment'), item(457,293,'4,934.74'),
      item(90,279,'Bill Payment'), item(366,279,'49.30'), item(552,279,'87,645.42'),
      item(45,164,'13 Dec'), item(90,164,'Payroll Deposit'), item(457,164,'4,435.20'), item(552,164,'95,543.78'),
    ]]);
    expect(rows).toHaveLength(3);
    expect(rows[0].date).toBe('2024-11-25');
    expect(rows[0].raw.Amount_2).toBe('4934.74');
    expect(rows[1].date).toBe('2024-11-25');
    expect(rows[1].raw.Amount_1).toBe('49.30');
    expect(rows[2].amount).toBe(4435.20);
  });
});
