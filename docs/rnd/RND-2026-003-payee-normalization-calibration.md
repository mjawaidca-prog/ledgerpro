# R&D Experiment Log — `RND-2026-003`: Descriptor-Noise Payee Normalization & Calibration Telemetry

## Metadata

| Field | Value |
| --- | --- |
| **Experiment ID** | `RND-2026-003` |
| **Date Started / Completed** | `2026-12-30` → `2026-12-30` |
| **Subsystem** | `ai-categorization` (`src/lib/ai/payee-normalize.ts`, `src/lib/ai/calibration.ts`) |
| **Linked Branch** | `feat/phase4a-sidebar-headings-rnd-solvers` |
| **Baseline Commit SHA** | `a797b7a` (`main`) |
| **Benchmark Command** | `npm run bench:rnd` |

---

## 1. Objective & Hypothesis

- **Goal:** Eliminate false memory misses on Canadian bank/credit-card statement descriptors containing trailing invoice/reference markers (e.g., `ADOBE *CREATIVE CLOUD INV 200`, `STRIPE PAYOUT REF A9283`, `UBER *TRIP 8K29L4`) while preserving `100%` precision and `100%` abstention safety on ambiguous multi-category merchants, and introduce Brier Score / Expected Calibration Error (ECE) tracking.
- **Hypothesis:** Stripping trailing reference-marker tokens (`INV`, `INVOICE`, `REF`, `ORDER`, `ORD`, `TXN`, `AUTH`, `CONF`, `NO`, `NUM`, `ID`) **only** when immediately followed by a trailing numeric or mixed-digit identifier will increase synthetic `memory_inv_token_noise` recall from `0%` to `100%` without falsely merging distinct merchant names (`FIRST ORDER BAKERY`, `INVOICE NINJA`) or degrading precision.

---

## 2. Technological Uncertainty

- **Descriptor Noise vs. Semantic Collision:** Unconditional regex removal of words like `ORDER`, `INV`, `REF`, or `ID` risks collapsing unrelated merchant names or stripping meaningful tokens inside a business name (e.g., `FIRST ORDER BAKERY` or `INVOICE NINJA`).
- **Alphanumeric Token Discrimination:** Payment processors emit opaque mixed-digit reference codes (`8K29L4`, `A9283`) alongside legitimate short alphanumeric brand tokens (`3M`, `7-ELEVEN`). A heuristic must distinguish random reference hashes from brand tokens without external dictionaries or LLM latency.

---

## 3. Systematic Investigation — Alternatives Tested

### Baseline (`a797b7a`)
- **Design:** `normalizePayeeName` stripped `#\d+`, `STORE \d+`, and trailing pure numeric runs `(\s+\d{2,})+$`, leaving literal marker tokens (`INV`, `REF`, `ORDER`) and mixed-digit codes (`8K29L4`) intact.
- **Observed Result:** `memory_inv_token_noise` recall `0/100 (0%)`; overall `recallExpectedPct = 80%`.
- **Failure Mode:** `ADOBE *CREATIVE CLOUD INV 200` normalized to `ADOBE CREATIVE CLOUD INV`, failing exact-key lookup against historical `ADOBE CREATIVE CLOUD`.

### Rejected Alternative — Unconditional Stopword Stripping
- **Design:** Removing `INV`, `ORDER`, `REF`, `ID` anywhere in the token list.
- **Rejection Reason:** Corrupted legitimate business names (`FIRST ORDER BAKERY` → `FIRST BAKERY`, `INVOICE NINJA` → `NINJA`), violating zero-false-merge precision constraints.

### Implemented Iteration 1 — Contextual Trailing Reference-Pair Stripping + Calibration Module
- **Design:** Pop trailing tokens matching `isReferenceCodeToken` (pure digits `>= 2` OR alphanumeric length `>= 4` with `>= 2` digits); **only if** at least one code token was popped, strip immediately preceding `TRAILING_REF_MARKERS`. Added `src/lib/ai/calibration.ts` computing Brier Score and 10-bin ECE.
- **Observed Result:** `memory_inv_token_noise` jumped from `0/100` to `100/100 (100%)`; `FIRST ORDER BAKERY` and `INVOICE NINJA` remain untouched; `precisionNonAbstainedPct = 100%`, `abstentionSafetyPct = 100%`, `bulkGateSafetyPct = 100%`.

---

## 4. Quantitative Benchmarks (`npm run bench:rnd`)

| Metric | Baseline (`a797b7a`) | Candidate (`RND-2026-003`) | Delta | Target |
| --- | ---: | ---: | ---: | ---: |
| Precision (Non-Abstained) | `100.00%` | **`100.00%`** | `0.00%` | ≥ 98% |
| Recall (All Expected-Match Rows) | `80.00%` (`400/500`) | **`100.00%`** (`500/500`) | **`+20.00%`** | ≥ 95% |
| `memory_inv_token_noise` Recall | `0.00%` (`0/100`) | **`100.00%`** (`100/100`) | **`+100.00%`** | ≥ 95% |
| Abstention Safety (Ambiguous/Cold) | `100.00%` | **`100.00%`** | `0.00%` | 100% |
| Bulk-Confirm Gate Safety | `100.00%` | **`100.00%`** | `0.00%` | 100% |
| Brier Score / ECE (500 samples) | *(not measured)* | **`0.0101` / `0.0840`** | tracked | ECE < 0.10 |
| Latency `p50` / `p95` | `0.0108 ms` / `0.0213 ms` | **`0.0112 ms` / `0.0217 ms`** | `+0.0004 ms` | < 1 ms |

---

## 5. Conclusions & Follow-Up

- **Outcome:** Hypothesis validated. Contextual trailing reference-pair stripping recovers `+20%` overall recall on synthetic statement corpora with negligible latency overhead (`+0.4 µs` p95) and zero false merges.
- **Next Hypothesis:** Measure live-shadow calibration across mixed deterministic + LLM tails once `OPENAI_API_KEY` evaluation sets are introduced, targeting ECE `< 0.03` via Platt/isotonic confidence rescaling.
