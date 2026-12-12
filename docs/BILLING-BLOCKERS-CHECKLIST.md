# Billing blockers — finish checklist (Dec 12, 2026)

Local code fixes for the LedgerPro product blockers found in the
sales-pack verification. **Nothing here is live until the steps below
are done.** Deploying the code alone changes no prices, collects no
tax, and creates no Stripe objects: tax is `STRIPE_TAX_MODE`-gated
(off by default) and annual checkout returns a clear 400 until the
annual price env vars exist.

## What the code now does

1. **Plan-switch hole closed.** `PUT /api/subscriptions` no longer
   applies paid plans directly. Paid target → `403 checkout_required`
   (or `409 portal_required` when a live Stripe subscription exists,
   so nobody is double-billed or keeps paying for a plan they left).
   Free downgrade applies directly only with no live Stripe
   subscription. Platform-admin comp grants (Owner $0 plan, partner/
   client comps) still work. The webhook applies the paid plan after
   payment, rejects unpaid/unknown/price-mismatched checkouts, syncs
   portal plan changes, and drops canceled subscriptions to the free
   plan. Rules live in `src/lib/billing.ts` (`decidePlanSwitch`).
2. **Annual checkout wired.** Billing page has a Monthly/Annual
   toggle; `POST /api/stripe/checkout` accepts
   `interval: 'month' | 'year'`. Annual = 10× monthly.
3. **Tax at checkout wired, off by default.** `STRIPE_TAX_MODE`:
   `off` (default, today's behaviour) · `automatic` (Stripe Tax —
   recommended) · `manual` (fixed `STRIPE_TAX_RATE_IDS`).

## Decision for Muhammad: how tax is collected

**Recommendation: Stripe Tax (`automatic`).** Prices are advertised
before tax, and the correct rate depends on the customer's province
(5% GST in AB/BC/MB/QC/SK/territories, 13% HST ON, 14% HST NS,
15% HST NB/NL/PE, plus 7% PST BC/MB, 6% PST SK, 9.975% QST QC —
whether PST/QST must be collected depends on registration/thresholds
in each province, which is exactly what Stripe Tax registrations
encode). Manual tax rates apply ONE fixed rate to every checkout
regardless of province, so they over-collect in some provinces and
under-collect in others; they exist in code only as a fallback.
Stripe Tax charges a per-transaction fee (check current pricing in
the dashboard) — that is the cost of province-correct collection.
**Commission base = collected revenue BEFORE tax** either way; tax
collected is held for remittance and is never commissionable.

### Stripe dashboard steps for `automatic` (Muhammad, ~15 min)

1. Stripe Dashboard → **Tax** → complete setup: origin address
   (Calgary business address), preset tax behaviour **exclusive**
   (prices are before tax), preset product tax code **Software as a
   Service** if offered.
2. **Tax → Registrations → Add registration**: Canada GST/HST with
   the GST/HST registration number. Add PST (BC, SK, MB) and QST
   (QC) registrations **only if/when actually registered** (or
   thresholds met) in those provinces — Stripe Tax collects only
   where a registration exists.
3. **Products**: on each LedgerPro product (Basic/Pro/Enterprise)
   set tax code `txcd_10103001` (Software as a Service). The updated
   `prisma/stripe-setup.ts` does this if prices are created by script.
4. **Prices**: every price used at checkout must have
   `tax_behavior = exclusive` and currency **CAD** (table below).
   Existing monthly prices: verify currency + tax_behavior in the
   dashboard — the old setup script created USD prices with no tax
   behaviour, so do not assume the stored `Plan.stripePriceId` values
   are CAD/exclusive. If they are not, create corrected prices and
   point `STRIPE_PRICE_<PLAN>_MONTHLY` at them (env wins over the DB
   value; no DB edit needed).
5. **Billing → Customer portal — create TWO configurations** (one
   Stripe account, opposite behaviour per product; approved Dec 12,
   2026). Read-only check Dec 12: NO portal configuration exists on
   the account yet.
   - **LedgerPro configuration**: cancellation, payment method,
     invoices ON; **plan switching ON** with the LedgerPro
     products/prices (monthly + annual), since existing subscribers
     change plans there and the webhook syncs them; tax ID / address
     collection if offered. Copy its `bpc_...` ID into
     `STRIPE_PORTAL_CONFIGURATION_ID` in the **LedgerPro** Vercel
     project.
   - **Nexvar Pay configuration**: cancellation, payment method,
     invoices ON; **plan switching OFF** (a portal switch would
     desync Company.plan / per-employee pricing). Copy its `bpc_...`
     ID into `STRIPE_PORTAL_CONFIGURATION_ID` in the **Pay** Vercel
     project (same var name, separate project).
   - Fallback: env unset/blank in a product = Stripe account-default
     configuration, exactly as before this change. A set-but-invalid
     value errors loudly instead of silently opening the wrong
     portal. Redeploy each product after setting its var.
6. Vercel → LedgerPro project → Settings → Environment Variables
   (Production): set the annual price IDs (below) and
   `STRIPE_TAX_MODE=automatic`. Redeploy.
7. Test in Stripe **test mode** first if possible (test keys +
   test prices + an Ontario and an Alberta address: expect 13% HST
   and 5% GST lines), then one live checkout refunded/canceled.
8. Existing subscribers are NOT retroactively taxed: Stripe Tax
   applies to new checkouts (and portal changes that create new
   subscription items). Decide separately whether/when to migrate
   existing subscriptions; their renewal invoices stay untaxed until
   then. Flag this to the accountant for GST/HST filing.

### Manual fallback (not recommended)

Create Tax Rates in Stripe (Products → Tax rates, e.g. GST 5%
exclusive), set `STRIPE_TAX_MODE=manual` and
`STRIPE_TAX_RATE_IDS=txr_...,txr_...` in Vercel, redeploy. Every
customer pays that same rate regardless of province.

## Exact Stripe prices to create (do not exist yet)

All: currency **CAD**, `tax_behavior: exclusive`, recurring, product
tax code `txcd_10103001`. Create in dashboard (Products → Add price)
or by running the updated `prisma/stripe-setup.ts` with Muhammad's
go (it find-or-creates by lookup key and prints the env vars).

| Product | Amount (before tax) | Interval | Lookup key | Env var to set in Vercel |
|---|---|---|---|---|
| Ledger Pro — Basic | $29.00 | month | `ledgerpro_basic_monthly` | `STRIPE_PRICE_BASIC_MONTHLY` (only if replacing DB price) |
| Ledger Pro — Basic | $290.00 | year | `ledgerpro_basic_annual` | `STRIPE_PRICE_BASIC_ANNUAL` |
| Ledger Pro — Pro | $79.00 | month | `ledgerpro_pro_monthly` | `STRIPE_PRICE_PRO_MONTHLY` (only if replacing DB price) |
| Ledger Pro — Pro | $790.00 | year | `ledgerpro_pro_annual` | `STRIPE_PRICE_PRO_ANNUAL` |
| Ledger Pro — Enterprise | $199.00 | month | `ledgerpro_enterprise_monthly` | `STRIPE_PRICE_ENTERPRISE_MONTHLY` (only if replacing DB price) |
| Ledger Pro — Enterprise | $1,990.00 | year | `ledgerpro_enterprise_annual` | `STRIPE_PRICE_ENTERPRISE_ANNUAL` |

Also verify the webhook endpoint in Stripe (Developers → Webhooks)
is subscribed to `checkout.session.completed`,
`customer.subscription.updated`, `customer.subscription.deleted`
and that `STRIPE_WEBHOOK_SECRET` in Vercel matches it.

## Magic Inbox finish checklist

Verified locally Dec 12, 2026: synthetic Brevo payload → attachment
downloaded by DownloadToken → receipt stored in inbox → match
proposed only (human confirms). Brevo inbound webhook already exists
(id `2722003`, domain `inbox.nexvarlab.com`, URL
`https://ledgerpro.nexvarlab.com/api/receipts/inbound`, event
`inboundEmailProcessed` — read-only check via the Brevo connector).
What remains is configuration + one live test:

1. Vercel → LedgerPro → Environment Variables (Production): save
   `BREVO_API_KEY` (Muhammad pastes it himself; never through chat).
2. Set `RECEIPT_INBOX_DOMAIN=inbox.nexvarlab.com` (this is also the
   code default, but set it explicitly so it survives a domain move).
   Optional defence-in-depth: `RECEIPT_INBOUND_SECRET` — only if the
   Brevo webhook URL is also updated to send it
   (`?secret=...` or `x-ledgerpro-inbound-secret` header); setting
   the env var alone would reject every delivery.
3. Redeploy production.
4. Send ONE fresh test email with a PDF/image receipt attached to a
   company's `receipts+<token>@inbox.nexvarlab.com` address (shown in
   Settings/receipts inbox UI).
5. Confirm in-app: receipt appears in the Receipts inbox, fields
   read, and a bank-transaction match is proposed (not auto-linked).
   Only then may Magic Inbox be claimed in sales material.

## Env vars summary (Vercel Production)

| Var | Purpose | When |
|---|---|---|
| `STRIPE_PRICE_BASIC_ANNUAL` / `STRIPE_PRICE_PRO_ANNUAL` / `STRIPE_PRICE_ENTERPRISE_ANNUAL` | Annual checkout | With annual price creation |
| `STRIPE_PRICE_<PLAN>_MONTHLY` | Replace stored monthly price (CAD/exclusive fix) | If dashboard check shows USD/unspecified |
| `STRIPE_TAX_MODE` | `off` (default) / `automatic` / `manual` | After Stripe Tax setup |
| `STRIPE_TAX_RATE_IDS` | Manual-mode txr_ IDs | Only for manual mode |
| `STRIPE_PORTAL_CONFIGURATION_ID` | LedgerPro portal config (bpc_..., plan-switch ON); Pay sets its own in its project | With portal creation; unset = account default |
| `BREVO_API_KEY` | Magic Inbox attachment download | Before live inbox test |
| `RECEIPT_INBOX_DOMAIN` | `inbox.nexvarlab.com` | With BREVO_API_KEY |
