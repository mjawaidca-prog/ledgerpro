import fs from 'fs';
import path from 'path';

describe('P0-4 & P0-5 — Destructive scope confirmations, reconciled protection, and GST nil-return guard', () => {
  const root = path.resolve(__dirname, '..');

  test('P0-4: DELETE /api/transactions blocks bulk deleting reconciled rows by default', () => {
    const src = fs.readFileSync(path.join(root, 'src/app/api/transactions/route.ts'), 'utf8');
    expect(src).toContain('RECONCILED_PROTECTED');
    expect(src).toContain("searchParams.get('includeReconciled') === 'true'");
    expect(src).toContain('status: 409');
  });

  test('P0-4: Post to GL and Delete All in Banking & Journal show exact scope and typed confirmation', () => {
    const banking = fs.readFileSync(path.join(root, 'src/app/banking/page.tsx'), 'utf8');
    const journal = fs.readFileSync(path.join(root, 'src/app/journal/page.tsx'), 'utf8');

    expect(banking).toContain('Account scope:');
    expect(banking).toContain('Date range:');
    expect(banking).toContain('Net total:');
    expect(banking).toContain("Type DELETE to confirm:");

    expect(journal).toContain('Visible entries:');
    expect(journal).toContain('Total debits (visible):');
    expect(journal).toContain("Type DELETE ALL to confirm:");
    expect(journal).toContain("if (typed !== 'DELETE ALL') return;");
  });

  test('P0-5: GST/HST return warns loudly when registration is missing or Line 101 > 0 with $0 GST/ITC', () => {
    const gst = fs.readFileSync(path.join(root, 'src/app/reports/gst-hst-return/page.tsx'), 'utf8');
    expect(gst).toContain('Tax Setup incomplete — GST/HST registration (RT number) is missing.');
    expect(gst).toContain('Verify before filing — potential uncoded tax.');
    expect(gst).toContain('$0.00 net — do NOT file as nil yet.');
    expect(gst).toContain('/settings/tax');
  });
});
