// Pure helpers for the bank-feed account-mapping form (BF-4). Kept out of
// the client page so the rules that mirror the server (PATCH
// /api/plaid/connections/[id]/accounts) are unit-testable: a feeding
// account needs a ledger account, and two bank accounts may not feed the
// same ledger account.

export interface MappableAccount {
  providerAccountId: string;
  isFeeding: boolean;
  financialAccountId: string | null;
}

export interface MappingChoice {
  feeding: boolean;
  glId: string;
}

export type MappingState = Record<string, MappingChoice>;

/** Feeding but not linked to a ledger account — sync silently skips these. */
export function isUnmapped(account: MappableAccount): boolean {
  return account.isFeeding && !account.financialAccountId;
}

/**
 * Whether an existing connection should offer the mapping form: any
 * account feeding without a ledger link (broken — imports nothing), or
 * any account not linked at all (can be enabled without reconnecting).
 */
export function needsMapping(accounts: MappableAccount[]): boolean {
  return accounts.some((a) => isUnmapped(a) || !a.isFeeding);
}

/** True when at least one account can actually import transactions. */
export function hasMappedFeedingAccount(accounts: MappableAccount[]): boolean {
  return accounts.some((a) => a.isFeeding && a.financialAccountId);
}

/**
 * Initial form state for remapping an existing connection. Existing
 * mappings are preserved exactly; unmapped/not-linked accounts start
 * unselected so the user picks the ledger account deliberately (no
 * name-based guessing — creating a same-named ledger account does not
 * map anything).
 */
export function initialMapping(accounts: MappableAccount[]): MappingState {
  return Object.fromEntries(
    accounts.map((a) => [
      a.providerAccountId,
      { feeding: a.isFeeding, glId: a.financialAccountId ?? '' },
    ]),
  );
}

/** Ledger account ids already chosen by other feeding rows. */
export function takenGlIds(mapping: MappingState, exceptProviderAccountId: string): Set<string> {
  const taken = new Set<string>();
  for (const [providerAccountId, choice] of Object.entries(mapping)) {
    if (providerAccountId !== exceptProviderAccountId && choice.feeding && choice.glId) {
      taken.add(choice.glId);
    }
  }
  return taken;
}

/** First validation error, mirroring the server rules, or null when valid. */
export function validateMapping(mapping: MappingState): string | null {
  const feeding = Object.values(mapping).filter((v) => v.feeding);
  if (!feeding.length) return 'Choose at least one account to feed.';
  if (feeding.some((v) => !v.glId)) {
    return 'Link a ledger account before this account can feed.';
  }
  const seen = new Set<string>();
  for (const v of feeding) {
    if (seen.has(v.glId)) return 'Each bank account needs a different ledger account.';
    seen.add(v.glId);
  }
  return null;
}

/**
 * Why a sync was skipped, in plain terms. The sync engine skips when no
 * feeding account is mapped, when another sync is already running, or
 * when the company is outside the bank-feed pilot — only the first is
 * fixable from this screen, so name it instead of blaming pilot access.
 */
export function skippedSyncMessage(accounts: MappableAccount[]): string {
  if (!hasMappedFeedingAccount(accounts)) {
    return 'Sync skipped — no account is mapped to a ledger account yet, so nothing can import. Use “Map accounts” to link each bank account, then sync again.';
  }
  return 'Sync did not start. Another sync may already be running, or this company may not have bank-feed pilot access yet. Retry in a few minutes.';
}
