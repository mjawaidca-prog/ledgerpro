/**
 * Merge several parsed statement files (e.g. 12 monthly PDFs/CSVs selected
 * together with checkboxes) into one import preview. All files must share
 * the same column set — monthly statements from one bank do; mixing banks
 * or formats with different columns is rejected with a plain message
 * naming the offending file, never silently mis-mapped.
 * Duplicate rows across files are NOT removed here: the dry-run/commit
 * duplicate classifier flags repeats within the merged set (exact match,
 * default skip), so the user sees them in the Duplicates step.
 */

export interface ParsedStatement {
  fileName: string;
  fileSize: number;
  fileType: string;
  columns: { name: string; sampleValues: string[] }[];
  suggestedMap: Record<string, string>;
  detectedDateFormat: string | null;
  amountMode: 'signed' | 'debit_credit' | null;
  isDateAmbiguous: boolean;
  rangeStart: string | null;
  rangeEnd: string | null;
  rowsTotal: number;
  rows: { raw: Record<string, string> }[];
  lastImportAt: string | null;
  overlapNote: string;
}

export interface MergedStatement extends ParsedStatement {
  fileNames: string[];
  files: { name: string; rows: number; size: number }[];
}

export const MAX_IMPORT_FILES = 24;

export function mergeParsedStatements(parts: ParsedStatement[]): MergedStatement {
  if (parts.length === 0) throw new Error('Select at least one statement file.');
  if (parts.length > MAX_IMPORT_FILES) {
    throw new Error(`Select at most ${MAX_IMPORT_FILES} statement files at a time.`);
  }
  const first = parts[0];
  const firstCols = first.columns.map((c) => c.name).slice().sort().join('|');
  for (const part of parts.slice(1)) {
    const cols = part.columns.map((c) => c.name).slice().sort().join('|');
    if (cols !== firstCols) {
      throw new Error(
        `"${part.fileName}" has different columns than "${first.fileName}". ` +
          'Import files from the same bank/format together, or import that file separately.'
      );
    }
  }

  const rows = parts.flatMap((p) => p.rows);
  const ranges = parts.flatMap((p) => [p.rangeStart, p.rangeEnd]).filter(Boolean) as string[];
  const fileNames = parts.map((p) => p.fileName);
  const fileName =
    parts.length === 1
      ? first.fileName
      : `${parts.length} statements: ${fileNames.join(', ')}`.slice(0, 250);

  return {
    ...first,
    fileName,
    fileNames,
    files: parts.map((p) => ({ name: p.fileName, rows: p.rowsTotal, size: p.fileSize })),
    fileSize: parts.reduce((sum, p) => sum + p.fileSize, 0),
    rowsTotal: rows.length,
    rows,
    rangeStart: ranges.length ? ranges.slice().sort()[0] : null,
    rangeEnd: ranges.length ? ranges.slice().sort()[ranges.length - 1] : null,
    isDateAmbiguous: parts.some((p) => p.isDateAmbiguous),
  };
}
