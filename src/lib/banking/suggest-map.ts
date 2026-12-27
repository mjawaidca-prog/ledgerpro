/** Auto-suggest column mapping from file headers (no preset needed). */
export function suggestColumnMap(headers: string[], fileType?: string): Record<string, string> {
  const map: Record<string, string> = {};
  const used = new Set<string>();
  const assign = (h: string, field: string) => {
    if (!used.has(field)) { map[h] = field; used.add(field); }
  };
  for (const h of headers) {
    const l = h.toLowerCase().trim();
    if (fileType === 'pdf' && /^amount_1$/.test(l)) assign(h, 'amount_debit');
    else if (fileType === 'pdf' && /^amount_2$/.test(l)) assign(h, 'amount_credit');
    else if (fileType === 'pdf' && /^amount_3$/.test(l)) assign(h, 'statement_balance');
    else if (/(^|\b)(transaction\s+date|posted\s+date|date|dt)(\b|$)/.test(l)) assign(h, 'date');
    else if (/description|narrative|particulars|payee|merchant|transaction$|details/.test(l)) assign(h, 'description');
    else if (/balance|^bal$/.test(l)) assign(h, 'statement_balance');
    else if (/debit|withdrawal|cheques?\s*&\s*debits|money\s*out|paid\s*out/.test(l)) assign(h, 'amount_debit');
    else if (/credit|deposit|money\s*in|paid\s*in/.test(l)) assign(h, 'amount_credit');
    else if (/^amount$|^amt$|cad\$|usd\$|^value$|signed/.test(l)) assign(h, 'amount_signed');
    else if (/memo/.test(l)) assign(h, used.has('description') ? 'memo' : 'description');
    else if (/reference|^ref$|cheque|check/.test(l)) assign(h, 'reference');
    else if (/^name$/.test(l)) assign(h, 'description');
  }
  return map;
}

export function inferDateFormat(samples: string[]): string {
  const s = samples.find(Boolean)?.trim() ?? '';
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return 'YYYY_MM_DD';
  if (/^\d{8}$/.test(s)) return 'YYYYMMDD';
  if (/^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(s)) {
    const [a, b] = s.split('/').map(Number);
    return a > 12 && b <= 12 ? 'DD_MM_YYYY' : 'MDY';
  }
  return 'YYYY_MM_DD';
}

export function inferAmountMode(map: Record<string, string>): 'signed' | 'debit_credit' {
  const fields = Object.values(map);
  return fields.includes('amount_debit') || fields.includes('amount_credit') ? 'debit_credit' : 'signed';
}
