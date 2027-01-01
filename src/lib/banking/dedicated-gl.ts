/**
 * Pure per-financial-account GL sub-account allocation helpers (P1-4).
 *
 * Ensures multiple bank/card/loan accounts never collide on a shared GL code
 * (like 3 RBC checking accounts sharing GL 1010) by allocating a dedicated
 * child GL code (e.g. 1011, 1012, 1013 under parent 1010) inheriting type,
 * subType, detailType, and CRA GIFI code from the parent account.
 */

export interface ParentGlLike {
  code: string;
  name: string;
  type: string;
  subType?: string | null;
  detailType?: string | null;
  gifiCode?: string | null;
}

export interface DedicatedGlSpec {
  code: string;
  name: string;
  type: string;
  subType: string | null;
  detailType: string | null;
  parentCode: string;
  gifiCode: string | null;
}

/**
 * Allocate the next available child GL code under `parentCode`.
 * - For numeric 4-digit codes like `1010`, tries `1011`..`1019` first (keeping
 *   codes inside the same 10-code block so sorting & reports group cleanly),
 *   then falls back to `${parentCode}-1`, `${parentCode}-2`, ...
 */
export function nextDedicatedGlCode(
  parentCode: string,
  existingCodes: Iterable<string>,
): string {
  const used = new Set<string>();
  for (const c of existingCodes) {
    if (c) used.add(c.trim());
  }

  const trimmed = parentCode.trim();
  const numericMatch = /^(\d{4})$/.exec(trimmed);
  if (numericMatch) {
    const base = Number(numericMatch[1]);
    // Stay inside the same 10-code block when parent ends in 0 (e.g. 1010 -> 1011..1019)
    const blockEnd = base % 10 === 0 ? base + 9 : Math.floor(base / 10) * 10 + 9;
    for (let n = base + 1; n <= blockEnd; n++) {
      const candidate = String(n);
      if (!used.has(candidate)) return candidate;
    }
  }

  for (let suffix = 1; suffix <= 99; suffix++) {
    const candidate = `${trimmed}-${suffix}`;
    if (!used.has(candidate)) return candidate;
  }

  throw new Error(`Unable to allocate a dedicated GL code under ${trimmed}`);
}

export function buildDedicatedGlSpec(input: {
  parent: ParentGlLike;
  financialAccountName: string;
  existingCodes: Iterable<string>;
}): DedicatedGlSpec {
  const code = nextDedicatedGlCode(input.parent.code, input.existingCodes);
  const cleanName = input.financialAccountName.trim() || `${input.parent.name} (${code})`;
  return {
    code,
    name: cleanName,
    type: input.parent.type,
    subType: input.parent.subType ?? null,
    detailType: input.parent.detailType ?? null,
    parentCode: input.parent.code,
    gifiCode: input.parent.gifiCode ?? null,
  };
}
