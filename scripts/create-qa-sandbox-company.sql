-- Operator-only QA Sandbox fixture (idempotent, non-destructive).
-- Creates a fictional Canadian corporation with:
--   - Non-calendar Fiscal Year (Apr 1 – Mar 31)
--   - Active 90-day Free Trial subscription
--   - Complete Tax Setup (2300 Output + 2310 ITC Recoverable mapped, active reviewed AB registration)
--   - 2 Financial Accounts (Chequing 1010 + Business Credit Card 2100)
--   - Sample unposted To Review transactions (Service Revenue via Interac e-Transfer, Meals, Office Supplies, Bank Fees)
--
-- Usage: Replace REPLACE_WITH_VERIFIED_EXISTING_OWNER_ID with an existing User.id
-- and execute in Supabase SQL Editor. Never expose via an API route.
-- Never touches any real client company data.

DO $qa_sandbox$
DECLARE
  owner_id text := 'REPLACE_WITH_VERIFIED_EXISTING_OWNER_ID';
  company_id text;
  prefix text;
  free_plan text;
  fy_start timestamp := make_timestamp(EXTRACT(YEAR FROM CURRENT_DATE)::int - CASE WHEN EXTRACT(MONTH FROM CURRENT_DATE) < 4 THEN 1 ELSE 0 END, 4, 1, 0, 0, 0);
  fy_end timestamp;
  opening_id text;
BEGIN
  IF owner_id = 'REPLACE_WITH_VERIFIED_EXISTING_OWNER_ID'
     OR NOT EXISTS (SELECT 1 FROM "User" WHERE id = owner_id) THEN
    RAISE EXCEPTION 'Supply a verified existing owner User.id';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('ledgerpro-qa-sandbox-v1:' || owner_id, 0));
  prefix := 'qa_sandbox_v1_' || md5(owner_id);
  company_id := prefix || '_company';
  fy_end := fy_start + interval '1 year' - interval '1 day';

  IF EXISTS (SELECT 1 FROM "Company" WHERE id = company_id) THEN
    -- Keep existing sandbox company usable by extending trial if expired.
    UPDATE "Subscription"
       SET status = 'trialing',
           "trialEndsAt" = GREATEST(COALESCE("trialEndsAt", now()), now() + interval '90 days'),
           "updatedAt" = now()
     WHERE "companyId" = company_id;
    RAISE NOTICE 'QA Sandbox already exists: %. Trial refreshed if needed.', company_id;
    RETURN;
  END IF;

  SELECT id INTO free_plan FROM "Plan"
   WHERE "monthlyPrice" = 0 AND "annualPrice" = 0
   ORDER BY id LIMIT 1;
  IF free_plan IS NULL THEN
    RAISE EXCEPTION 'Expected zero-price Free Trial plan is missing';
  END IF;

  INSERT INTO "Company" (
    id, name, "legalName", "fiscalYearStart", "fiscalYearEnd",
    "businessType", province, "businessNumber", "gstNumber",
    currency, locale, timezone, "onboardingComplete",
    "enabledCurrencies", "apiAccessEnabled", "updatedAt"
  ) VALUES (
    company_id,
    'LedgerPro QA Sandbox — Northern Pines Ltd.',
    'FICTIONAL QA SANDBOX — NOT A REGISTERED BUSINESS',
    fy_start,
    fy_end,
    'corporation',
    'AB',
    '999999999',
    '999999999RT0001',
    'CAD',
    'en-CA',
    'America/Edmonton',
    true,
    ARRAY['CAD'],
    false,
    now()
  );

  INSERT INTO "Membership" (id, "userId", "companyId", role, "updatedAt")
  VALUES (prefix || '_owner', owner_id, company_id, 'owner', now());

  INSERT INTO "Subscription" (
    id, "companyId", "planId", status,
    "trialEndsAt", "currentPeriodStart", "currentPeriodEnd", "updatedAt"
  ) VALUES (
    prefix || '_subscription', company_id, free_plan, 'trialing',
    now() + interval '90 days', now(), now() + interval '90 days', now()
  );

  INSERT INTO "ChartOfAccount" (id, "companyId", code, name, type, "subType", balance, "updatedAt")
  SELECT prefix || '_gl_' || code, company_id, code, name, type::"GLType",
         subtype::"AccountSubType", balance, now()
  FROM (VALUES
    ('1010', 'QA Operating Chequing', 'asset', 'current_asset', 15000),
    ('1100', 'Accounts Receivable', 'asset', 'current_asset', 0),
    ('2100', 'QA Business Credit Card', 'liability', 'current_liability', 0),
    ('2200', 'Accounts Payable', 'liability', 'current_liability', 0),
    ('2300', 'GST/HST Payable', 'liability', 'current_liability', 0),
    ('2310', 'GST/HST Paid on Purchases (ITC)', 'asset', 'current_asset', 0),
    ('3000', 'Share Capital', 'equity', 'common_shares', 15000),
    ('3100', 'Retained Earnings', 'equity', 'retained_earnings', 0),
    ('4100', 'Service Revenue', 'income', NULL, 0),
    ('6400', 'Utilities', 'expense', NULL, 0),
    ('6700', 'Meals & Entertainment', 'expense', NULL, 0),
    ('6800', 'Office Supplies', 'expense', NULL, 0),
    ('6900', 'Bank Fees', 'expense', NULL, 0)
  ) AS chart(code, name, type, subtype, balance);

  INSERT INTO "FinancialAccount" (
    id, "companyId", name, kind, institution, mask,
    currency, "currentBalance", "glAccountCode", "syncStatus", "updatedAt"
  ) VALUES
    (prefix || '_bank_chq', company_id, 'QA Chequing (··1010)', 'checking', 'RBC', '1010', 'CAD', 15000, '1010', 'manual', now()),
    (prefix || '_bank_cc', company_id, 'QA Mastercard (··2100)', 'creditcard', 'RBC', '2100', 'CAD', 0, '2100', 'manual', now());

  -- Complete Tax Configuration (2300 Output + 2310 ITC mapped)
  INSERT INTO "CompanyTaxConfiguration" (
    id, "companyId", enabled, "defaultPriceMode", "requireJurisdictionEvidence",
    "gstHstOutputAccountId", "gstHstRecoverableAccountId",
    "configuredById", "configuredAt", "updatedAt"
  ) VALUES (
    prefix || '_tax_cfg', company_id, true, 'inclusive', false,
    prefix || '_gl_2300', prefix || '_gl_2310',
    owner_id, now(), now()
  );

  -- Active, reviewed AB annual GST/HST registration aligned to Apr 1 FY
  INSERT INTO "CompanyTaxRegistration" (
    id, "companyId", regime, "registrationNumber", province, method,
    "filingFrequency", "validFrom", active, "reviewedById", "reviewedAt", "updatedAt"
  ) VALUES (
    prefix || '_tax_reg', company_id, 'gst_hst', '999999999RT0001', 'AB', 'regular',
    'annual', fy_start, true, owner_id, now(), now()
  );

  -- Balanced opening journal
  opening_id := prefix || '_opening';
  INSERT INTO "JournalEntry" (id, "companyId", "entryDate", description, "sourceType", "sourceId", "createdBy")
  VALUES (opening_id, company_id, fy_start, 'QA Sandbox opening capital', 'manual', prefix || '_opening', owner_id);
  INSERT INTO "JournalLine" (id, "journalEntryId", "glAccountCode", description, debit, credit)
  VALUES
    (prefix || '_line_cash', opening_id, '1010', 'Opening cash', 15000, 0),
    (prefix || '_line_cap', opening_id, '3000', 'Opening share capital', 0, 15000);

  -- Unposted To Review rows for QA testing of smart defaults, bulk categorize, and Post-to-GL gate
  INSERT INTO "Transaction" (id, "companyId", "financialAccountId", date, description, amount, status, source, "updatedAt")
  VALUES
    (prefix || '_tx_rev', company_id, prefix || '_bank_chq', CURRENT_DATE, 'INTERAC E-TRANSFER CUSTOMER PAYMENT', 1050.00, 'toreview', 'manual', now()),
    (prefix || '_tx_meals', company_id, prefix || '_bank_cc', CURRENT_DATE, 'BISTRO CLIENT LUNCH TRANSFER', -105.00, 'toreview', 'manual', now()),
    (prefix || '_tx_office', company_id, prefix || '_bank_cc', CURRENT_DATE, 'STAPLES OFFICE SUPPLIES', -52.50, 'toreview', 'manual', now()),
    (prefix || '_tx_fee', company_id, prefix || '_bank_chq', CURRENT_DATE, 'MONTHLY ACCOUNT SERVICE FEE', -15.00, 'toreview', 'manual', now());

  INSERT INTO "AuditLog" (id, "companyId", "userId", action, "entityType", "entityId", metadata)
  VALUES (prefix || '_audit', company_id, owner_id, 'qa_sandbox.create.v1', 'company', company_id, '{"fixtureVersion":1,"fictional":true}'::jsonb);

  RAISE NOTICE 'Created QA Sandbox company: %', company_id;
END
$qa_sandbox$;
