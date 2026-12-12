/**
 * Programmatic Stripe setup — creates Products & Prices via the Stripe API.
 * Called from seed-prod.ts (or can be run standalone: npx tsx prisma/stripe-setup.ts)
 *
 * Dec 12, 2026 blocker fix: prices are CAD (the old script created USD
 * prices), tax_behavior='exclusive' (advertised prices are BEFORE tax),
 * products carry the SaaS tax code for Stripe Tax, and each plan gets
 * BOTH a monthly and an annual (10x monthly) price. The monthly price
 * ID is stored on the Plan row; the annual price ID is printed as the
 * STRIPE_PRICE_<PLAN>_ANNUAL env var to set in Vercel (annual has no DB
 * column). Tax collection itself stays OFF until STRIPE_TAX_MODE is set
 * — see docs/BILLING-BLOCKERS-CHECKLIST.md. Do not run this against the
 * live account without Muhammad's go: it creates real Stripe prices.
 */
import Stripe from 'stripe';
import { PrismaClient } from '@prisma/client';

const db = new PrismaClient();

interface PlanDef {
  id: string;
  name: string;
  description: string;
  monthlyPrice: number; // CAD dollars, before tax
  annualPrice: number; // CAD dollars, before tax (10x monthly)
}

const PAID_PLANS: PlanDef[] = [
  {
    id: 'plan_basic',
    name: 'Basic',
    description: 'Essential accounting for solo entrepreneurs. 2 users, CSV + PDF export, full reports.',
    monthlyPrice: 29,
    annualPrice: 290,
  },
  {
    id: 'plan_pro',
    name: 'Pro',
    description: 'Growing businesses — 10 users, 5 companies, bank feeds, custom reports, priority support.',
    monthlyPrice: 79,
    annualPrice: 790,
  },
  {
    id: 'plan_enterprise',
    name: 'Enterprise',
    description: 'Scale without limits — 50 users, 25 companies, unlimited transactions, white label, API access.',
    monthlyPrice: 199,
    annualPrice: 1990,
  },
];

export async function setupStripeProducts() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) {
    console.log('  ⏭  Stripe not configured — skipping product setup (set STRIPE_SECRET_KEY)');
    return;
  }

  const stripe = new Stripe(key);
  console.log('  🔗 Connected to Stripe — creating products & prices...\n');

  for (const plan of PAID_PLANS) {
    // Create or update the Stripe Product
    let product: Stripe.Product;
    const productName = `Ledger Pro — ${plan.name}`;

    // Search for existing product
    const existingProducts = await stripe.products.search({
      query: `name:"${productName}"`,
      limit: 1,
    });

    if (existingProducts.data.length > 0) {
      product = existingProducts.data[0];
      // Update description if needed
      product = await stripe.products.update(product.id, {
        description: plan.description,
        tax_code: 'txcd_10103001', // Software as a Service (SaaS)
      });
      console.log(`  📦 ${plan.name}: found existing product ${product.id}`);
    } else {
      product = await stripe.products.create({
        name: productName,
        description: plan.description,
        tax_code: 'txcd_10103001', // Software as a Service (SaaS)
      });
      console.log(`  📦 ${plan.name}: created product ${product.id}`);
    }

    // Monthly + annual prices: CAD, before tax (tax_behavior
    // exclusive), stable lookup keys. Find-or-create by lookup key so
    // re-running never duplicates prices, and an existing monthly
    // price no longer skips annual creation (the Dec 12, 2026 gap).
    const slug = plan.id.replace(/^plan_/, '');
    const ensurePrice = async (interval: 'month' | 'year', dollars: number) => {
      const lookupKey = `ledgerpro_${slug}_${interval === 'year' ? 'annual' : 'monthly'}`;
      const found = await stripe.prices.list({ lookup_keys: [lookupKey], active: true, limit: 1 });
      const existing = found.data[0];
      if (
        existing &&
        existing.unit_amount === Math.round(dollars * 100) &&
        existing.currency === 'cad' &&
        existing.tax_behavior === 'exclusive'
      ) {
        console.log(`  ✓ ${plan.name} ${interval}: price ${existing.id} already exists (${lookupKey})`);
        return existing;
      }
      const created = await stripe.prices.create({
        product: product.id,
        unit_amount: Math.round(dollars * 100),
        currency: 'cad',
        recurring: { interval },
        tax_behavior: 'exclusive',
        lookup_key: lookupKey,
        transfer_lookup_key: true,
        metadata: { planId: plan.id, planName: plan.name, billingInterval: interval },
      });
      console.log(`  💰 ${plan.name} ${interval}: created price ${created.id} — $${dollars} CAD before tax`);
      return created;
    };

    const monthly = await ensurePrice('month', plan.monthlyPrice);
    const annual = await ensurePrice('year', plan.annualPrice);
    console.log(`     → set env STRIPE_PRICE_${slug.toUpperCase()}_ANNUAL=${annual.id}`);
    await db.plan.update({ where: { id: plan.id }, data: { stripePriceId: monthly.id } });
    console.log(`  ✅ ${plan.name}: Plan.stripePriceId → ${monthly.id}\n`);
  }

  console.log('  🎉 Stripe setup complete.\n');
}

// Allow running standalone: npx tsx prisma/stripe-setup.ts
if (require.main === module) {
  setupStripeProducts()
    .catch(console.error)
    .finally(() => db.$disconnect());
}
