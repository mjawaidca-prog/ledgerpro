-- Magic Inbox + receipt match proposals (Dec 2026): each company gets
-- an email-in receipt address (receipts+<token>@<inbound domain>); the
-- token lives on Company so the address stays displayable in Settings.
-- ReceiptMatchRejection records receipt→transaction pairings a
-- reviewer dismissed so they are never proposed again.
-- Additive only; no existing table, column, or row is touched.
-- Apply by hand (PR #49 procedure): run in the Supabase SQL Editor,
-- then record this file in _prisma_migrations with its SHA-256.

-- AlterTable
ALTER TABLE "Company" ADD COLUMN "receiptInboxToken" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Company_receiptInboxToken_key" ON "Company"("receiptInboxToken");

-- CreateTable
CREATE TABLE "ReceiptMatchRejection" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "receiptId" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "reason" TEXT,
    "decidedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReceiptMatchRejection_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ReceiptMatchRejection_receiptId_transactionId_key" ON "ReceiptMatchRejection"("receiptId", "transactionId");

-- CreateIndex
CREATE INDEX "ReceiptMatchRejection_companyId_receiptId_idx" ON "ReceiptMatchRejection"("companyId", "receiptId");

-- AddForeignKey
ALTER TABLE "ReceiptMatchRejection" ADD CONSTRAINT "ReceiptMatchRejection_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReceiptMatchRejection" ADD CONSTRAINT "ReceiptMatchRejection_receiptId_fkey" FOREIGN KEY ("receiptId") REFERENCES "Receipt"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReceiptMatchRejection" ADD CONSTRAINT "ReceiptMatchRejection_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "Transaction"("id") ON DELETE CASCADE ON UPDATE CASCADE;
