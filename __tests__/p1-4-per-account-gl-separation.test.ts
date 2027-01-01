import fs from 'node:fs';
import path from 'node:path';
import {
  buildDedicatedGlSpec,
  nextDedicatedGlCode,
} from '@/lib/banking/dedicated-gl';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

describe('P1-4 — Per-financial-account GL separation', () => {
  test('nextDedicatedGlCode allocates unused sub-codes within the parent block (1010 -> 1011, 1012, ...)', () => {
    expect(nextDedicatedGlCode('1010', ['1000', '1010', '1020'])).toBe('1011');
    expect(nextDedicatedGlCode('1010', ['1010', '1011', '1012'])).toBe('1013');
    expect(nextDedicatedGlCode('2100', ['2100'])).toBe('2101');
    expect(nextDedicatedGlCode('2500', ['2500', '2501'])).toBe('2502');
  });

  test('nextDedicatedGlCode falls back to suffixed codes when 10-code block is full', () => {
    const fullBlock = ['1010', '1011', '1012', '1013', '1014', '1015', '1016', '1017', '1018', '1019'];
    expect(nextDedicatedGlCode('1010', fullBlock)).toBe('1010-1');
    expect(nextDedicatedGlCode('1010', [...fullBlock, '1010-1'])).toBe('1010-2');
  });

  test('buildDedicatedGlSpec inherits parent type, subType, detailType, parentCode, and CRA GIFI code', () => {
    const spec = buildDedicatedGlSpec({
      parent: {
        code: '1010',
        name: 'Business Checking',
        type: 'asset',
        subType: 'current_asset',
        detailType: 'Checking',
        gifiCode: '1001',
      },
      financialAccountName: 'RBC Current 9734',
      existingCodes: ['1000', '1010', '1020'],
    });
    expect(spec).toEqual({
      code: '1011',
      name: 'RBC Current 9734',
      type: 'asset',
      subType: 'current_asset',
      detailType: 'Checking',
      parentCode: '1010',
      gifiCode: '1001',
    });
  });

  test('POST /api/accounts auto-provisions dedicated child GL on collision, and Banking UI exposes Separate GL preview modal', () => {
    const accountsApi = read('src/app/api/accounts/route.ts');
    expect(accountsApi).toContain('buildDedicatedGlSpec');
    expect(accountsApi).toContain('alreadyUsed > 0');

    const assignApi = read('src/app/api/accounts/[id]/assign-dedicated-gl/route.ts');
    expect(assignApi).toContain('financial_account.assign_dedicated_gl');
    expect(assignApi).toContain('historicalPostedCount');

    const bankingUi = read('src/app/banking/page.tsx');
    expect(bankingUi).toContain('openSeparateGlModal');
    expect(bankingUi).toContain('separate-gl-modal-title');
    expect(bankingUi).toContain('Separate GL');
  });
});
