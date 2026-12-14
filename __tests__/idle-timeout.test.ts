import {
  ACTIVITY_THROTTLE_MS,
  IDLE_TIMEOUT_MS,
  IDLE_WARNING_MS,
  effectiveLastActivity,
  formatCountdown,
  idleState,
  msUntilSignOut,
  parseLastActivity,
  shouldRecordActivity,
} from '@/lib/idle-timeout';

const T0 = 1_800_000_000_000; // fixed epoch ms
const MIN = 60_000;

describe('idle auto-logout policy', () => {
  it('warns at 25 minutes and signs out at 30', () => {
    expect(IDLE_WARNING_MS).toBe(25 * MIN);
    expect(IDLE_TIMEOUT_MS).toBe(30 * MIN);
  });

  it('is active before the warning threshold', () => {
    expect(idleState(T0, T0)).toBe('active');
    expect(idleState(T0, T0 + 24 * MIN + 59_000)).toBe('active');
  });

  it('warns from 25 minutes up to the timeout', () => {
    expect(idleState(T0, T0 + 25 * MIN)).toBe('warning');
    expect(idleState(T0, T0 + 29 * MIN + 59_000)).toBe('warning');
  });

  it('expires at 30 minutes and stays expired (slept laptop)', () => {
    expect(idleState(T0, T0 + 30 * MIN)).toBe('expired');
    expect(idleState(T0, T0 + 12 * 60 * MIN)).toBe('expired');
  });

  it('activity resets the clock', () => {
    const lastActivity = T0 + 29 * MIN; // typed at minute 29
    expect(idleState(lastActivity, T0 + 30 * MIN)).toBe('active');
  });

  it('counts down to sign-out, floored at zero', () => {
    expect(msUntilSignOut(T0, T0 + 25 * MIN)).toBe(5 * MIN);
    expect(msUntilSignOut(T0, T0 + 45 * MIN)).toBe(0);
  });

  it('formats the countdown', () => {
    expect(formatCountdown(5 * MIN)).toBe('5:00');
    expect(formatCountdown(4 * MIN + 59_000)).toBe('4:59');
    expect(formatCountdown(9_000)).toBe('0:09');
    expect(formatCountdown(0)).toBe('0:00');
    expect(formatCountdown(-5_000)).toBe('0:00');
  });

  it('activity in another tab counts (newest timestamp wins)', () => {
    const own = T0;
    const otherTab = String(T0 + 20 * MIN);
    expect(effectiveLastActivity(own, otherTab)).toBe(T0 + 20 * MIN);
    // ...so at T0+30min this tab is only 10 minutes idle, not expired.
    expect(idleState(effectiveLastActivity(own, otherTab), T0 + 30 * MIN)).toBe('active');
  });

  it('ignores stale or corrupt stored timestamps', () => {
    expect(effectiveLastActivity(T0, String(T0 - 60 * MIN))).toBe(T0);
    expect(effectiveLastActivity(T0, null)).toBe(T0);
    expect(effectiveLastActivity(T0, 'not-a-number')).toBe(T0);
    expect(parseLastActivity('')).toBeNull();
    expect(parseLastActivity('-5')).toBeNull();
    expect(parseLastActivity(String(T0))).toBe(T0);
  });

  it('throttles activity recording', () => {
    expect(shouldRecordActivity(T0, T0 + ACTIVITY_THROTTLE_MS - 1)).toBe(false);
    expect(shouldRecordActivity(T0, T0 + ACTIVITY_THROTTLE_MS)).toBe(true);
  });
});
