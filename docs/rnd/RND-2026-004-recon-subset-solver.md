# R&D Experiment Log — `RND-2026-004`: Bounded Branch-and-Bound Multi-Document Reconciliation Solver

## Metadata

| Field | Value |
| --- | --- |
| **Experiment ID** | `RND-2026-004` |
| **Date Started / Completed** | `2026-12-30` → `2026-12-30` |
| **Subsystem** | `recon` (`src/lib/recon/subset-solver.ts`, `src/lib/recon/engine.ts`) |
| **Linked Branch** | `feat/phase4a-sidebar-headings-rnd-solvers` |
| **Baseline Commit SHA** | `a797b7a` (`main`) |
| **Benchmark Command** | `npm run bench:rnd` |

---

## 1. Objective & Hypothesis

- **Goal:** Scale exact-to-the-cent multi-document bank reconciliation matching from `2–3` documents over `12` open invoices to **`2–4` documents over up to `60` open invoices** while guaranteeing bounded serverless latency (`p95 < 5 ms/row`) even under adversarial duplicate-amount pools.
- **Hypothesis:** Replacing the legacy $O(n^3)$ nested loop with an iterative-deepening, integer-cent branch-and-bound solver (`findExactSubsets`) featuring descending sort, suffix-sum upper bounds, smallest-$k$ tail lower bounds, binary-search last-slot completion, payee-prioritized pool selection, and a hard `25,000`-node visit budget will achieve `100%` Top-1 accuracy on 4-way batch EFT settlements and 45-invoice AR ledgers with `p95 < 5 ms`.

---

## 2. Technological Uncertainty

- **Combinatorial Explosion:** Exact subset-sum is NP-complete. Naive enumeration over $n = 60$ open documents requires $\binom{60}{3} = 34{,}220$ checks for 3-way splits and $\binom{60}{4} = 487{,}635$ checks for 4-way splits per single bank row — unacceptable inside a Vercel serverless request reviewing 50–200 bank rows.
- **Large-Ledger Truncation Loss:** Truncating blindly by oldest `dueDate` at `12` items caused valid current-month splits for a known customer to be silently dropped whenever unrelated older invoices occupied the top 12 slots.
- **Adversarial Degeneracy:** Ledgers with many identical recurring subscription invoices (e.g. 60 invoices of `$10.00` each) produce $\binom{60}{4} = 487{,}635$ valid exact subsets; unbounded DFS would hang without deterministic node and match caps.

---

## 3. Systematic Investigation — Alternatives Tested

### Baseline (`a797b7a`)
- **Design:** `splitPool.slice(0, 12)` sorted only by `dueDate` with 3 nested `for` loops (`i < j < k`).
- **Observed Result:** `split_4way`: `0/50 (0%)`; `split_large_ledger_45docs`: `0/50 (0%)`.
- **Failure Mode:** Cannot represent 4-document batch settlements; truncates out matching invoices past index 12.

### Rejected Alternative — Unpruned 4-Nested Loop over 60 Documents
- **Analysis:** $\binom{60}{4} \approx 4.88 \times 10^5$ evaluations per bank row → ~20–40 ms per row (~4–8 s for a 200-row batch), blowing past interactive review latency budgets.

### Implemented Iteration 1 — Payee-Prioritized Bounded Branch-and-Bound Solver (`src/lib/recon/subset-solver.ts`)
- **Design:**
  1. Pre-filter rejected singles before slicing so rejected docs never crowd out valid candidates.
  2. Sort candidate pool by `(matchesResolvedPayee ? 0 : 1, dueDate asc)` and expand pool cap from `12` → `60`.
  3. Inside `findExactSubsets`: sort descending by integer cents, precompute `suffixSum[i]` and `smallestTailSum[r]`, search cardinalities `k = 2 → 3 → 4` iteratively, prune on upper/lower cent bounds, resolve the final slot via binary search (`O(log n)`), and enforce `maxMatches = 24` and `maxNodes = 25_000`.
- **Observed Result:** Both `split_4way` and `split_large_ledger_45docs` achieved `50/50 (100%)` Top-1 accuracy at `p50 = 0.1856 ms`, `p95 = 1.0372 ms` (`3,352 rows/sec`), and adversarial 60-identical-doc inputs terminate cleanly within the node budget.

---

## 4. Quantitative Benchmarks (`npm run bench:rnd`)

| Metric | Baseline (`a797b7a`, 8 scenarios) | Candidate (`RND-2026-004`, 10 scenarios) | Target |
| --- | ---: | ---: | ---: |
| Total Synthetic Rows | `400` | **`500`** | — |
| Top-1 Exact Accuracy | `100.00%` *(without 4-way/45-doc)* | **`100.00%`** (`500/500`) | ≥ 95% |
| `split_4way` Accuracy | `0.00%` *(unsupported)* | **`100.00%`** (`50/50`) | ≥ 95% |
| `split_large_ledger_45docs` Accuracy | `0.00%` *(truncated at 12)* | **`100.00%`** (`50/50`) | ≥ 95% |
| Rejection & No-Match Safety | `100.00%` | **`100.00%`** (`100/100`) | 100% |
| Throughput | `5,195.8 rows/sec` | **`3,352.0 rows/sec`** | ≥ 500 rows/sec |
| Per-Row Latency (`p50` / `p95`) | `0.1209 ms` / `0.3562 ms` | **`0.1856 ms` / `1.0372 ms`** | `p95 < 5 ms` |

---

## 5. Conclusions & Follow-Up

- **Outcome:** Hypothesis validated. Bounded branch-and-bound + binary-search last-slot resolution expands exact split capacity to 4-document batches and 60-document AR ledgers while keeping `p95` latency at `1.04 ms` (nearly 5× under our 5 ms target).
- **Next Hypothesis (`RND-2026-005`):** Extend the solver with bounded merchant-fee / FX spread bands (e.g., Stripe/Square 1.5%–3.5% + \$0.30 netted deposits settling 2–4 invoices) with explicit fee-split preview lines and zero silent auto-posting.
