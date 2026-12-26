/**
 * Billing decisions — pure, side-effect-free helpers shared by
 * PUT /api/subscriptions (plan switching), POST /api/stripe/checkout
 * and POST /api/stripe/webhook (Dec 12, 2026 product-blocker fixes).
 *
 * THE RULES THIS MODULE ENFORCES
 * ------------------------------
 * 1. A company owner/admin can NEVER move their own company onto a paid
 *    plan by API call alone. Paid plans are reached only by paying:
 *    Stripe Checkout (new subscription) or the Stripe billing portal
 *    (changing an existing Stripe subscription, so proration/cancel
 *    are handled by Stripe and nobody is double-billed or keeps
 *    paying for a plan they left). The webhook applies the paid plan
 *    after Stripe confirms payment.
 * 2. The one non-payment route onto a paid/Owner plan is an explicit
 *    comp grant by a PLATFORM admin (Muhammad comping his own or a
 *    partner/client company, e.g. the $0 Owner plan). Company roles
 *    never confer this.
 * 3. Downgrading to the free plan directly is allowed only when no
 *    live Stripe subscription would keep billing behind it; otherwise
 *    the customer cancels/changes in the portal first and the webhook
 *    records the result.
 * 4. Prices are advertised BEFORE tax. Tax collection is config-gated
 *    (STRIPE_TAX_MODE) and OFF by default, so deploying this code
 *    changes nothing live until Muhammad enables it — see
 *    docs/BILLING-BLOCKERS-CHECKLIST.md. Commission is calculated on
 *    collected revenue BEFORE tax; tax collected is never commissionable.
 * 5. Annual billing is 10x monthly (two months free), mirroring
 *    Nexvar Pay. Annual Stripe price IDs come from env vars (there is
 *    no annual price column on Plan); monthly falls back to the
 *    Plan.stripePriceId already in the database, with an env override
 *    so a replacement CAD/tax-exclusive price can be swapped in
 *    without a DB edit.
 */
import type Stripe from 'stripe';
import { isComboPlan, isOwnerPlan } from './plans';

export type BillingInterval = 'month' | 'year';

export interface PlanLike {
  id: string;
  name?: string | null;
  monthlyPrice: number | string | { toString(): string };
  annualPrice?: number | string | { toString(): string } | null;
  stripePriceId?: string | null;
}

const num = (v: PlanLike['monthlyPrice'] | null | undefined): number =>
  v === null || v === undefined ? 0 : Number(v);

/** A plan that costs money. The $0 Owner and Free Trial plans are not paid. */
export function isPaidPlan(plan: PlanLike): boolean {
  return !isOwnerPlan(plan) && (num(plan.monthlyPrice) > 0 || num(plan.annualPrice) > 0);
}

export function parseBillingInterval(value: unknown): BillingInterval | null {
  if (value === undefined || value === null || value === '' || value === 'month' || value === 'monthly') {
    return 'month';
  }
  if (value === 'year' || value === 'annual' || value === 'annually') return 'year';
  return null;
}

/** Env var holding a plan's Stripe price ID, e.g. STRIPE_PRICE_PRO_ANNUAL. */
export function stripePriceEnvVar(planId: string, interval: BillingInterval): string {
  const slug = planId.replace(/^plan_/, '').toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  return `STRIPE_PRICE_${slug}_${interval === 'year' ? 'ANNUAL' : 'MONTHLY'}`;
}

/**
 * The Stripe price to charge for a plan at an interval.
 * Env wins (annual has no DB column; monthly env lets a corrected
 * CAD / tax_behavior=exclusive price replace the stored one without a
 * DB write). Monthly otherwise falls back to Plan.stripePriceId.
 */
export function resolveStripePriceId(
  plan: PlanLike,
  interval: BillingInterval,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const fromEnv = env[stripePriceEnvVar(plan.id, interval)]?.trim();
  if (fromEnv) return fromEnv;
  if (interval === 'month') return plan.stripePriceId?.trim() || null;
  return null;
}

/** Every known price ID for a plan (for webhook price→plan matching). */
export function knownStripePriceIds(
  plan: PlanLike,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const ids = [
    env[stripePriceEnvVar(plan.id, 'month')],
    env[stripePriceEnvVar(plan.id, 'year')],
    plan.stripePriceId ?? undefined,
  ]
    .map((v) => v?.trim())
    .filter((v): v is string => !!v);
  return [...new Set(ids)];
}

/** Find which plan a Stripe price ID belongs to, if it is a known one. */
export function planForStripePriceId<T extends PlanLike>(
  plans: readonly T[],
  priceId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): T | null {
  if (!priceId) return null;
  return plans.find((p) => knownStripePriceIds(p, env).includes(priceId)) ?? null;
}

/**
 * Which endpoint the Billing page must call for a plan switch.
 * Free (downgrade) and Owner (platform-admin comp grant — the plan is
 * only listed for platform admins) go through PUT /api/subscriptions,
 * where decidePlanSwitch enforces who may do what. Everything else is
 * a purchase and goes through Stripe Checkout, which rejects the
 * Owner plan unconditionally (owner_plan_platform_only) — routing
 * Owner there made the comp grant unreachable from the UI (Dec 26,
 * 2026: Muhammad, platform admin + 2FA, could not assign Owner to
 * Nexvar Lab Inc.).
 */
export function billingSwitchRoute(plan: { id: string; name?: string | null }): 'direct' | 'checkout' {
  return plan.id === 'plan_free' || isOwnerPlan(plan) ? 'direct' : 'checkout';
}

// ─── Plan-switch decision ────────────────────────────────────────────

export type PlanSwitchAction =
  | 'noop' // already on this plan
  | 'direct' // safe to apply in our DB right now (free downgrade, no Stripe sub)
  | 'comp_grant' // platform admin explicitly granting a plan without payment
  | 'checkout_required' // must pay via Stripe Checkout first
  | 'portal_required' // must change/cancel the existing Stripe subscription in the portal
  | 'forbidden';

export interface PlanSwitchDecision {
  action: PlanSwitchAction;
  httpStatus: number;
  code: string;
  message: string;
  /** DB fields to write when action is 'direct' or 'comp_grant'. */
  update?: {
    planId: string;
    status: 'active' | 'canceled';
    trialEndsAt: null;
    canceledAt: Date | null;
  };
  /** Set when a comp/direct change leaves a Stripe subscription billing. */
  stripeWarning?: string;
}

export function decidePlanSwitch(input: {
  currentPlan: PlanLike;
  targetPlan: PlanLike;
  currentStatus: string;
  stripeSubscriptionId: string | null | undefined;
  isPlatformAdmin: boolean;
  now?: Date;
}): PlanSwitchDecision {
  const { currentPlan, targetPlan, currentStatus, isPlatformAdmin } = input;
  const now = input.now ?? new Date();
  const hasStripeSub = !!input.stripeSubscriptionId;
  const stripeLive = hasStripeSub && ['active', 'past_due', 'trialing'].includes(currentStatus);
  const stripeWarning = stripeLive
    ? 'This company still has a live Stripe subscription that will keep billing until it is canceled in Stripe.'
    : undefined;

  if (currentPlan.id === targetPlan.id) {
    return { action: 'noop', httpStatus: 200, code: 'already_on_plan', message: 'Already on this plan.' };
  }

  // Platform-admin comp grant: the ONLY non-payment route onto a paid
  // or Owner plan, and the mechanism that keeps Muhammad's/Syed-type
  // comps working. Also covers an admin moving a company back to free.
  if (isPlatformAdmin) {
    const toFree = !isPaidPlan(targetPlan) && !isOwnerPlan(targetPlan);
    return {
      action: 'comp_grant',
      httpStatus: 200,
      code: 'comp_grant',
      message: `Granted ${targetPlan.name ?? targetPlan.id} (platform-admin comp).`,
      update: {
        planId: targetPlan.id,
        status: toFree ? 'canceled' : 'active',
        trialEndsAt: null,
        canceledAt: toFree ? now : null,
      },
      stripeWarning,
    };
  }

  if (isOwnerPlan(targetPlan)) {
    return {
      action: 'forbidden',
      httpStatus: 403,
      code: 'owner_plan_platform_only',
      message: 'The Owner plan can only be assigned by a platform administrator.',
    };
  }

  // Combo is bought in Nexvar Pay and assigned by provisioning; a
  // self-serve switch onto it here would grant the bundle unpaid.
  // (Platform-admin comp above remains the deliberate exception.)
  if (isComboPlan(targetPlan)) {
    return {
      action: 'forbidden',
      httpStatus: 403,
      code: 'combo_checkout_via_nexvar_pay',
      message:
        'The Books + Payroll Combo is purchased through Nexvar Pay, where one subscription covers both apps. It cannot be switched to directly in LedgerPro.',
    };
  }

  if (isPaidPlan(targetPlan)) {
    // Upgrade, downgrade-to-cheaper-paid, or trial→paid: all require
    // payment. With a live Stripe subscription the change must happen
    // on THAT subscription (portal) — a fresh Checkout would create a
    // second subscription and double-bill.
    if (stripeLive) {
      return {
        action: 'portal_required',
        httpStatus: 409,
        code: 'portal_required',
        message:
          'This company already has a Stripe subscription. Change plans in the billing portal so Stripe prorates the difference — switching here would not change what you are charged.',
      };
    }
    return {
      action: 'checkout_required',
      httpStatus: 403,
      code: 'checkout_required',
      message: `The ${targetPlan.name ?? 'paid'} plan requires payment. Complete Stripe Checkout to upgrade; the plan is applied automatically once payment succeeds.`,
    };
  }

  // Target is the free plan: a downgrade/cancel. Direct only when no
  // Stripe subscription would keep charging for a plan no longer held.
  if (stripeLive) {
    return {
      action: 'portal_required',
      httpStatus: 409,
      code: 'portal_required',
      message:
        'Cancel or change your Stripe subscription in the billing portal first, so billing actually stops. Your plan here updates automatically when Stripe confirms.',
    };
  }
  return {
    action: 'direct',
    httpStatus: 200,
    code: 'downgraded_to_free',
    message: `Switched to ${targetPlan.name ?? 'Free Trial'}.`,
    update: { planId: targetPlan.id, status: 'canceled', trialEndsAt: null, canceledAt: now },
  };
}

// ─── Tax configuration ───────────────────────────────────────────────

export type StripeTaxMode = 'off' | 'automatic' | 'manual';

export interface StripeTaxConfig {
  mode: StripeTaxMode;
  /** Manual-mode Stripe Tax Rate IDs (txr_...), empty otherwise. */
  manualTaxRateIds: string[];
  error?: string;
}

/**
 * STRIPE_TAX_MODE: unset/'off' (default — today's behaviour, no tax
 * added) | 'automatic' (Stripe Tax: province-correct GST/HST/PST/QST
 * from the customer's address; RECOMMENDED) | 'manual' (fixed
 * STRIPE_TAX_RATE_IDS applied to every checkout — cannot vary by
 * province, so it over/under-collects outside one province).
 */
export function resolveStripeTaxConfig(
  env: Record<string, string | undefined> = process.env,
): StripeTaxConfig {
  const raw = (env.STRIPE_TAX_MODE ?? 'off').trim().toLowerCase();
  if (raw === '' || raw === 'off' || raw === 'none' || raw === 'disabled') {
    return { mode: 'off', manualTaxRateIds: [] };
  }
  if (raw === 'automatic' || raw === 'stripe_tax' || raw === 'auto') {
    return { mode: 'automatic', manualTaxRateIds: [] };
  }
  if (raw === 'manual') {
    const ids = (env.STRIPE_TAX_RATE_IDS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (ids.length === 0) {
      return {
        mode: 'manual',
        manualTaxRateIds: [],
        error: 'STRIPE_TAX_MODE=manual but STRIPE_TAX_RATE_IDS is empty. Set it to comma-separated Stripe Tax Rate IDs (txr_...), or use STRIPE_TAX_MODE=automatic.',
      };
    }
    return { mode: 'manual', manualTaxRateIds: ids };
  }
  return {
    mode: 'off',
    manualTaxRateIds: [],
    error: `STRIPE_TAX_MODE="${raw}" is not recognised. Use off, automatic, or manual.`,
  };
}

// ─── Checkout session construction ───────────────────────────────────

/**
 * Discriminator stamped on LedgerPro's OWN checkout sessions and
 * subscriptions. LedgerPro and Nexvar Pay share one Stripe account,
 * so both apps' webhook endpoints receive every event; combo
 * checkouts carry app="nexvar-combo" (see src/lib/combo.ts) and
 * LedgerPro's own carry app="ledgerpro", letting each side tell its
 * events from the other's. LedgerPro's webhook only treats
 * "nexvar-combo" as foreign (isComboMetadata), so stamping our own
 * checkouts does not change own-checkout handling.
 */
export const LEDGERPRO_APP_METADATA = 'ledgerpro';

export function buildCheckoutSessionParams(input: {
  companyId: string;
  userId: string;
  plan: PlanLike;
  interval: BillingInterval;
  priceId: string;
  stripeCustomerId: string;
  successUrl: string;
  cancelUrl: string;
  tax: StripeTaxConfig;
}): Stripe.Checkout.SessionCreateParams {
  const { plan, interval, tax } = input;
  const lineItem: Stripe.Checkout.SessionCreateParams.LineItem = {
    price: input.priceId,
    quantity: 1,
  };
  // Manual tax rates attach to the line item. They must never combine
  // with automatic_tax (Stripe rejects the session).
  if (tax.mode === 'manual') lineItem.tax_rates = tax.manualTaxRateIds;

  const params: Stripe.Checkout.SessionCreateParams = {
    customer: input.stripeCustomerId,
    mode: 'subscription',
    line_items: [lineItem],
    client_reference_id: input.companyId,
    metadata: {
      app: LEDGERPRO_APP_METADATA,
      companyId: input.companyId,
      planId: plan.id,
      billingInterval: interval,
      userId: input.userId,
    },
    // Stamp the subscription itself so customer.subscription.updated
    // (portal plan changes) can be matched back to company + plan,
    // and so the shared-account webhooks can tell this subscription
    // apart from a Nexvar Pay / combo one (app discriminator).
    subscription_data: {
      metadata: {
        app: LEDGERPRO_APP_METADATA,
        companyId: input.companyId,
        planId: plan.id,
        billingInterval: interval,
      },
    },
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
  };

  if (tax.mode === 'automatic') {
    // Stripe Tax needs the customer's address to pick the province's
    // GST/HST/PST/QST. We always pass an existing Customer, so
    // customer_update.address='auto' saves the address Checkout
    // collects onto that customer (renewal invoices then tax from it),
    // and billing_address_collection='required' guarantees one is
    // collected. Prices must carry tax_behavior='exclusive' (prices
    // are advertised before tax) and products a tax code — dashboard
    // steps in docs/BILLING-BLOCKERS-CHECKLIST.md.
    params.automatic_tax = { enabled: true };
    params.customer_update = { address: 'auto', name: 'auto' };
    params.billing_address_collection = 'required';
  }
  return params;
}

/**
 * Only same-origin success/cancel URLs are honoured; anything else
 * falls back to the billing page (no open-redirect through Stripe).
 */
export function safeReturnUrl(
  candidate: unknown,
  fallback: string,
  appOrigin: string,
): string {
  if (typeof candidate !== 'string' || !candidate) return fallback;
  try {
    const url = new URL(candidate, appOrigin);
    return url.origin === new URL(appOrigin).origin ? url.toString() : fallback;
  } catch {
    return fallback;
  }
}

// ─── Billing portal configuration ────────────────────────────────────

/**
 * Env var holding this product's Stripe Customer Portal configuration
 * ID (bpc_...). LedgerPro and Nexvar Pay share one Stripe account but
 * need OPPOSITE portal behaviour (LedgerPro: plan-switching ON, the
 * webhook syncs it; Pay: plan-switching OFF, it would desync
 * per-employee pricing), so each product's Vercel project sets this
 * var to its own configuration. Same var name in both projects is
 * fine — the projects are separate.
 */
export const STRIPE_PORTAL_CONFIGURATION_ENV = 'STRIPE_PORTAL_CONFIGURATION_ID';

/**
 * The `configuration` field for billingPortal.sessions.create, or an
 * empty object when the env var is unset/blank (session params then
 * byte-identical to before: Stripe uses the account-default portal
 * configuration). A set-but-malformed value THROWS rather than
 * silently falling back to the default: if Muhammad set the var, he
 * intended a specific portal, and quietly opening a different one
 * (e.g. plan-switching enabled where it must not be) is worse than a
 * loud configuration error.
 */
export function portalConfigurationParams(
  envValue: string | null | undefined,
): { configuration?: string } {
  const id = envValue?.trim();
  if (!id) return {};
  if (!/^bpc_[A-Za-z0-9]+$/.test(id)) {
    throw new Error(
      `${STRIPE_PORTAL_CONFIGURATION_ENV} is set but is not a Stripe portal configuration ID (expected bpc_...). Fix or unset it in Vercel env.`,
    );
  }
  return { configuration: id };
}
