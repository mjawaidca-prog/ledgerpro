import { withAuth } from 'next-auth/middleware';
import { NextResponse } from 'next/server';

const PUBLIC_MARKETING_PATHS = ['/', '/home', '/features', '/guides', '/pricing', '/faq', '/about', '/privacy', '/terms', '/intercompany-accounting'];

export function isPublicPath(pathname: string) {
  return (
    pathname === '/login' ||
    pathname === '/register' ||
    pathname === '/forgot-password' ||
    pathname === '/reset-password' ||
    pathname === '/onboarding' ||
    pathname.startsWith('/register/verify') ||
    pathname.startsWith('/api/auth') ||
    // /api/v1 authenticates with API keys, not the dashboard session. It must
    // stay outside withAuth AND outside the /api/ header injection below, so
    // v1 routes never receive x-company-id/x-user-id derived from the
    // dashboard's active-company cookie.
    pathname.startsWith('/api/v1') ||
    // The Plaid webhook authenticates with its own signature verification
    // JWT — no dashboard session involved.
    pathname.startsWith('/api/plaid/webhook') ||
    // The Stripe webhook authenticates with Stripe's own signature
    // verification (constructEvent in the route) — no dashboard session
    // involved. Without this exemption withAuth 307-redirects Stripe's
    // deliveries to the sign-in page and no event ever lands (Nov 28 –
    // Dec 1, 2026: 11/11 failed, incl. Syed's checkout completions).
    pathname === '/api/stripe/webhook' ||
    // Cron performs its own CRON_SECRET check; it has no dashboard cookie.
    pathname === '/api/plaid/sync-cron' ||
    pathname === '/api/fx/sync-cron' ||
    pathname === '/api/import-reminders/check' ||
    // Combo provision authenticates with the shared x-combo-secret header
    // (Nexvar Pay server-to-server) — no dashboard session.
    pathname === '/api/combo/provision' ||
    pathname === '/api/webhooks/deliver-cron' ||
    // "Add from phone": the capture page and its upload endpoint
    // authenticate with the short-lived link token (upload-only, one
    // company) — there is deliberately no session on the phone. The
    // link-MINTING endpoint (/api/receipts/phone-link) stays protected.
    pathname.startsWith('/receipt-capture') ||
    pathname.startsWith('/api/receipts/phone-upload') ||
    // Magic Inbox: the inbound-email endpoint authenticates with the
    // per-company address token (plus an optional shared secret) — the
    // sending email provider has no dashboard session. Without this
    // exemption withAuth would 307 the provider's POSTs to the sign-in
    // page and emailed receipts would silently never land — the same
    // failure the Stripe webhook had Nov 28 – Dec 1, 2026. The
    // address-minting endpoint (/api/receipts/inbox-address) stays
    // protected.
    pathname === '/api/receipts/inbound' ||
    // The landing-page lead form is public by design: the endpoint does its
    // own validation + honeypot spam check and only sends an email — there is
    // deliberately no session on a marketing form.
    pathname === '/api/leads' ||
    pathname === '/robots.txt' ||
    pathname === '/sitemap.xml' ||
    pathname.startsWith('/opengraph-image') ||
    pathname.startsWith('/features/') ||
    pathname.startsWith('/guides/') ||
    // Public guide screenshots are fictional Prairie Peak training data and
    // must be readable by search crawlers and signed-out guide readers. Only
    // this static help-image prefix is public; the in-product /help stays gated.
    pathname.startsWith('/help-images/') ||
    // Landing-page proof figures (synthetic sample journals) are public for
    // the same reason as the guide screenshots above.
    pathname.startsWith('/images/') ||
    PUBLIC_MARKETING_PATHS.includes(pathname)
  );
}

export default withAuth(
  function middleware(req) {
    const { pathname } = req.nextUrl;
    const token = req.nextauth.token;

    if (isPublicPath(pathname)) {
      if (pathname.startsWith('/api/')) {
        const requestHeaders = new Headers(req.headers);
      // Never trust client-supplied tenant headers — strip, then re-inject
      // only from the authenticated token / active-company cookie.
      requestHeaders.delete('x-company-id');
      requestHeaders.delete('x-user-id');
        requestHeaders.delete('x-company-id');
        requestHeaders.delete('x-user-id');
        return NextResponse.next({ request: { headers: requestHeaders } });
      }
      return NextResponse.next();
    }

    // API routes: inject companyId + userId headers for tenant isolation
    if (pathname.startsWith('/api/')) {
      const requestHeaders = new Headers(req.headers);
      // Never trust client-supplied tenant headers — strip, then re-inject
      // only from the authenticated token / active-company cookie.
      requestHeaders.delete('x-company-id');
      requestHeaders.delete('x-user-id');

      // Priority 1: cookie (set by company switch)
      const cookieCompanyId = req.cookies.get('lp-active-company-id')?.value;

      // Priority 2: JWT token
      const jwtCompanyId = (token as any)?.activeCompanyId || (token as any)?.companyId;

      const effectiveCompanyId = cookieCompanyId || jwtCompanyId;

      if (effectiveCompanyId) {
        requestHeaders.set('x-company-id', effectiveCompanyId as string);
      }
      if (token?.id || (token as any)?.sub) {
        requestHeaders.set('x-user-id', (token?.id || (token as any)?.sub) as string);
      }

      return NextResponse.next({
        request: { headers: requestHeaders },
      });
    }

    // For page routes: if there's a cookie with a different company, pass it through
    // but still let the page render (it will read from cookie/session client-side)
    return NextResponse.next();
  },
  {
    callbacks: {
      authorized: ({ token, req }) => {
        const { pathname } = req.nextUrl;
        if (isPublicPath(pathname)) {
          return true;
        }
        return !!token;
      },
    },
  }
);

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|robots.txt|sitemap.xml|opengraph-image).*)'],
};
