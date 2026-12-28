import { NextAuthOptions } from 'next-auth';
import { PrismaAdapter } from '@auth/prisma-adapter';
import CredentialsProvider from 'next-auth/providers/credentials';
import { db } from '@/lib/db';
import { compare } from 'bcryptjs';
import { verifyTotpStep } from '@/lib/mfa/totp';
import { clearFailures, isLocked, isRateLimited, nextLockout, rateLimitKey, recordFailure } from '@/lib/auth-rate-limit';
import { decryptTotpSecret } from '@/lib/mfa/secret-crypto';
import { consumeBackupCode } from '@/lib/mfa/backup-codes';

// Extend the built-in session types for multi-company
declare module 'next-auth' {
  interface Session {
    user: {
      id: string;
      email: string;
      name: string;
      image?: string;
      activeCompanyId: string | null;
      activeCompanyName: string | null;
      availableCompanies: { id: string; name: string; role: string }[];
    };
  }
}

declare module 'next-auth/jwt' {
  interface JWT {
    activeCompanyId: string | null;
    activeCompanyName: string | null;
    availableCompanies: { id: string; name: string; role: string }[];
  }
}

export const authOptions: NextAuthOptions = {
  adapter: PrismaAdapter(db) as any,
  session: {
    strategy: 'jwt',
    // Was unset = NextAuth's 30-day default, so a session stayed signed
    // in effectively indefinitely (found Dec 14, 2026: still signed in
    // after overnight inactivity). Cap the token at 12 hours; the
    // client-side idle guard (25-min warning / 30-min sign-out, see
    // IdleTimeoutGuard) handles inactivity. updateAge refreshes the
    // token on session access at most every 15 minutes, so an actively
    // used session rolls forward but never lives 30 days untouched.
    maxAge: 12 * 60 * 60,
    updateAge: 15 * 60,
  },
  pages: {
    signIn: '/login',
    error: '/login',
  },
  providers: [
    CredentialsProvider({
      name: 'credentials',
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
        code: { label: 'Authentication code (MFA)', type: 'text' },
      },
      async authorize(credentials, req) {
        if (!credentials?.email || !credentials?.password) {
          throw new Error('Email and password are required');
        }

        const ip = (req?.headers as any)?.['x-forwarded-for']?.split(',')[0]?.trim() || null;
        const rlKey = rateLimitKey(credentials.email, ip);
        if (isRateLimited(rlKey)) throw new Error('Too many failed attempts. Try again later.');

        const user = await db.user.findFirst({
          where: { email: { equals: credentials.email.trim().toLowerCase(), mode: 'insensitive' } },
          include: {
            memberships: {
              include: { company: true },
            },
          },
        });

        if (!user || !user.passwordHash) {
          recordFailure(rlKey);
          throw new Error('Invalid email or password');
        }
        if (isLocked((user as any).loginLockedUntil)) {
          throw new Error('Too many failed attempts. Try again later.');
        }

        const isValid = await compare(credentials.password, user.passwordHash);
        if (!isValid) {
          recordFailure(rlKey);
          const count = ((user as any).loginFailedCount ?? 0) + 1;
          await Promise.resolve(db.user.update({ where: { id: user.id }, data: { loginFailedCount: count, loginLockedUntil: nextLockout(count).lockedUntil } as any })).catch(() => {});
          throw new Error('Invalid email or password');
        }

        // ── MFA: a second step after a correct password ──
        // Some clients serialize an absent code as the literal string
        // "undefined"/"null" — treat those as no code, so the MFA step
        // triggers instead of failing as an invalid backup code.
        const rawCode = typeof credentials.code === 'string' ? credentials.code.trim() : '';
        const code = rawCode === 'undefined' || rawCode === 'null' ? '' : rawCode;
        if (user.mfaEnabled) {
          if (!code) {
            // The login page catches this and shows the code step. It does
            // NOT reveal MFA status for wrong passwords — we are here only
            // after a correct password.
            throw new Error('MFA_REQUIRED');
          }
          if (isLocked((user as any).mfaLockedUntil)) throw new Error('Too many failed attempts. Try again later.');
          let authorized: boolean;
          let remainingHashes = user.mfaBackupCodes;
          let totpStepUsed: number | null = null;
          if (/^\d{6}$/.test(code)) {
            if (!user.mfaSecretEncrypted) throw new Error('MFA data is missing. Contact support.');
            totpStepUsed = verifyTotpStep(decryptTotpSecret(user.mfaSecretEncrypted), code);
            // Replay prevention: a step at/below the last accepted step is dead,
            // even inside the ±1 tolerance window.
            authorized = totpStepUsed !== null && totpStepUsed > (((user as any).mfaLastUsedStep as number | null) ?? -1);
          } else {
            const consumed = consumeBackupCode(user.mfaBackupCodes, code);
            authorized = consumed.valid;
            remainingHashes = consumed.remainingHashes;
          }
          if (!authorized) {
            recordFailure(rlKey);
            const count = ((user as any).mfaFailedCount ?? 0) + 1;
            await Promise.resolve(db.user.update({ where: { id: user.id }, data: { mfaFailedCount: count, mfaLockedUntil: nextLockout(count).lockedUntil } as any })).catch(() => {});
            throw new Error('Invalid authentication code');
          }
          if (totpStepUsed !== null) {
            // Atomic claim of this step: concurrent replay loses.
            const claimed = await db.user.updateMany({
              where: { id: user.id, OR: [{ mfaLastUsedStep: null }, { mfaLastUsedStep: { lt: totpStepUsed } }] } as any,
              data: { mfaLastUsedStep: totpStepUsed } as any,
            });
            if (claimed.count !== 1) throw new Error('Invalid authentication code');
          }
          if (remainingHashes.length !== user.mfaBackupCodes.length) {
            // Atomic consume: only succeeds if the stored array is still
            // exactly what we read — a concurrent replay of the same code
            // loses the race and is rejected.
            const consumed = await db.user.updateMany({
              where: { id: user.id, mfaBackupCodes: { equals: user.mfaBackupCodes } },
              data: { mfaBackupCodes: remainingHashes },
            });
            if (consumed.count !== 1) throw new Error('Invalid authentication code');
          }
        }

        clearFailures(rlKey);
        await Promise.resolve(db.user.update({ where: { id: user.id }, data: { loginFailedCount: 0, loginLockedUntil: null, mfaFailedCount: 0, mfaLockedUntil: null } as any })).catch(() => {});

        // Get first company (or null if no memberships)
        const primaryMembership = user.memberships[0] || null;

        return {
          id: user.id,
          email: user.email,
          name: user.name,
          image: user.image,
          mfaEnabled: user.mfaEnabled,
          activeCompanyId: primaryMembership?.company?.id || null,
          activeCompanyName: primaryMembership?.company?.name || null,
          availableCompanies: user.memberships.map((m) => ({
            id: m.company.id,
            name: m.company.name,
            role: m.role,
          })),
        };
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user, trigger }) {
      if (user) {
        token.id = user.id;
        token.mfaEnabled = (user as any).mfaEnabled === true;
        token.activeCompanyId = (user as any).activeCompanyId;
        token.activeCompanyName = (user as any).activeCompanyName;
        token.availableCompanies = (user as any).availableCompanies || [];
        // Migration: carry forward old format for backward compatibility
        token.companyId = (user as any).activeCompanyId || (user as any).companyId;
        token.companyName = (user as any).activeCompanyName || (user as any).companyName;
      } else if (trigger === 'update' && token.id) {
        // availableCompanies is otherwise frozen at sign-in time — refresh it
        // on demand (client calls session.update()) after actions like adding
        // a new company, so it doesn't look like a foreign company the next
        // time the active-company cookie is validated against this list.
        const memberships = await db.membership.findMany({
          where: { userId: token.id as string },
          include: { company: { select: { id: true, name: true } } },
          orderBy: { createdAt: 'asc' },
        });
        token.availableCompanies = memberships.map((m) => ({
          id: m.company.id,
          name: m.company.name,
          role: m.role,
        }));
      }
      return token;
    },
    async session({ session, token }) {
      session.user.id = token.id as string;
      (session.user as any).mfaEnabled = token.mfaEnabled === true;
      session.user.activeCompanyId = (token.activeCompanyId || token.companyId) as string | null;
      session.user.activeCompanyName = (token.activeCompanyName || token.companyName) as string | null;
      session.user.availableCompanies = (token.availableCompanies as any[]) || [];
      // Migration: preserve old fields for backward compat
      (session.user as any).companyId = (token.activeCompanyId || token.companyId) as string | null;
      (session.user as any).companyName = (token.activeCompanyName || token.companyName) as string | null;
      return session;
    },
  },
};

export async function getServerSession() {
  const { getServerSession: getSession } = await import('next-auth');
  return getSession(authOptions);
}
