# R&D Experiment Log — `RND-2026-005`: Bounded Netted Merchant-Fee & FX-Spread Reconciliation Solver

## Metadata

| Field | Value |
| --- | --- |
| **Experiment ID** | `RND-2026-005` |
| **Date Started / Completed** | `2026-12-30` → `2026-12-30` |
| **Subsystem** | `recon` (`src/lib/recon/fee-solver.ts`, `src/lib/recon/engine.ts`, `src/app/api/bank-transactions/[id]/match/route.ts`) |
| **Linked Branch** | `feat/phase4b-netted-fee-recon-solver` |
| **Baseline Commit SHA** | `41ebb83` (`main`) |
| **Benchmark Command** | `npm run bench:rnd` |

---

## 1. Objective & Hypothesis

- **Goal:** Detect and propose accurate `1–4` invoice settlements for **netted bank deposits** (Stripe, Square, PayPal, Shopify Payments, Moneris, Helcim, international wire transfers) where `bank_deposit = gross_invoices − processor_fee`, while keeping accidental false positives at **`0%`** and per-row serverless latency under `5 ms p95`, and allowing human-confirmed balanced double-entry posting (`DR Bank/Merchant Fees`, `CR Bank`).
- **Hypothesis:** Combining a bounded range branch-and-bound subset-sum search (`findNettedFeeSubsets`, `O(log n)` last-slot binary range search, `maxNodes = 25,000`) with Canadian payment-processor fee-curve residual scoring and a strict 3-way corroboration gate (processor signal + schedule/payee, full payee match, or single-invoice `±$0.02` curve fit) will achieve `100%` Top-1 accuracy on netted Stripe single, Stripe 3-invoice batch, and flat wire deposits while maintaining `100%` rejection of uncorroborated deposits inside the raw 4.5% band.

---

## 2. Technological Uncertainty

- **400× Wider Collision Surface:** Exact-to-the-cent subset-sum (`RND-2026-004`) has negligible accidental collision risk. Widening the target from a point `T` to a fee band `[T + $0.25, T + 4.8% + $0.35k]` expands candidate volume by ~400× on a busy 60-invoice AR ledger, causing naïve range matchers to hallucinate spurious matches on random counter deposits.
- **Range-Search Latency Scaling:** Checking all `1–4` combinations across 60 open invoices inside an interval requires both lower-bound (`smallestTailSum`) and upper-bound (`suffixSum`, `maxNextK`) pruning plus range binary search at the leaf slot (`slotsLeft === 1`) to stay under `< 5 ms p95`.
- **Double-Entry Reconciliation Integrity:** Settling invoices at gross while the bank received net requires a guaranteed balanced two-leg fee posting (`DR Bank/Merchant Fees`, `CR Bank`) validated to the exact cent (`gross − fee === deposit`) with zero silent auto-posting.

---

## 3. Systematic Investigation — Alternatives Tested

### Baseline (`41ebb83`)
- **Design:** Exact single (`rowAmount === outstanding`), exact 2–4 split, and overpayment `doc_remainder` (`rowAmount > outstanding`).
- **Observed Result:** `netted_fee_stripe_single`: `0/50 (0%)`; `netted_fee_stripe_batch_3way`: `0/50 (0%)`; `netted_fee_wire_flat`: `0/50 (0%)`.
- **Failure Mode:** Any bank deposit strictly less than the settled invoice(s) due to a processor or wire fee produced zero match proposals.

### Rejected Alternative — Uncorroborated 4.5% Band Matching
- **Design:** Emit any 1–4 invoice combination whose sum fell within `[net + $0.25, net * 1.045]`.
- **Failure Mode:** Failed the `netted_fee_false_positive_trap` scenario (`$2,021.00` misc counter deposit falsely matched an unrelated `$2,100.00` invoice at `3.76%` gap), violating accountant trust requirements (`suppressionSafetyPct < 100%`).

### Implemented Iteration 1 — Corroborated Fee-Band Branch-and-Bound + Explicit Balanced Fee Posting
- **Design:**
  1. `findNettedFeeSubsets` in `src/lib/recon/fee-solver.ts` performs iterative-deepening `k = 1..4` range branch-and-bound with `O(log n)` leaf binary range search and `25,000`-node cap.
  2. `matchStandardFeeSchedule` scores residuals against Canadian processor curves (`Stripe/PayPal 2.9%+$0.30`, `Shopify 2.4–2.7%+$0.30`, `Square 2.65%`, flat wire fees `$10–$45`).
  3. Strict corroboration gate in `src/lib/recon/engine.ts` suppresses uncorroborated range hits; exact matches always outrank `netted_fee` (`KIND_ORDER`).
  4. Human confirmation via `POST /api/bank-transactions/[id]/match` validates `|gross − fee − deposit| <= $0.01` and posts balanced `DR Bank/Merchant Fees` / `CR Bank` via `postJournalEntry`.
- **Observed Result:** `700/700 (100%)` Top-1 accuracy across all 14 reconciliation scenarios (including `50/50` on Stripe single, Stripe 3-way batch, flat wire fee, AND `50/50` suppression on the false-positive trap) at `p50 = 0.2759 ms`, `p95 = 1.0706 ms` (`3,132 rows/sec`).

---

## 4. Quantitative Benchmarks (`npm run bench:rnd`)

| Metric | Baseline (`41ebb83`, 10 scenarios) | Candidate (`RND-2026-005`, 14 scenarios) | Target |
| --- | ---: | ---: | ---: |
| Total Synthetic Rows | `500` | **`700`** | — |
| Top-1 Exact Accuracy | `100.00%` *(without netted fees)* | **`100.00%`** (`700/700`) | ≥ 95% |
| `netted_fee_stripe_single` | `0.00%` *(unsupported)* | **`100.00%`** (`50/50`) | ≥ 95% |
| `netted_fee_stripe_batch_3way` | `0.00%` *(unsupported)* | **`100.00%`** (`50/50`) | ≥ 95% |
| `netted_fee_wire_flat` | `0.00%` *(unsupported)* | **`100.00%`** (`50/50`) | ≥ 95% |
| `netted_fee_false_positive_trap` Suppression | — | **`100.00%`** (`50/50`) | 100% |
| Throughput | `3,470.1 rows/sec` | **`3,132.0 rows/sec`** | ≥ 500 rows/sec |
| Per-Row Latency (`p50` / `p95`) | `0.1806 ms` / `1.0038 ms` | **`0.2759 ms` / `1.0706 ms`** | `p95 < 5 ms` |

---

## 5. Conclusions & Follow-Up

- **Outcome:** Hypothesis validated. LedgerPro now proposes and posts netted multi-invoice processor payouts and flat-fee wire settlements with `0%` false-positive rate on uncorroborated deposits and `1.07 ms p95` latency.
- **Next Roadmap Item (`Phase 4C / RND-2026-006`):** Canadian Tax & Cross-Ledger Anomaly Radar upgrades in `Books Health` (inter-provincial GST/HST place-of-supply verification, 50% meals ITC recapture checks, seasonal-aware outlier detection).
