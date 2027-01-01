import { sumUniqueGlBalances, countAccountsByGlCode } from '@/lib/accounts';
import { moneySigned } from '@/lib/money';

describe('P0-2 — Bank balances GL deduplication & signed formatting', () => {
  test('sumUniqueGlBalances prevents triple-counting 3 accounts sharing GL 1010', () => {
    const accounts = [
      { id: 'fa-1243', glAccountCode: '1010' },
      { id: 'fa-9734', glAccountCode: '1010' },
      { id: 'fa-rbc', glAccountCode: '1010' },
    ];
    const balances = {
      'fa-1243': -7808.17,
      'fa-9734': -7808.17,
      'fa-rbc': -7808.17,
    };

    // Previously reduced to 3 * -7808.17 = -23424.51
    expect(sumUniqueGlBalances(accounts, balances)).toBe(-7808.17);
    expect(countAccountsByGlCode(accounts)).toEqual({ '1010': 3 });
  });

  test('sumUniqueGlBalances sums distinct GL codes and preserves null-GL accounts', () => {
    const accounts = [
      { id: 'fa-1', glAccountCode: '1010' },
      { id: 'fa-2', glAccountCode: '1010' },
      { id: 'fa-3', glAccountCode: '1020' },
      { id: 'fa-4', glAccountCode: null },
    ];
    const balances = {
      'fa-1': 1500.25,
      'fa-2': 1500.25,
      'fa-3': 300.5,
      'fa-4': 100.0,
    };

    expect(sumUniqueGlBalances(accounts, balances)).toBe(1900.75);
    expect(countAccountsByGlCode(accounts)).toEqual({ '1010': 2, '1020': 1 });
  });

  test('moneySigned preserves negative sign for overdrawn bank balances', () => {
    expect(moneySigned(-7808.17)).toBe('−$7,808.17');
    expect(moneySigned(15.84)).toBe('$15.84');
    expect(moneySigned(0)).toBe('$0.00');
  });
});
