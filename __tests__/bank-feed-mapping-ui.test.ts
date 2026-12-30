import {
  hasMappedFeedingAccount,
  initialMapping,
  isUnmapped,
  needsMapping,
  skippedSyncMessage,
  takenGlIds,
  validateMapping,
  type MappableAccount,
} from '@/lib/bank-feed/mapping-ui';

// Agha Brothers shape (Dec 29, 2026): three accounts feeding with no
// ledger link, one loan account not linked — sync imported nothing and
// the page offered no way to map them.
const aghaAccounts: MappableAccount[] = [
  { providerAccountId: 'mc-4526', isFeeding: true, financialAccountId: null },
  { providerAccountId: 'chq-9734', isFeeding: true, financialAccountId: null },
  { providerAccountId: 'chq-1243', isFeeding: true, financialAccountId: null },
  { providerAccountId: 'loan-7001', isFeeding: false, financialAccountId: null },
];

describe('bank-feed mapping UI helpers', () => {
  it('flags feeding-but-unmapped accounts and offers remapping', () => {
    expect(isUnmapped(aghaAccounts[0])).toBe(true);
    expect(isUnmapped(aghaAccounts[3])).toBe(false);
    expect(needsMapping(aghaAccounts)).toBe(true);
    expect(hasMappedFeedingAccount(aghaAccounts)).toBe(false);
  });

  it('does not offer remapping when every account feeds a ledger account', () => {
    const mapped = aghaAccounts.map((a, i) => ({
      ...a,
      isFeeding: true,
      financialAccountId: `gl-${i}`,
    }));
    expect(needsMapping(mapped)).toBe(false);
    expect(hasMappedFeedingAccount(mapped)).toBe(true);
  });

  it('offers remapping to enable a not-linked account beside mapped ones', () => {
    const accounts: MappableAccount[] = [
      { providerAccountId: 'chq-9734', isFeeding: true, financialAccountId: 'gl-bank' },
      { providerAccountId: 'loan-7001', isFeeding: false, financialAccountId: null },
    ];
    expect(needsMapping(accounts)).toBe(true);
  });

  it('preserves existing mappings and leaves unmapped rows unselected', () => {
    const accounts: MappableAccount[] = [
      { providerAccountId: 'chq-9734', isFeeding: true, financialAccountId: 'gl-bank' },
      { providerAccountId: 'loan-7001', isFeeding: false, financialAccountId: null },
      ...aghaAccounts.slice(0, 1),
    ];
    expect(initialMapping(accounts)).toEqual({
      'chq-9734': { feeding: true, glId: 'gl-bank' },
      'loan-7001': { feeding: false, glId: '' },
      'mc-4526': { feeding: true, glId: '' },
    });
  });

  it('validates like the server: one feeding, ledger link, no duplicates', () => {
    expect(validateMapping({ a: { feeding: false, glId: '' } })).toMatch(/at least one/);
    expect(validateMapping({ a: { feeding: true, glId: '' } })).toMatch(/Link a ledger/);
    expect(
      validateMapping({
        a: { feeding: true, glId: 'gl-1' },
        b: { feeding: true, glId: 'gl-1' },
      }),
    ).toMatch(/different ledger account/);
    expect(
      validateMapping({
        a: { feeding: true, glId: 'gl-1' },
        b: { feeding: true, glId: 'gl-2' },
        c: { feeding: false, glId: 'gl-1' },
      }),
    ).toBeNull();
  });

  it('reports ledger accounts taken by other feeding rows', () => {
    const mapping = {
      a: { feeding: true, glId: 'gl-1' },
      b: { feeding: true, glId: 'gl-2' },
      c: { feeding: false, glId: 'gl-3' },
    };
    expect([...takenGlIds(mapping, 'a')]).toEqual(['gl-2']);
    expect([...takenGlIds(mapping, 'b')]).toEqual(['gl-1']);
  });

  it('explains a skipped sync by its fixable cause first', () => {
    expect(skippedSyncMessage(aghaAccounts)).toMatch(/no account is mapped/);
    expect(skippedSyncMessage(aghaAccounts)).toMatch(/Map accounts/);
    const mapped: MappableAccount[] = [
      { providerAccountId: 'chq-9734', isFeeding: true, financialAccountId: 'gl-bank' },
    ];
    expect(skippedSyncMessage(mapped)).toMatch(/already be running/);
  });
});
