'use client';

import { SessionProvider as NextAuthSessionProvider } from 'next-auth/react';
import { IdleTimeoutGuard } from './IdleTimeoutGuard';

export function SessionProvider({ children }: { children: React.ReactNode }) {
  return (
    <NextAuthSessionProvider>
      <IdleTimeoutGuard />
      {children}
    </NextAuthSessionProvider>
  );
}
