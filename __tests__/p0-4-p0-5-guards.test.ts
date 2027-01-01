import fs from 'fs';
import path from 'path';

describe('P0-4 & P0-5 — In-app destructive modals, reconciled protection, and GST default period / warnings', () => {
  const root = path.resolve(__dirname, '..');

  test('P0-4: DELETE /api/transactions blocks bulk deleting reconciled rows by default', () => {
    const src = fs.readFileSync(path.join(root, 'src/app/api/transactions/route.ts'), 'utf8');
    expect(src).toContain('RECONCILED_PROTECTED');
    expect(src).toContain("searchParams.get('includeReconciled') === 'true'");
    expect(src).toContain('status: 409');
  });

  test('P0-4: Post to GL and Delete All in Banking & Journal use in-app modals (no browser prompt/confirm) with full scope and typed confirmations', () => {
    const banking = fs.readFileSync(path.join(root, 'src/app/banking/page.tsx'), 'utf8');
    const journal = fs.readFileSync(path.join(root, 'src/app/journal/page.tsx'), 'utf8');

    // Banking Post to GL in-app modal
    expect(banking).toContain('id="post-gl-modal-title"');
    expect(banking).toContain('openPostToGLModal');
    expect(banking).toContain('Categorized transactions to post:');
    expect(banking).toContain('Account scope:');
    expect(banking).toContain('Date range:');
    expect(banking).toContain('Net total:');

    // Banking Delete All in-app modal
    expect(banking).toContain('id="banking-delete-all-title"');
    expect(banking).toContain('id="banking-delete-all-input"');
    expect(banking).toContain('deleteAllModal.confirmText !== \'DELETE\'');
    expect(banking).not.toContain('window.prompt(');

    // Journal Delete All in-app modal
    expect(journal).toContain('id="journal-delete-all-title"');
    expect(journal).toContain('id="journal-delete-all-input"');
    expect(journal).toContain('deleteAllConfirmText !== \'DELETE ALL\'');
    expect(journal).not.toContain('window.prompt(');
  });

  test('P0-5: GST/HST return warns loudly when registration is missing or Line 101 > 0 with $0 GST/ITC', () => {
    const gst = fs.readFileSync(path.join(root, 'src/app/reports/gst-hst-return/page.tsx'), 'utf8');
    expect(gst).toContain('Tax Setup incomplete — GST/HST registration (RT number) is missing.');
    expect(gst).toContain('Verify before filing — potential uncoded tax.');
    expect(gst).toContain('$0.00 net — do NOT file as nil yet.');
    expect(gst).toContain('/settings/tax');
  });

  test('P0-5: defaultGstPeriod falls back to latest income/expense or general journal activity when tax accounts are empty', () => {
    const svc = fs.readFileSync(path.join(root, 'src/lib/tax/gst-return-service.ts'), 'utf8');
    expect(svc).toContain("type: { in: ['income', 'expense'] }");
    expect(svc).toContain('const fallbackEntry = latestActivity');
  });
});
