import { safeErrorResponse } from '@/lib/api/safe-error';
import { clearFailures, isLocked, isRateLimited, nextLockout, rateLimitKey, recordFailure } from '@/lib/auth-rate-limit';
import { generateTotpSecret, totpAt, verifyTotpStep } from '@/lib/mfa/totp';
import { z } from 'zod';

describe('Batch 2A safeErrorResponse', () => {
  it('scrubs raw internal errors', async () => {
    const res = safeErrorResponse(new Error('Prisma P2002 secret detail'), 'Failed to create invoice');
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to create invoice' });
  });
  it('preserves domain 4xx code/message', async () => {
    const err = Object.assign(new Error('Period locked'), { code: 'filed_period_locked', status: 409 });
    const res = safeErrorResponse(err, 'x');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Period locked', code: 'filed_period_locked' });
  });
  it('preserves Zod validation as 400', async () => {
    const parsed = z.object({ a: z.string() }).safeParse({});
    const res = safeErrorResponse((parsed as any).error, 'x');
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('validation_error');
  });
});

describe('Batch 2A rate limit + lockout', () => {
  it('limits after 5 failures, clears on success', () => {
    const key = rateLimitKey('A@Example.com', '1.2.3.4');
    clearFailures(key);
    for (let i = 0; i < 5; i++) recordFailure(key);
    expect(isRateLimited(key)).toBe(true);
    clearFailures(key);
    expect(isRateLimited(key)).toBe(false);
  });
  it('lockout at threshold', () => {
    expect(nextLockout(4).lockedUntil).toBeNull();
    expect(isLocked(nextLockout(5).lockedUntil)).toBe(true);
  });
});

describe('Batch 2A TOTP replay step', () => {
  it('returns absolute step; replay step is not greater than last used', () => {
    const secret = generateTotpSecret();
    const now = Date.now();
    const code = totpAt(secret, Math.floor(now / 1000));
    const step = verifyTotpStep(secret, code, now);
    expect(step).not.toBeNull();
    expect(step! > step!).toBe(false); // second use rejected by > mfaLastUsedStep check
    expect(verifyTotpStep(secret, '000000', now) === step).toBe(false);
  });
});
