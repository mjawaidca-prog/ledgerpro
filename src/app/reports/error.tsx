'use client';

import { useEffect } from 'react';
import Link from 'next/link';
import { AlertTriangle, ArrowLeft, RefreshCw } from 'lucide-react';
import { AppShell } from '@/components/shell/AppShell';

export default function ReportsError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('Reports route error:', {
      message: error?.message,
      digest: error?.digest ?? null,
    });
  }, [error]);

  return (
    <AppShell>
      <div className="max-w-xl mx-auto my-12 rounded-2xl border border-[var(--danger)]/30 bg-[var(--surface)] p-6 shadow-[var(--shadow-sm)]">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--danger)]/10 text-[var(--danger)]">
            <AlertTriangle size={20} />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="text-base font-semibold text-[var(--text-strong)]">
              This report could not be rendered
            </h1>
            <p className="mt-1 text-sm text-[var(--text-muted)]">
              {error?.message || 'An unexpected client error occurred while rendering this report.'}
            </p>
            {error?.digest && (
              <p className="mt-2 font-mono text-xs text-[var(--text-faint)]">
                Error ID: {error.digest}
              </p>
            )}
            <div className="mt-5 flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={reset}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--primary)] px-3.5 py-2 text-sm font-medium text-white hover:brightness-95"
              >
                <RefreshCw size={14} /> Try again
              </button>
              <Link
                href="/reports"
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] px-3.5 py-2 text-sm font-medium text-[var(--text)] hover:bg-[var(--surface-2)] no-underline"
              >
                <ArrowLeft size={14} /> Back to Reports
              </Link>
            </div>
          </div>
        </div>
      </div>
    </AppShell>
  );
}
