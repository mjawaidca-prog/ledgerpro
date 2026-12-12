-- LedgerPro + Nexvar Pay Combo (Dec 12, 2026): payroll-sync-only API
-- entitlement on Plan, plus the hidden plan_combo row the combo
-- provisioning endpoint assigns. Additive + idempotent only: existing
-- plans, subscriptions, and customers are untouched (payrollSync
-- defaults false everywhere; plan_combo is inserted, never updated
-- over an existing row).
-- Apply by hand (PR #49 procedure): run in the Supabase SQL Editor,
-- then record this file in _prisma_migrations with its SHA-256.
-- Apply BEFORE deploying code that reads Plan.payrollSync, and before
-- NEXT_PUBLIC_COMBO_ENABLED / COMBO_PROVISIONING_SECRET are set.

-- AlterTable
ALTER TABLE "Plan" ADD COLUMN IF NOT EXISTS "payrollSync" BOOLEAN NOT NULL DEFAULT false;

-- Combo plan row: Basic-level books (2 users, 1 company, full reports)
-- + bank feeds + payroll sync. Sold only as the $45/mo bundle through
-- Nexvar Pay checkout (metadata app=nexvar-combo); monthlyPrice /
-- annualPrice are the advertised bundle prices for display, and there
-- is deliberately NO stripePriceId — LedgerPro never checks this plan
-- out itself. csvExport/pdfReports mirror Basic; apiAccess stays
-- false (payrollSync is the narrower entitlement).
INSERT INTO "Plan" (
    "id", "name", "stripePriceId", "monthlyPrice", "annualPrice",
    "maxUsers", "maxCompanies", "maxTransactions", "maxBankAccounts",
    "csvExport", "pdfReports", "bankFeeds", "customReports",
    "prioritySupport", "whiteLabel", "apiAccess", "payrollSync",
    "createdAt", "updatedAt"
) VALUES (
    'plan_combo', 'Combo', NULL, 45, 450,
    2, 1, 1000, 3,
    true, true, true, false,
    false, false, false, true,
    CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
)
ON CONFLICT ("id") DO NOTHING;
