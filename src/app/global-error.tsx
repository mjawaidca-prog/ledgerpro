'use client';

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en">
      <body style={{ fontFamily: 'system-ui, sans-serif', margin: 0, padding: 24, background: '#f8f7f5', color: '#111' }}>
        <div style={{ maxWidth: 520, margin: '48px auto', background: '#fff', border: '1px solid #e5e2dc', borderRadius: 16, padding: 24 }}>
          <h1 style={{ margin: '0 0 8px', fontSize: 18 }}>Something went wrong</h1>
          <p style={{ margin: '0 0 12px', fontSize: 14, color: '#555' }}>
            {error?.message || 'An unexpected error occurred while rendering this page.'}
          </p>
          {error?.digest && (
            <p style={{ margin: '0 0 16px', fontSize: 12, fontFamily: 'monospace', color: '#777' }}>
              Error ID: {error.digest}
            </p>
          )}
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              onClick={reset}
              style={{ padding: '8px 14px', borderRadius: 8, border: 'none', background: '#1f6feb', color: '#fff', cursor: 'pointer', fontSize: 14 }}
            >
              Try again
            </button>
            <a
              href="/reports"
              style={{ padding: '8px 14px', borderRadius: 8, border: '1px solid #d6d2cb', color: '#111', textDecoration: 'none', fontSize: 14 }}
            >
              Back to Reports
            </a>
          </div>
        </div>
      </body>
    </html>
  );
}
