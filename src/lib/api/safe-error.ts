import { NextResponse } from 'next/server';
import { ZodError } from 'zod';

/**
 * Batch 2A error scrubbing. Intentional domain errors (4xx status + stable
 * code, e.g. filed_period_locked, fx_validation, tax errors) and Zod
 * validation keep their message/code. Everything else is logged server-side
 * and returned as a generic fallback — raw Prisma/Stripe/internal messages
 * never reach the client.
 */
export function safeErrorResponse(err: unknown, fallback = 'Request failed', status = 500) {
  if (err instanceof ZodError) {
    return NextResponse.json(
      { error: 'Validation failed', code: 'validation_error', details: err.flatten() },
      { status: 400 },
    );
  }
  const e = err as { code?: unknown; status?: unknown; message?: unknown } | null;
  if (
    e && typeof e === 'object' &&
    typeof e.code === 'string' && e.code.length > 0 &&
    typeof e.status === 'number' && e.status >= 400 && e.status < 500 &&
    typeof e.message === 'string'
  ) {
    return NextResponse.json({ error: e.message, code: e.code }, { status: e.status });
  }
  console.error('[api] unhandled error:', err);
  return NextResponse.json({ error: fallback }, { status });
}
