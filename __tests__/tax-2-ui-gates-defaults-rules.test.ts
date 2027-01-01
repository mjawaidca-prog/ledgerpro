/**
 * Tax-2 regression tests:
 * - Banking UI Tax Setup incomplete banner, smart default tax suggestion on category select,
 *   Bulk Inclusive/Exclusive + ITC % controls, and Post-to-GL blank-tax gate modal.
 * - New Manual Journal UI inline Tax Code + Taxable Base inputs for tax control accounts (2300/2310).
 */
import fs from 'node:fs';
import path from 'node:path';

describe('Tax-2: Banking & Manual Journal UI tax gates and defaults', () => {
  const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

  it('wires Tax Setup completeness warning, smart default tax suggestion, bulk ITC %, and Post-to-GL blank-tax gate in Banking UI', () => {
    const src = read('src/app/banking/page.tsx');
    expect(src).toContain('assessTaxSetupFromApiPayload');
    expect(src).toContain('Tax Setup incomplete:');
    expect(src).toContain('suggestDefaultTaxCode');
    expect(src).toContain('Bulk tax inclusive or exclusive');
    expect(src).toContain('Bulk ITC recovery percent');
    expect(src).toContain('post-gl-blank-tax-override');
    expect(src).toContain('allowBlankTax');
  });

  it('wires inline Tax Code & Taxable Base inputs for 2300/2310 tax control lines on /journal/new', () => {
    const src = read('src/app/journal/new/page.tsx');
    expect(src).toContain('TAX_CONTROL_CODES');
    expect(src).toContain('Tax code for control account');
    expect(src).toContain('Taxable base');
    expect(src).toContain('taxDetail:');
  });
});
