/**
 * PDF → CSV conversion for bank statements.
 *
 * The import wizard already reads text-based PDF statements server-side
 * (unpdf / pdf.js geometry parser in import-parser.ts) into raw rows.
 * This pure module turns those raw rows — using the column mapping the
 * user confirmed in the wizard's Map step — into a clean, normalized CSV
 * (Date, Description, Amount, Balance) that a small-business owner can
 * download, open in Excel, keep for their records, or re-import anywhere.
 *
 * Amounts are signed (money out negative, money in positive) and dates
 * are ISO (YYYY-MM-DD), so the downloaded CSV re-imports into LedgerPro
 * with zero mapping. Rows that cannot be read (bad date, no description,
 * $0 amount) are reported as skipped with a plain reason — never
 * silently dropped or written as $0.
 */

export interface StatementCsvRow {
  date: string; // YYYY-MM-DD
  description: string;
  amount: number; // signed
  balance: number | null;
  memo: string;
  reference: string;
}

export interface SkippedRow {
  rowIndex: number; // 0-based, as in the source file
  reason: string;
}

export interface StatementCsvResult {
  csv: string;
  rows: StatementCsvRow[];
  skipped: SkippedRow[];
  totals: { moneyIn: number; moneyOut: number; net: number };
  headers: string[];
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

export function parseStatementMoney(value: string | null | undefined): number {
  if (!value) return 0;
  const cleaned = value.replace(/[$,\s]/g, '').replace(/^\((.*)\)$/, '-$1');
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : 0;
}

/** Mirror of import-service parseDateWithFormat (kept pure for the client). */
export function parseStatementDate(value: string, format: string): string | null {
  const v = value.trim();
  if (!v) return null;

  let year: number, month: number, day: number;
  const compact8 = v.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (compact8 && (format === 'YYYYMMDD' || format === 'YYYY_MM_DD')) {
    year = Number(compact8[1]);
    month = Number(compact8[2]);
    day = Number(compact8[3]);
  } else {
    const digits = v.match(/\d+/g) ?? [];
    if (digits.length < 3) return null;

    switch (format) {
      case 'MDY':
      case 'MM_DD_YYYY':
        month = Number(digits[0]); day = Number(digits[1]); year = Number(digits[2]);
        break;
      case 'DD_MM_YYYY':
        day = Number(digits[0]); month = Number(digits[1]); year = Number(digits[2]);
        break;
      case 'YYYYMMDD':
      case 'YYYY_MM_DD':
      default:
        year = Number(digits[0]); month = Number(digits[1]); day = Number(digits[2]);
        break;
    }
  }
  if (year < 100) year += 2000;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${year}-${pad(month)}-${pad(day)}`;
}

/** Escape one CSV cell. Text cells that Excel would run as a formula are
 *  neutralized with a leading apostrophe (statement text is untrusted). */
export function escapeCsvCell(value: string): string {
  let v = value;
  if (/^[=+@\t\r]/.test(v) || (/^-/.test(v) && !/^-\d/.test(v))) v = `'${v}`;
  if (/[",\n\r]/.test(v)) v = `"${v.replace(/"/g, '""')}"`;
  return v;
}

export function normalizeStatementRows(input: {
  rows: { raw: Record<string, string> }[];
  map: Record<string, string>;
  dateFormat: string;
  amountMode: 'signed' | 'debit_credit';
}): { rows: StatementCsvRow[]; skipped: SkippedRow[] } {
  const fields = Object.values(input.map);
  if (!fields.includes('date') || !fields.includes('description')) {
    throw new Error('Map a Date column and a Description column first, then download the CSV.');
  }
  const hasAmount =
    fields.includes('amount_signed') || fields.includes('amount_debit') || fields.includes('amount_credit');
  if (!hasAmount) {
    throw new Error('Map an Amount column (or Money out / Money in) first, then download the CSV.');
  }

  const rows: StatementCsvRow[] = [];
  const skipped: SkippedRow[] = [];

  input.rows.forEach((row, rowIndex) => {
    const get = (field: string): string | null => {
      for (const [col, f] of Object.entries(input.map)) {
        if (f === field && row.raw[col] !== undefined) return row.raw[col];
      }
      return null;
    };

    const dateStr = get('date');
    const date = dateStr ? parseStatementDate(dateStr, input.dateFormat) : null;
    if (!date) {
      skipped.push({ rowIndex, reason: `date "${dateStr ?? ''}" could not be read` });
      return;
    }
    const description = (get('description') ?? '').trim();
    if (!description) {
      skipped.push({ rowIndex, reason: 'no description' });
      return;
    }
    const amount =
      input.amountMode === 'debit_credit'
        ? round2(parseStatementMoney(get('amount_credit')) - parseStatementMoney(get('amount_debit')))
        : round2(parseStatementMoney(get('amount_signed')));
    if (amount === 0) {
      skipped.push({ rowIndex, reason: 'amount is $0 — check the amount column mapping' });
      return;
    }
    const balanceRaw = get('statement_balance');
    rows.push({
      date,
      description,
      amount,
      balance: balanceRaw ? round2(parseStatementMoney(balanceRaw)) : null,
      memo: (get('memo') ?? '').trim(),
      reference: (get('reference') ?? '').trim(),
    });
  });

  return { rows, skipped };
}

export function buildStatementCsv(input: {
  rows: { raw: Record<string, string> }[];
  map: Record<string, string>;
  dateFormat: string;
  amountMode: 'signed' | 'debit_credit';
}): StatementCsvResult {
  const { rows, skipped } = normalizeStatementRows(input);
  if (rows.length === 0) {
    throw new Error('No readable transactions to put in the CSV — check the column mapping above.');
  }
  const fields = Object.values(input.map);
  const headers = ['Date', 'Description', 'Amount', 'Balance'];
  if (fields.includes('memo')) headers.push('Memo');
  if (fields.includes('reference')) headers.push('Reference');

  const lines = [headers.join(',')];
  let moneyIn = 0;
  let moneyOut = 0;
  for (const r of rows) {
    if (r.amount > 0) moneyIn = round2(moneyIn + r.amount);
    else moneyOut = round2(moneyOut + r.amount);
    const cells = [
      r.date,
      escapeCsvCell(r.description),
      r.amount.toFixed(2),
      r.balance === null ? '' : r.balance.toFixed(2),
    ];
    if (headers.includes('Memo')) cells.push(escapeCsvCell(r.memo));
    if (headers.includes('Reference')) cells.push(escapeCsvCell(r.reference));
    lines.push(cells.join(','));
  }

  return {
    csv: lines.join('\r\n') + '\r\n',
    rows,
    skipped,
    totals: { moneyIn, moneyOut, net: round2(moneyIn + moneyOut) },
    headers,
  };
}

/** "RBC Nov 2026.pdf" → "RBC Nov 2026.csv"; several PDFs → one merged name. */
export function statementCsvFileName(fileNames: string[]): string {
  const clean = (name: string) =>
    name.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]/g, '-').trim() || 'statement';
  if (fileNames.length === 0) return 'statement.csv';
  if (fileNames.length === 1) return `${clean(fileNames[0])}.csv`;
  return `${clean(fileNames[0])}-and-${fileNames.length - 1}-more.csv`;
}
