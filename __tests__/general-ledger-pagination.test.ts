/**
 * Regression (Dec 23, 2026): general-ledger summary totals, closing
 * balance, and running balances were calculated from the displayed
 * pagination page only (newest-first), so a 152-entry account disagreed
 * with its trial balance. Fictional data only.
 */
import { computeGeneralLedgerPeriod } from '@/lib/general-ledger';

// 152 fictional entries: each debits $10, every 4th credits $3.
function fictionalLines() {
  return Array.from({ length: 152 }, (_, i) => ({
    id: `line-${String(i + 1).padStart(3, '0')}`,
    debit: 10,
    credit: (i + 1) % 4 === 0 ? 3 : 0,
    date: new Date(2025, 0, 1 + i).toISOString(),
  }));
}

describe('computeGeneralLedgerPeriod (>100 entries)', () => {
  it('totals and closing cover the full period, not a 100-row page', () => {
    const lines = fictionalLines();
    const math = computeGeneralLedgerPeriod(lines, 1000, 'asset');
    // 152 x $10 debits; 38 x $3 credits; opening $1,000.
    expect(math.totalDebits).toBe(1520);
    expect(math.totalCredits).toBe(114);
    expect(math.closingBalance).toBe(1000 + 1520 - 114);

    // A page-1-only calculation (the bug) would have closed at
    // 1000 + 1000 - 75 = 1925 — explicitly not the answer.
    expect(math.closingBalance).not.toBe(1925);
  });

  it('running balances are chronological and continuous across the page boundary', () => {
    const lines = fictionalLines();
    const math = computeGeneralLedgerPeriod(lines, 1000, 'asset');
    // After entry 100: 1000 + 1000 - 25*3. After entry 101: +$10 more.
    expect(math.balanceByLineId.get('line-100')).toBe(1925);
    expect(math.balanceByLineId.get('line-101')).toBe(1935);
    // Last entry equals closing, whichever page displays it.
    expect(math.balanceByLineId.get('line-152')).toBe(math.closingBalance);
    expect(math.balanceByLineId.get('line-001')).toBe(1010);
  });

  it('display order (newest-first page slice) does not change balances', () => {
    const lines = fictionalLines();
    const math = computeGeneralLedgerPeriod([...lines].reverse(), 1000, 'asset');
    expect(math.totalDebits).toBe(1520);
    expect(math.closingBalance).toBe(2406);
    expect(math.balanceByLineId.get('line-152')).toBe(2406);
  });

  it('credit-normal accounts accumulate credit minus debit', () => {
    const math = computeGeneralLedgerPeriod(fictionalLines(), 500, 'liability');
    expect(math.closingBalance).toBe(500 + 114 - 1520);
    expect(math.balanceByLineId.get('line-004')).toBe(500 + 3 - 40);
  });

  it('empty period closes at opening', () => {
    const math = computeGeneralLedgerPeriod([], 123.45, 'asset');
    expect(math).toMatchObject({ totalDebits: 0, totalCredits: 0, closingBalance: 123.45 });
  });
});
