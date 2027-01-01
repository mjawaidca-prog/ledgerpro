import fs from 'node:fs';
import path from 'node:path';
import {
  BANKING_TAX_PRESETS,
  buildBankingTaxStamp,
  getBankingTaxPreset,
} from '@/lib/banking/tax-presets';
import { computeSplitTaxes, buildPostingLines } from '@/lib/banking/splits';
import { resolveSimpleTaxAccounts } from '@/lib/tax/simple';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

describe('P1-3 — Banking GST/HST tax code presets, splits, bulk categorize, post-gl & rules', () => {
  test('buildBankingTaxStamp computes AB 5% GST inclusive split for outflow (ITC) and inflow (collected)', () => {
    const outflow = buildBankingTaxStamp({ taxCode: 'GST5', categoryCode: '5100', amount: -105 });
    expect(outflow.taxCode).toBe('GST5');
    expect(outflow.taxRate).toBe(5);
    expect(outflow.taxAmount).toBe(5);
    expect(outflow.netAmount).toBe(100);
    expect(outflow.splits).toHaveLength(1);
    expect(outflow.splits?.[0]).toMatchObject({
      categoryCode: '5100',
      amount: 105,
      taxProvince: 'AB',
      taxInclusive: true,
      taxRecoverable: true,
    });

    const accounts = resolveSimpleTaxAccounts({});
    const computedOut = computeSplitTaxes(outflow.splits!, 'out');
    const linesOut = buildPostingLines({
      splits: computedOut.map((c) => ({ categoryCode: c.categoryCode, net: c.net, taxAmount: c.taxAmount, taxCode: c.taxCode, tax: c.tax })),
      direction: 'out',
      bankAccountCode: '1010',
      total: 105,
      description: 'Fuel purchase',
      taxAccounts: accounts,
    });
    expect(linesOut.find((l) => l.glAccountCode === '5100')?.debit).toBe(100);
    expect(linesOut.find((l) => l.glAccountCode === '2310')?.debit).toBe(5);
    expect(linesOut.find((l) => l.glAccountCode === '1010')?.credit).toBe(105);

    const inflow = buildBankingTaxStamp({ taxCode: 'GST5', categoryCode: '4100', amount: 1050 });
    const computedIn = computeSplitTaxes(inflow.splits!, 'in');
    const linesIn = buildPostingLines({
      splits: computedIn.map((c) => ({ categoryCode: c.categoryCode, net: c.net, taxAmount: c.taxAmount, taxCode: c.taxCode, tax: c.tax })),
      direction: 'in',
      bankAccountCode: '1010',
      total: 1050,
      description: 'Client deposit',
      taxAccounts: accounts,
    });
    expect(linesIn.find((l) => l.glAccountCode === '4100')?.credit).toBe(1000);
    expect(linesIn.find((l) => l.glAccountCode === '2300')?.credit).toBe(50);
    expect(linesIn.find((l) => l.glAccountCode === '1010')?.debit).toBe(1050);
  });

  test('Exempt, Out of Scope, and blank tax codes produce zero tax and no splits', () => {
    expect(buildBankingTaxStamp({ taxCode: '', categoryCode: '5100', amount: -100 })).toMatchObject({
      taxCode: null, taxRate: null, taxAmount: null, netAmount: 100, splits: null,
    });
    expect(buildBankingTaxStamp({ taxCode: 'EXEMPT', categoryCode: '5100', amount: -100 })).toMatchObject({
      taxCode: 'EXEMPT', taxRate: 0, taxAmount: 0, netAmount: 100, splits: null,
    });
    expect(getBankingTaxPreset('HST13')?.ratePct).toBe(13);
    expect(BANKING_TAX_PRESETS.length).toBeGreaterThanOrEqual(7);
  });

  test('Banking UI, bulk categorize, post-gl, and Bank Rules wire GST/tax codes end-to-end', () => {
    const bankingSrc = read('src/app/banking/page.tsx');
    expect(bankingSrc).toContain('BANKING_TAX_PRESETS');
    expect(bankingSrc).toContain('bulkTaxCode');
    expect(bankingSrc).toContain('pendingTaxByTx');

    const postGlSrc = read('src/app/api/transactions/post-gl/route.ts');
    expect(postGlSrc).toContain('postBankRow');
    expect(postGlSrc).toContain('buildBankingTaxStamp');

    const rulesUiSrc = read('src/app/banking/rules/page.tsx');
    expect(rulesUiSrc).toContain('BANKING_TAX_PRESETS');
    expect(rulesUiSrc).toContain('filterCategorizableAccounts');
    expect(rulesUiSrc).toContain('previewOnly: true');
    expect(rulesUiSrc).toContain('Cancel');

    const rulesApiSrc = read('src/app/api/bank-rules/route.ts');
    expect(rulesApiSrc).toContain('was not found in your active Chart of Accounts');
  });
});
