'use client';

import { useEffect, useState } from 'react';
import { signIn } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { Button } from '@/components/ui/Button';
import { Alert } from '@/components/ui/Alert';
import { Loader2 } from 'lucide-react';

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [step, setStep] = useState<'password' | 'code'>('password');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [idleNotice, setIdleNotice] = useState(false);

  useEffect(() => {
    // Read from the URL directly (not useSearchParams) to avoid a
    // Suspense boundary requirement on this page.
    if (new URLSearchParams(window.location.search).get('reason') === 'idle') {
      setIdleNotice(true);
    }
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);

    const result = await signIn('credentials', {
      email,
      password,
      // Only send the code field on the code step. Passing `code: undefined`
      // here makes NextAuth serialize it as the literal string "undefined",
      // which the server treats as a (bad) backup code and rejects the
      // sign-in before the MFA step can trigger.
      ...(step === 'code' ? { code } : {}),
      redirect: false,
    });

    setLoading(false);

    if (result?.error) {
      if (result.error === 'MFA_REQUIRED') {
        setStep('code');
        return;
      }
      if (step === 'code') {
        setError('That authentication code is not valid. Try again, or use a backup code.');
        return;
      }
      setError('Invalid email or password. Please try again.');
      return;
    }

    router.push('/dashboard');
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-[var(--app-bg)] px-4">
      <div className="w-full max-w-[440px]">
        {/* Logo */}
        <div className="text-center mb-10">
          <div className="inline-flex items-center gap-3 mb-4">
            <div className="w-12 h-12 rounded-xl bg-[var(--dark)] text-white grid place-items-center font-bold text-xl shadow-[0_18px_38px_-24px_rgba(179,38,30,.5)]">
              L
            </div>
            <span className="text-2xl font-bold tracking-[-0.02em] text-[var(--text-strong)]">
              Ledger<span className="text-[var(--primary)]">Pro</span>
            </span>
            <div className="text-[10px] text-[var(--text-faint)] font-mono mt-1">by Nexvar Lab Inc.</div>
          </div>
          <p className="text-sm text-[var(--text-muted)]">Sign in to your account</p>
        </div>

        {/* Card */}
        <div className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl shadow-[var(--shadow-lg)] p-8">
          {idleNotice && !error && (
            <Alert variant="info" className="mb-6">
              You were signed out due to inactivity. Sign in again to continue.
            </Alert>
          )}
          {error && (
            <Alert variant="danger" className="mb-6">
              {error}
            </Alert>
          )}

          <form onSubmit={handleSubmit} className="space-y-5">
            <div className="field">
              <label>Email address</label>
              <input
                type="email"
                className="input"
                placeholder="rosa@northwindtrading.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                autoFocus
              />
            </div>

            <div className="field">
              <label>Password</label>
              <input
                type="password"
                className="input"
                placeholder="Enter your password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </div>

            {step === 'code' && (
              <div className="field">
                <label>Authentication code</label>
                <input
                  type="text"
                  className="input font-mono"
                  placeholder="6-digit code or backup code"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  required
                  autoComplete="one-time-code"
                />
                <p className="text-xs text-[var(--text-muted)] mt-1.5">
                  Enter the 6-digit code from your authenticator app, or one of your backup codes.
                </p>
              </div>
            )}

            <Button type="submit" className="w-full mt-2" size="lg" disabled={loading}>
              {loading ? (
                <Loader2 size={18} className="animate-spin" />
              ) : (
                step === 'code' ? 'Verify & Sign In' : 'Sign In'
              )}
            </Button>
          </form>
        </div>

        <p className="text-center text-xs text-[var(--text-muted)] mt-4">
          <a href="/forgot-password" className="text-[var(--text-faint)] hover:text-[var(--accent)]">
            Forgot password?
          </a>
          <span className="mx-2 text-[var(--border)]">|</span>
          Don&apos;t have an account?{' '}
          <Link href="/register" className="text-[var(--accent)] hover:text-[var(--primary)] font-medium">
            Create free account
          </Link>
        </p>
        <p className="text-center text-xs text-[var(--text-faint)] mt-6">
          LedgerPro by Nexvar Lab Inc.
        </p>
      </div>
    </div>
  );
}
