'use client';

import { useEffect } from 'react';
import Link from 'next/link';

export default function GlobalRouteError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('App route error:', {
      message: error?.message,
      digest: error?.digest ?? null,
    });
  }, [error]);

  return (
    <div className="min-h-screen flex items-center justify-center bg-[var(--bg,#f8f7f5)] p-6">
      <div className="max-w-lg w-full rounded-2xl border border-[var(--border,#e5e2dc)] bg-[var(--surface,#fff)] p-6 shadow-sm">
        <h1 className="text-lg font-semibold text-[var(--text-strong,#111)]">
          Something went wrong loading this page
        </h1>
        <p className="mt-2 text-sm text-[var(--text-muted,#555)]">
          {error?.message || 'An unexpected error occurred. Try reloading the page.'}
        </p>
        {error?.digest && (
          <p className="mt-2 font-mono text-xs text-[var(--text-faint,#888)]">
            Error ID: {error.digest}
          </p>
        )}
        <div className="mt-5 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={reset}
            className="rounded-lg bg-[var(--primary,#1f6feb)] px-4 py-2 text-sm font-medium text-white"
          >
            Try again
          </button>
          <Link
            href="/dashboard"
            className="rounded-lg border border-[var(--border,#d6d2cb)] px-4 py-2 text-sm font-medium text-[var(--text,#222)] no-underline"
          >
            Go to Dashboard
          </Link>
        </div>
      </div>
    </div>
  );
}
