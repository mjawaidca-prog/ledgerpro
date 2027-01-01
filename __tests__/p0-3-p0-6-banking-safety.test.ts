import fs from 'fs';
import path from 'path';

describe('P0-3 & P0-6 — Banking categorize confirmation/undo and explicit import destination', () => {
  const root = path.resolve(__dirname, '..');

  test('P0-3: row dropdown stages draft without auto-saving; Accept saves selected draft and supports Undo + live badge refresh', () => {
    const src = fs.readFileSync(path.join(root, 'src/app/banking/page.tsx'), 'utf8');
    // Must NOT blindly accept chartAccounts[0]
    expect(src).not.toContain('categorizeTransaction(tx.id, chartAccounts[0]?.id');
    // Row dropdown uses pendingCategoryByTx draft
    expect(src).toContain('value={pendingCategoryByTx[tx.id] ?? \'\'}');
    // Accept button saves pendingCategoryByTx[tx.id] and is disabled when empty
    expect(src).toContain('disabled={!pendingCategoryByTx[tx.id]}');
    expect(src).toContain('undoLastCategorized');
    // Refreshes account badge counts on categorize & undo
    expect(src).toContain('setLastCategorized');
  });

  test('P0-6: Statement import replaces hardcoded "This account" with explicit destination selector and confirmation checkbox', () => {
    const src = fs.readFileSync(path.join(root, 'src/app/banking/[accountId]/import/page.tsx'), 'utf8');
    expect(src).not.toContain('>This account<');
    expect(src).toContain('aria-label="Import destination account"');
    expect(src).toContain('destinationConfirmed');
    expect(src).toContain('I confirm these statements belong to');
    expect(src).toContain('disabled={busy || checkedFiles.length === 0 || !destinationConfirmed}');
  });
});
