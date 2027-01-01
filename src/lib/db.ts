import { PrismaClient } from '@prisma/client';

export const SLOW_QUERY_THRESHOLD_MS = 500;

/**
 * Structured slow-query warning. Deliberately logs ONLY model, action and
 * duration — never query arguments/params, SQL text, or any row data, so no
 * client PII can leak into logs.
 */
export function reportSlowQuery(model: string | undefined, action: string, durationMs: number): void {
  if (durationMs <= SLOW_QUERY_THRESHOLD_MS) return;
  console.warn(
    JSON.stringify({
      level: 'warn',
      event: 'slow_query',
      model: model ?? null,
      action,
      durationMs: Math.round(durationMs),
    })
  );
}

function createPrismaClient(): PrismaClient {
  // Defense-in-depth: never invoke PrismaClient.$extends() inside a browser
  // bundle (which throws synchronously at module evaluation time and blanks
  // the page before React or error boundaries can mount).
  if (typeof window !== 'undefined') {
    return undefined as unknown as PrismaClient;
  }
  const client = new PrismaClient().$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          const startedAt = performance.now();
          try {
            return await query(args);
          } finally {
            // Timing/logging must never change query behaviour or mask errors.
            try {
              reportSlowQuery(model, operation, performance.now() - startedAt);
            } catch {
              // ignore logging failures
            }
          }
        },
      },
    },
  });
  // The extension only wraps operations for timing; the public surface is
  // unchanged. Cast back to PrismaClient so existing callers, transaction
  // callbacks and `typeof db` unions keep their current types.
  return client as unknown as PrismaClient;
}

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

export const db = globalForPrisma.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = db;
