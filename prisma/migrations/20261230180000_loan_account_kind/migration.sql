-- Loan financial accounts: allows Plaid loan/line-of-credit feeds (e.g. term loans,
-- auto loans, equipment loans) to map to a dedicated liability FinancialAccount
-- instead of being forced into Cash/Checking or left permanently unlinked.
ALTER TYPE "AccountKind" ADD VALUE IF NOT EXISTS 'loan';
