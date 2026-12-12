/**
 * LedgerPro + Nexvar Pay Combo (Dec 12, 2026) — pure helpers shared by
 * the provisioning endpoint, the Stripe webhook guards, and the v1 API
 * entitlement split. No database access here, so the security-critical
 * decisions are unit-testable in isolation.
 *
 * The bundle is billed by Nexvar Pay (one Stripe subscription, metadata
 * app="nexvar-combo" on session + subscription). LedgerPro's side:
 * plan_combo with payrollSync=true / apiAccess=false, provisioned via
 * POST /api/combo/provision, kept in sync by the shared-account Stripe
 * webhook matching the stored stripeSubscriptionId.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

/** Discriminator Nexvar Pay stamps on combo sessions/subscriptions. */
export const COMBO_APP_METADATA = 'nexvar-combo';

/** Pay-side planIds that mean "this subscription is the combo". */
export const COMBO_PAY_PLAN_IDS = ['combo', 'combo_partner'] as const;

/** Stripe price lookup-key prefix for combo catalog prices (Pay side). */
export const COMBO_PRICE_LOOKUP_PREFIX = 'nexvarpay_combo_';

/**
 * The ONLY v1 routes a payroll-sync-only key (plan.payrollSync without
 * plan.apiAccess) may reach — exactly what Nexvar Pay's sync calls:
 * read the chart of accounts to map payroll accounts, post the balanced
 * journal, void it on reversal. Everything else is 403
 * payroll_sync_only. Method matters: GET journal-entries stays denied.
 */
export function isPayrollSyncAllowedRequest(method: string, pathname: string): boolean {
  const m = method.toUpperCase();
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (m === 'GET' && path === '/api/v1/accounts') return true;
  if (m === 'POST' && path === '/api/v1/journal-entries') return true;
  if (m === 'POST' && /^\/api\/v1\/journal-entries\/[^/]+\/void$/.test(path)) return true;
  return false;
}

/**
 * Timing-safe shared-secret comparison. Both sides are hashed first so
 * the compare never leaks length and timingSafeEqual never throws on
 * mismatched lengths. Empty/unset on either side is never a match.
 */
export function comboSecretMatches(
  provided: string | null | undefined,
  expected: string | null | undefined,
): boolean {
  if (!provided || !expected) return false;
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

type MetadataLike = Record<string, string | undefined> | null | undefined;

/** True when Stripe metadata marks the object as a combo checkout/sub. */
export function isComboMetadata(metadata: MetadataLike): boolean {
  return metadata?.app === COMBO_APP_METADATA;
}

/**
 * For a subscription LedgerPro currently holds as plan_combo: does this
 * customer.subscription.updated event show it is NO LONGER the combo
 * (switched on the Pay side to a standalone Pay plan)?
 *
 * Signals, any one is enough:
 *  - metadata.app present and not "nexvar-combo", or metadata.planId
 *    present and not combo/combo_partner (Pay restamps on switch);
 *  - price lookup keys present on the items and NONE is a combo
 *    catalog price (items were replaced with standalone Pay prices).
 * No signal at all (bare status/period update) => still combo.
 */
export function subscriptionNoLongerCombo(sub: {
  metadata?: MetadataLike;
  items?: { data?: Array<{ price?: { lookup_key?: string | null } | null }> } | null;
}): boolean {
  const md = sub.metadata ?? {};
  if (md.app && md.app !== COMBO_APP_METADATA) return true;
  if (md.planId && !(COMBO_PAY_PLAN_IDS as readonly string[]).includes(md.planId)) return true;
  const lookupKeys = (sub.items?.data ?? [])
    .map((item) => item.price?.lookup_key)
    .filter((k): k is string => !!k);
  if (lookupKeys.length > 0 && !lookupKeys.some((k) => k.startsWith(COMBO_PRICE_LOOKUP_PREFIX))) {
    return true;
  }
  return false;
}

/** Map a Stripe subscription status onto LedgerPro's SubscriptionStatus. */
export function comboSubscriptionStatus(
  stripeStatus: string | null | undefined,
): 'active' | 'past_due' | 'canceled' | 'trialing' {
  switch ((stripeStatus ?? '').toLowerCase()) {
    case 'active':
      return 'active';
    case 'past_due':
    case 'unpaid':
      return 'past_due';
    case 'canceled':
    case 'incomplete_expired':
      return 'canceled';
    case 'trialing':
      return 'trialing';
    default:
      // Provisioning is called after a paid checkout; an unknown/blank
      // status from Pay means the subscription it just created.
      return 'active';
  }
}

/** Normalize an email for case-insensitive user matching/storage. */
export function normalizeComboEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

/** Business numbers compare digits-only (BN may arrive formatted). */
export function normalizeBusinessNumber(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const digits = String(value).replace(/\D/g, '');
  return digits.length > 0 ? digits : null;
}
