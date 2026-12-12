// The Owner plan is an internal, platform-only plan ($0, all features)
// reserved for the platform operator's own companies. It is not a public
// tier: it must never appear in public plan listings, and only a platform
// admin (see src/lib/platform/auth.ts) may assign it to a company.
//
// There is deliberately no isPublic column on Plan — the production Owner
// row (id 'plan_owner', created outside the seeds) is identified here by id,
// with the exact name as a belt-and-braces match.
export const OWNER_PLAN_ID = 'plan_owner';

export function isOwnerPlan(plan: { id: string; name?: string | null }): boolean {
  return plan.id === OWNER_PLAN_ID || plan.name === 'Owner';
}

// The Combo plan (LedgerPro + Nexvar Pay bundle, Dec 2026) is sold only
// through Nexvar Pay checkout — one Stripe subscription billed there —
// and assigned here by the combo provisioning endpoint
// (POST /api/combo/provision). Like Owner it must never appear in
// standalone plan listings or be purchasable/switchable self-serve in
// LedgerPro, but it DOES render as the current plan for combo
// subscribers. Identified by id, with the exact name as belt-and-braces.
export const COMBO_PLAN_ID = 'plan_combo';

export function isComboPlan(plan: { id: string; name?: string | null }): boolean {
  return plan.id === COMBO_PLAN_ID || plan.name === 'Combo';
}

/** Plans hidden from standalone purchase surfaces (Owner + Combo). */
export function isHiddenPlan(plan: { id: string; name?: string | null }): boolean {
  return isOwnerPlan(plan) || isComboPlan(plan);
}
