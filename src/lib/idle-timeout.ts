// Idle auto-logout policy for signed-in LedgerPro areas.
//
// Pure logic only (no DOM) so it is unit-testable; the React guard in
// src/components/shell/IdleTimeoutGuard.tsx wires it to real activity.

/** Sign out after this long with no user activity. */
export const IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes

/** Show the "still there?" warning this long after last activity. */
export const IDLE_WARNING_MS = 25 * 60 * 1000; // 25 minutes (5 min warning)

/** localStorage key holding the last-activity timestamp (ms epoch).
 *  Shared across tabs: activity in any tab counts for all of them. */
export const LAST_ACTIVITY_KEY = 'lp-last-activity';

/** localStorage key used to broadcast an idle sign-out to other tabs. */
export const IDLE_SIGNOUT_KEY = 'lp-idle-signout';

/** Don't write activity to storage more often than this. */
export const ACTIVITY_THROTTLE_MS = 1000;

export type IdleState = 'active' | 'warning' | 'expired';

export function idleState(lastActivityAt: number, now: number): IdleState {
  const idleFor = now - lastActivityAt;
  if (idleFor >= IDLE_TIMEOUT_MS) return 'expired';
  if (idleFor >= IDLE_WARNING_MS) return 'warning';
  return 'active';
}

/** Milliseconds until idle sign-out (0 once expired). */
export function msUntilSignOut(lastActivityAt: number, now: number): number {
  return Math.max(0, IDLE_TIMEOUT_MS - (now - lastActivityAt));
}

/** "4:59" style countdown for the warning modal. */
export function formatCountdown(ms: number): string {
  const totalSeconds = Math.ceil(Math.max(0, ms) / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** Parse a stored last-activity value; null when absent/corrupt. */
export function parseLastActivity(raw: string | null): number | null {
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * The effective last-activity time is the newest of this tab's own
 * activity and what other tabs recorded — activity anywhere counts.
 */
export function effectiveLastActivity(
  ownLastActivityAt: number,
  storedRaw: string | null,
): number {
  const stored = parseLastActivity(storedRaw);
  return stored !== null && stored > ownLastActivityAt ? stored : ownLastActivityAt;
}

/** Whether a new activity event should be recorded now (throttle). */
export function shouldRecordActivity(lastRecordedAt: number, now: number): boolean {
  return now - lastRecordedAt >= ACTIVITY_THROTTLE_MS;
}
