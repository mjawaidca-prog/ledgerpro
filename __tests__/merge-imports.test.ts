import { mergeParsedStatements, type ParsedStatement } from '@/lib/banking/merge-imports';

function part(fileName: string, rows: Record<string, string>[], cols = ['Date', 'Description', 'Amount']): ParsedStatement {
  return {
    fileName,
    fileSize: 100,
    fileType: 'csv',
    columns: cols.map((name) => ({ name, sampleValues: [rows[0]?.[name] ?? ''] })),
    suggestedMap: { Date: 'date', Description: 'description', Amount: 'amount_signed' },
    detectedDateFormat: 'YYYY_MM_DD',
    amountMode: 'signed',
    isDateAmbiguous: false,
    rangeStart: rows[0]?.Date ?? null,
    rangeEnd: rows[rows.length - 1]?.Date ?? null,
    rowsTotal: rows.length,
    rows: rows.map((raw) => ({ raw })),
    lastImportAt: null,
    overlapNote: '',
  };
}

describe('mergeParsedStatements (multi-select statement import)', () => {
  it('merges 12 monthly files into one preview', () => {
    const parts = Array.from({ length: 12 }, (_, i) =>
      part(`2026-${String(i + 1).padStart(2, '0')}.csv`, [
        { Date: `2026-${String(i + 1).padStart(2, '0')}-05`, Description: 'Deposit', Amount: '100' },
      ])
    );
    const merged = mergeParsedStatements(parts);
    expect(merged.rowsTotal).toBe(12);
    expect(merged.fileNames).toHaveLength(12);
    expect(merged.fileName).toContain('12 statements');
    expect(merged.rangeStart).toBe('2026-01-05');
    expect(merged.rangeEnd).toBe('2026-12-05');
    expect(merged.fileSize).toBe(1200);
  });

  it('keeps duplicate rows across files for the Duplicates step', () => {
    const row = { Date: '2026-01-31', Description: 'Monthly fee', Amount: '-6' };
    const merged = mergeParsedStatements([part('jan.csv', [row]), part('feb.csv', [row])]);
    expect(merged.rowsTotal).toBe(2);
  });

  it('rejects a file with different columns, naming it', () => {
    const a = part('jan.csv', [{ Date: '2026-01-05', Description: 'x', Amount: '1' }]);
    const b = part('other.pdf', [{ Date: '2026-02-05', Description: 'y', Amount_1: '2' }], ['Date', 'Description', 'Amount_1']);
    expect(() => mergeParsedStatements([a, b])).toThrow(/other\.pdf.*different columns/);
  });

  it('single file passes through with its own name', () => {
    const merged = mergeParsedStatements([part('jan.csv', [{ Date: '2026-01-05', Description: 'x', Amount: '1' }])]);
    expect(merged.fileName).toBe('jan.csv');
    expect(merged.files).toEqual([{ name: 'jan.csv', rows: 1, size: 100 }]);
  });
});
