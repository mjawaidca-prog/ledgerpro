import { redirect } from 'next/navigation';

/**
 * Legacy/alias route `/tax/gst-return` -> canonical `/reports/gst-hst-return`.
 * Preserves query parameters (e.g. `?from=...&to=...`) so bookmarks and links never 404.
 */
export default async function TaxGstReturnRedirectPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(sp || {})) {
    if (typeof v === 'string') qs.set(k, v);
    else if (Array.isArray(v) && v[0]) qs.set(k, v[0]);
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  redirect(`/reports/gst-hst-return${suffix}`);
}
