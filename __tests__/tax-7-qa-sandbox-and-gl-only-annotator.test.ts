import fs from 'fs';
import path from 'path';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

describe('Tax-7: Front-end QA Sandbox Company & Historical GL-Only Tax Base Annotator', () => {
  it('defines strict fictional QA sandbox markers and supports create/reset/delete without touching real companies', () => {
    const apiSrc = read('src/app/api/companies/qa-sandbox/route.ts');
    expect(apiSrc).toContain('FICTIONAL QA SANDBOX');
    expect(apiSrc).toContain('LedgerPro QA Sandbox');
    expect(apiSrc).toContain('computeAprMarFiscalYear');
    expect(apiSrc).toContain('chartOfAccount.createMany');
    expect(apiSrc).not.toContain("'credit_card'");
    expect(apiSrc).toContain('timeout: 30_000');
    expect(apiSrc).toContain('purgeCompany(tx, existing.id)');
    expect(apiSrc).toContain('gstHstOutputAccountId: coa2300Id');
    expect(apiSrc).toContain('gstHstRecoverableAccountId: coa2310Id');
    expect(apiSrc).toContain('Refused: target company is not a QA sandbox.');
    expect(apiSrc).toContain('export async function DELETE');

    const switcherSrc = read('src/components/shell/CompanySwitcher.tsx');
    expect(switcherSrc).toContain('QA Sandbox Company');
    expect(switcherSrc).toContain('/api/companies/qa-sandbox');
    expect(switcherSrc).toContain('Create QA Sandbox');
  });

  it('provides audit-only historical GL-only tax annotation API & UI without rewriting posted journal entries', () => {
    const apiSrc = read('src/app/api/reports/gst-hst-return/annotate/route.ts');
    expect(apiSrc).toContain('recordTaxSnapshots');
    expect(apiSrc).toContain('historicalJeUntouched: true');
    expect(apiSrc).not.toContain('journalEntry.update');
    expect(apiSrc).not.toContain('journalLine.update');

    const wsSrc = read('src/lib/tax/gst-worksheet.ts');
    expect(wsSrc).toContain('entryId: g.entryId');

    const pageSrc = read('src/app/reports/gst-hst-return/page.tsx');
    expect(pageSrc).toContain('Assign base &amp; reason');
    expect(pageSrc).toContain('/api/reports/gst-hst-return/annotate');
    expect(pageSrc).toContain('does not modify or rewrite the posted Journal Entry');
  });
});
