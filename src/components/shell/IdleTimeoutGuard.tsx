'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { signOut, useSession } from 'next-auth/react';
import { clearActiveCompanyCookies } from '@/lib/active-company-cookies';
import {
  IDLE_SIGNOUT_KEY,
  LAST_ACTIVITY_KEY,
  effectiveLastActivity,
  formatCountdown,
  idleState,
  msUntilSignOut,
  shouldRecordActivity,
} from '@/lib/idle-timeout';

const ACTIVITY_EVENTS = [
  'pointerdown',
  'mousemove',
  'keydown',
  'touchstart',
  'scroll',
  'wheel',
] as const;

/**
 * Idle auto-logout for signed-in areas: warning modal after 25 minutes
 * without activity, sign-out at 30 minutes. Activity in any tab counts
 * (last-activity timestamp in localStorage + storage events). While the
 * warning is up, only the explicit "Stay signed in" button resets the
 * clock — stray mouse movement doesn't silently dismiss it. Typing in a
 * form is activity, so an actively-typing user never reaches the warning.
 */
export function IdleTimeoutGuard() {
  const { status } = useSession();
  const [warning, setWarning] = useState(false);
  const [countdownMs, setCountdownMs] = useState(0);
  const lastActivityRef = useRef<number>(Date.now());
  const lastRecordedRef = useRef<number>(0);
  const warningRef = useRef(false);
  const signingOutRef = useRef(false);

  const recordActivity = useCallback((at: number) => {
    lastActivityRef.current = at;
    if (shouldRecordActivity(lastRecordedRef.current, at)) {
      lastRecordedRef.current = at;
      try {
        window.localStorage.setItem(LAST_ACTIVITY_KEY, String(at));
      } catch {
        // Storage unavailable (private mode etc.) — this tab still works.
      }
    }
  }, []);

  const doSignOut = useCallback(() => {
    if (signingOutRef.current) return;
    signingOutRef.current = true;
    try {
      // Tell other tabs to leave too, instead of sitting on stale data.
      window.localStorage.setItem(IDLE_SIGNOUT_KEY, String(Date.now()));
      window.localStorage.removeItem(LAST_ACTIVITY_KEY);
    } catch {
      // ignore
    }
    clearActiveCompanyCookies();
    void signOut({ callbackUrl: '/login?reason=idle' });
  }, []);

  const staySignedIn = useCallback(() => {
    warningRef.current = false;
    setWarning(false);
    recordActivity(Date.now());
  }, [recordActivity]);

  useEffect(() => {
    if (status !== 'authenticated') return;

    // Start the clock from the newest activity any tab recorded, but
    // never from before this sign-in was observed — a stale timestamp
    // from a previous session must not sign a fresh login straight out.
    const now = Date.now();
    const stored = effectiveLastActivity(now, safeGet(LAST_ACTIVITY_KEY));
    lastActivityRef.current = Math.max(stored, now - 60_000);
    recordActivity(lastActivityRef.current);

    const onActivity = () => {
      if (warningRef.current || signingOutRef.current) return;
      recordActivity(Date.now());
    };
    for (const event of ACTIVITY_EVENTS) {
      window.addEventListener(event, onActivity, { passive: true });
    }

    const onStorage = (e: StorageEvent) => {
      if (e.key === IDLE_SIGNOUT_KEY && e.newValue) {
        doSignOut();
        return;
      }
      if (e.key === LAST_ACTIVITY_KEY && e.newValue) {
        const other = Number(e.newValue);
        if (Number.isFinite(other) && other > lastActivityRef.current) {
          lastActivityRef.current = other;
          if (warningRef.current) {
            // The user chose "Stay signed in" (or is active) in another
            // tab — that counts here too.
            warningRef.current = false;
            setWarning(false);
          }
        }
      }
    };
    window.addEventListener('storage', onStorage);

    const tick = () => {
      if (signingOutRef.current) return;
      // Re-read storage each tick: background tabs throttle timers and
      // may miss storage events, but timestamps don't lie. This also
      // makes a laptop slept past the timeout sign out on wake.
      const last = effectiveLastActivity(lastActivityRef.current, safeGet(LAST_ACTIVITY_KEY));
      lastActivityRef.current = last;
      const state = idleState(last, Date.now());
      if (state === 'expired') {
        doSignOut();
      } else if (state === 'warning') {
        warningRef.current = true;
        setWarning(true);
        setCountdownMs(msUntilSignOut(last, Date.now()));
      } else if (warningRef.current) {
        warningRef.current = false;
        setWarning(false);
      }
    };
    const interval = window.setInterval(tick, 1000);
    tick();

    return () => {
      for (const event of ACTIVITY_EVENTS) {
        window.removeEventListener(event, onActivity);
      }
      window.removeEventListener('storage', onStorage);
      window.clearInterval(interval);
    };
  }, [status, recordActivity, doSignOut]);

  if (status !== 'authenticated' || !warning) return null;

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 px-4"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="idle-warning-title"
    >
      <div className="w-full max-w-[400px] rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-6 shadow-[var(--shadow-lg)]">
        <h2 id="idle-warning-title" className="text-lg font-bold text-[var(--text-strong)]">
          Still there?
        </h2>
        <p className="mt-2 text-sm text-[var(--text-muted)]">
          You&apos;ll be signed out in{' '}
          <span className="font-mono font-semibold text-[var(--text-strong)]">
            {formatCountdown(countdownMs)}
          </span>{' '}
          due to inactivity. Unsaved changes may be lost.
        </p>
        <div className="mt-5 flex gap-3">
          <button
            type="button"
            onClick={staySignedIn}
            autoFocus
            className="flex-1 rounded-lg bg-[var(--primary)] px-4 py-2.5 text-sm font-semibold text-white"
          >
            Stay signed in
          </button>
          <button
            type="button"
            onClick={doSignOut}
            className="flex-1 rounded-lg border border-[var(--border)] px-4 py-2.5 text-sm font-semibold text-[var(--text-strong)]"
          >
            Sign out now
          </button>
        </div>
      </div>
    </div>
  );
}

function safeGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
