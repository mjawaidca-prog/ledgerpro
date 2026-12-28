-- Security hardening (additive only; no rows altered):
-- 1. Indexes for journal-line lookups and transaction status/date scans.
-- 2. Row Level Security default-deny on every public table except
--    _prisma_migrations, so Supabase PostgREST anon/authenticated roles
--    cannot read tenant data directly. Prisma connects as the table
--    owner / service role and bypasses RLS, so app queries are unaffected.
--    Confirm no external client queries PostgREST with the anon key
--    before deploying this migration.
CREATE INDEX IF NOT EXISTS "JournalLine_journalEntryId_idx" ON "JournalLine" ("journalEntryId");
CREATE INDEX IF NOT EXISTS "Transaction_companyId_status_date_idx" ON "Transaction" ("companyId", "status", "date");

DO $$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.tablename);
  END LOOP;
END $$;
