import * as fs from 'fs';
import { parseCSV, parseOFX, parsePDF } from '@/lib/import-parser';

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
  it('extracts rows from a real RBC PDF statement', async () => {
    const p = '/home/hatch/workspace/goals/khuram-tauheed-client-onboarding/files/bank-2024/Chequing Statement-6915 2024-12-24.pdf';
    if (!fs.existsSync(p)) return;
    const r = await parsePDF(fs.readFileSync(p), 'rbc.pdf');
    expect(r.fileType).toBe('pdf');
    expect(r.rows.length).toBeGreaterThan(0);
  }, 30000);
});
