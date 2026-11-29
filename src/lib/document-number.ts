import { Prisma } from '@prisma/client';

/**
 * Sequential, per-company document numbers for invoices and bills.
 *
 * Invoice and Bill ids ARE the user-visible document numbers
 * (`INV-0001`, `BILL-0001`, `EXP-0001`) and the tables' primary keys.
 * They used to be drawn at random from a 9,000-value pool
 * (`Math.floor(Math.random() * 9000) + 1000`), so collisions on the
 * primary key became likely after only ~100 documents platform-wide
 * and a colliding create failed with an unhandled P2002.
 *
 * The scheme now: within a company, the next number for a prefix is
 * one more than the highest numeric suffix already in use for that
 * prefix. Ids that do not end in a plain number — the reviewed-tax
 * flow's deterministic `INV-<sha256>` ids, the public API's
 * `INV-<uuid>` ids, backup-restore's remapped ids — never match the
 * numeric pattern and do not disturb the sequence.
 *
 * Concurrency: two simultaneous creates can read the same maximum.
 * The create therefore runs inside a transaction wrapped in
 * {@link withUniqueIdRetry}; the loser hits P2002, its transaction
 * (document + journal posting) rolls back in full, and the retry
 * recomputes the next number from the now-committed rows.
 */

export type DocumentNumberPrefix = 'INV' | 'BILL' | 'EXP';

/**
 * Pure: compute the next sequential id for `prefix` from the ids a
 * company already uses. Non-numeric suffixes are ignored; the number
 * is zero-padded to at least 4 digits and grows past 9999 naturally
 * (`INV-9999` → `INV-10000`).
 */
export function nextDocumentId(existingIds: readonly string[], prefix: DocumentNumberPrefix): string {
  const head = `${prefix}-`;
  let max = 0;
  for (const id of existingIds) {
    if (!id.startsWith(head)) continue;
    const suffix = id.slice(head.length);
    if (!/^\d+$/.test(suffix)) continue;
    const value = Number.parseInt(suffix, 10);
    if (Number.isSafeInteger(value) && value > max) max = value;
  }
  return `${head}${String(max + 1).padStart(4, '0')}`;
}

/** True when `error` is a Prisma unique-constraint violation (P2002). */
export function isUniqueConstraintViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/**
 * Run `attempt`, retrying from the start whenever it fails with a
 * P2002 unique-constraint violation, up to `maxAttempts` total tries.
 * The attempt MUST be safe to re-run as a whole — wrap it in a
 * database transaction so a failed attempt leaves nothing behind
 * (no half-posted journals, no orphaned documents).
 */
export async function withUniqueIdRetry<T>(attempt: () => Promise<T>, maxAttempts = 5): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      return await attempt();
    } catch (error) {
      if (!isUniqueConstraintViolation(error)) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

/** Next sequential invoice id for a company, read through `client`. */
export async function allocateInvoiceId(client: Prisma.TransactionClient, companyId: string): Promise<string> {
  const rows = await client.invoice.findMany({
    where: { companyId, id: { startsWith: 'INV-' } },
    select: { id: true },
  });
  return nextDocumentId(rows.map((row) => row.id), 'INV');
}

/** Next sequential bill/expense id for a company, read through `client`. */
export async function allocateBillId(
  client: Prisma.TransactionClient,
  companyId: string,
  kind: 'bill' | 'expense',
): Promise<string> {
  const prefix: DocumentNumberPrefix = kind === 'bill' ? 'BILL' : 'EXP';
  const rows = await client.bill.findMany({
    where: { companyId, id: { startsWith: `${prefix}-` } },
    select: { id: true },
  });
  return nextDocumentId(rows.map((row) => row.id), prefix);
}
