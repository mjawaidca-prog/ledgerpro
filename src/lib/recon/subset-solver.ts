/**
 * Bounded Branch-and-Bound Exact Subset-Sum Solver for Multi-Document
 * Bank Reconciliation (SR&ED RND-2026-004).
 *
 * Replaces the naïve O(n^3) 12-document brute-force loop in engine.ts with
 * an exact-to-the-cent branch-and-bound solver supporting:
 *   - 2-way, 3-way, and 4-way exact multi-document settlements
 *   - up to 60 candidate open documents (payee-prioritized, then due-date)
 *   - deterministic O(1) upper/lower-bound pruning + hard node budget so
 *     adversarial/degenerate inputs stay bounded under serverless latency SLA
 *
 * Pure integer-cent arithmetic — zero floating-point drift, zero DB, zero I/O.
 */

export interface SubsetCandidate<T> {
  item: T;
  cents: number;
}

export interface SubsetSolveOptions {
  /** Minimum combination size (default 2). */
  minSize?: number;
  /** Maximum combination size (default 4). */
  maxSize?: number;
  /** Maximum exact matches returned (default 24). */
  maxMatches?: number;
  /** Hard node-visit budget to guarantee bounded latency on adversarial pools (default 25_000). */
  maxNodes?: number;
}

export interface SubsetSolveResult<T> {
  matches: T[][];
  nodesVisited: number;
  budgetExhausted: boolean;
}

/**
 * Find exact-sum subsets of `candidates` (size `minSize..maxSize`) whose
 * integer-cent values sum to `targetCents`.
 */
export function findExactSubsets<T>(
  candidates: readonly SubsetCandidate<T>[],
  targetCents: number,
  options: SubsetSolveOptions = {},
): SubsetSolveResult<T> {
  const minSize = options.minSize ?? 2;
  const maxSize = options.maxSize ?? 4;
  const maxMatches = options.maxMatches ?? 24;
  const maxNodes = options.maxNodes ?? 25_000;

  if (targetCents <= 0 || candidates.length < minSize || maxSize < minSize) {
    return { matches: [], nodesVisited: 0, budgetExhausted: false };
  }

  // Sort descending by cents so large-item upper-bound pruning cuts early.
  const sorted = candidates
    .filter((c) => c.cents > 0 && c.cents < targetCents)
    .sort((a, b) => b.cents - a.cents);

  const n = sorted.length;
  if (n < minSize) {
    return { matches: [], nodesVisited: 0, budgetExhausted: false };
  }

  // Precompute suffix sums (max possible sum from index i..n-1)
  const suffixSum = new Array<number>(n + 1).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    suffixSum[i] = suffixSum[i + 1] + sorted[i].cents;
  }

  // Precompute prefix sums of the smallest k items (from the tail) for tight lower bounds:
  // smallestTailSum[r] = sum of the `r` smallest items in `sorted` (indices n-r..n-1).
  const smallestTailSum = new Array<number>(maxSize + 1).fill(0);
  for (let r = 1; r <= Math.min(maxSize, n); r++) {
    smallestTailSum[r] = smallestTailSum[r - 1] + sorted[n - r].cents;
  }

  const matches: T[][] = [];
  const picked: T[] = [];
  let nodesVisited = 0;
  let budgetExhausted = false;

  // Iterative deepening by cardinality (2-way first, then 3-way, then 4-way)
  // so simpler explanations are always discovered before larger splits.
  for (let targetK = minSize; targetK <= Math.min(maxSize, n); targetK++) {
    if (matches.length >= maxMatches || budgetExhausted) break;

    const dfs = (startIdx: number, remainingCents: number, slotsLeft: number) => {
      if (matches.length >= maxMatches || budgetExhausted) return;
      nodesVisited += 1;
      if (nodesVisited > maxNodes) {
        budgetExhausted = true;
        return;
      }

      if (slotsLeft === 0) {
        if (remainingCents === 0) {
          matches.push([...picked]);
        }
        return;
      }

      // Not enough items left to fill slotsLeft
      if (n - startIdx < slotsLeft) return;

      // Upper bound 1: sum of ALL remaining items cannot reach remainingCents
      if (suffixSum[startIdx] < remainingCents) return;

      // Upper bound 2: sorted descending, so even taking the next `slotsLeft`
      // largest items from startIdx (approximated tightly by exact sum of
      // startIdx..startIdx+slotsLeft-1) cannot reach remainingCents.
      let maxPossible = 0;
      for (let m = 0; m < slotsLeft; m++) {
        maxPossible += sorted[startIdx + m].cents;
      }
      if (maxPossible < remainingCents) return;

      // Lower bound: sum of the `slotsLeft` smallest items already exceeds remainingCents
      if (smallestTailSum[slotsLeft] > remainingCents) return;

      // Fast O(1)-ish binary-search finish when only 1 slot remains!
      if (slotsLeft === 1) {
        let lo = startIdx;
        let hi = n - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const v = sorted[mid].cents;
          if (v === remainingCents) {
            // Collect all duplicates equal to remainingCents within [startIdx..n-1]
            let left = mid;
            while (left > startIdx && sorted[left - 1].cents === remainingCents) left--;
            for (let idx = left; idx < n && sorted[idx].cents === remainingCents; idx++) {
              if (matches.length >= maxMatches) break;
              matches.push([...picked, sorted[idx].item]);
            }
            return;
          }
          if (v > remainingCents) lo = mid + 1;
          else hi = mid - 1;
        }
        return;
      }

      const limit = n - slotsLeft;
      for (let i = startIdx; i <= limit; i++) {
        if (matches.length >= maxMatches || budgetExhausted) return;
        const val = sorted[i].cents;
        if (val > remainingCents) continue; // item alone exceeds remaining target
        // If taking this item leaves more than suffixSum[i+1], later smaller items can't reach it either
        if (val + suffixSum[i + 1] < remainingCents) break;

        picked.push(sorted[i].item);
        dfs(i + 1, remainingCents - val, slotsLeft - 1);
        picked.pop();
      }
    };

    dfs(0, targetCents, targetK);
  }

  return { matches, nodesVisited, budgetExhausted };
}
