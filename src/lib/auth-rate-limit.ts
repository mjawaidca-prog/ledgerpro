/**
 * Batch 2A brute-force throttling for credentials + MFA.
 * Two layers: (1) this in-memory sliding window keyed by email+IP (fast,
 * per-instance), (2) DB lockout counters on User in auth.ts (authoritative
 * across instances). Success clears both.
 */
export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;
export const MFA_MAX_FAILURES = 5;

const buckets = new Map<string, number[]>();

export function rateLimitKey(email: string, ip?: string | null): string {
  return `${email.trim().toLowerCase()}|${ip || 'unknown'}`;
}

/** True when the key has hit the failure cap inside the window. */
export function isRateLimited(key: string, now = Date.now()): boolean {
  const hits = (buckets.get(key) ?? []).filter((t) => now - t < LOGIN_WINDOW_MS);
  buckets.set(key, hits);
  return hits.length >= LOGIN_MAX_FAILURES;
}

export function recordFailure(key: string, now = Date.now()): void {
  const hits = (buckets.get(key) ?? []).filter((t) => now - t < LOGIN_WINDOW_MS);
  hits.push(now);
  buckets.set(key, hits);
  if (buckets.size > 10000) buckets.clear(); // bound memory under spray
}

export function clearFailures(key: string): void {
  buckets.delete(key);
}

/** Next lockout state after a DB-counted failure. */
export function nextLockout(count: number, now = new Date()) {
  return count >= LOGIN_MAX_FAILURES
    ? { lockedUntil: new Date(now.getTime() + LOGIN_LOCKOUT_MS) }
    : { lockedUntil: null as Date | null };
}
export function isLocked(lockedUntil: Date | null | undefined, now = new Date()): boolean {
  return !!lockedUntil && lockedUntil.getTime() > now.getTime();
}
