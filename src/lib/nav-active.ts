/**
 * Pure navigation active-link matching helper for the sidebar Rail.
 *
 * Prevents parent routes (e.g. `/banking`, `/reports`, `/settings`) from
 * staying highlighted alongside a more-specific child nav item (e.g.
 * `/banking/feeds`, `/reports/books-health`, `/settings/tax`).
 */
export function isNavItemActive(
  pathname: string | null | undefined,
  href: string,
  allHrefs: readonly string[],
): boolean {
  if (!pathname) return false;
  if (pathname === href) return true;
  if (!pathname.startsWith(`${href}/`)) return false;

  // If another nav item has a longer href that also matches this pathname
  // (exact or segment-prefix), defer active state to that more specific item.
  for (const other of allHrefs) {
    if (other === href || other.length <= href.length) continue;
    if (pathname === other || pathname.startsWith(`${other}/`)) {
      return false;
    }
  }
  return true;
}
