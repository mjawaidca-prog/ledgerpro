# R&D Experiment Log — `RND-2026-006`: Canadian CRA Tax Compliance & Seasonal-Aware Cross-Ledger Anomaly Radar

## Metadata

| Field | Value |
| --- | --- |
| **Experiment ID** | `RND-2026-006` |
| **Date Started / Completed** | `2026-12-30` → `2026-12-30` |
| **Subsystem** | `books-health` (`src/lib/health/canadian-tax-radar.ts`, `src/lib/health/seasonal-outlier.ts`, `src/lib/health/engine.ts`, `src/lib/health/server.ts`) |
| **Linked Branch** | `feat/phase4c-canadian-tax-anomaly-radar` |
| **Baseline Commit SHA** | `54b7c58` (`main`) |
| **Benchmark Command** | `npm run bench:rnd` (`scripts/bench-health-anomalies.ts`) |

---

## 1. Objective & Hypothesis

- **Goal:** Equip LedgerPro's `Books Health` radar with deterministic CRA Canadian sales-tax audit checks (50% Meals & Entertainment ITC recapture, BC/SK/MB non-recoverable PST/RST ITC violations, inter-provincial place-of-supply & effective-date statutory rate mismatches) AND eliminate alert fatigue on seasonal / high-dispersion SMB vendors without missing true payment shocks.
- **Hypothesis:** Combining a canonical CRA rule-graph validator (`evaluateCanadianTaxRadar`, backed by effective-dated `getTaxRate`) with an Iglewicz–Hoaglin MAD Modified Z-Score + recurring multi-modal peak suppression detector (`detectRobustPayeeOutliers`) will achieve `100%` precision/recall across 600 injected synthetic Canadian tax & outlier scenarios while reducing the seasonal false-alert rate from `100%` (baseline flat `3× median`) to `0%`.

---

## 2. Technological Uncertainty

- **Naïve Outlier Threshold Failure on Sparse Seasonal SMB Ledgers:** Both standard Gaussian z-scores (corrupted by outlier masking on small $N = 5..12$ vendor histories) and flat `3× median` rules trigger systematic false positives on legitimate seasonal vendors (e.g., Alberta winter heating bills of `$920` vs. `$200` summer bills, or quarterly `$1,200` insurance renewals vs. `$250` monthly fees) and naturally high-variance parts suppliers.
- **Multi-Jurisdiction Canadian Sales-Tax Complexity:** Canada has 13 provincial/territorial regimes combining federal GST (`5%`), harmonized HST (`13–15%`, with date-sensitive statutory changes such as Nova Scotia `15% → 14%` on `2025-04-01`), recoverable Quebec QST (`9.975%`), non-recoverable BC/SK/MB PST/RST (`6–7%`), and statutory 50% Meals & Entertainment ITC recapture (ETA s. 236(1) / ITA s. 67.1). Flagging genuine audit risks without false-flagging LedgerPro's own simple-path BC/QC splits requires strict rule-graph semantics.

---

## 3. Systematic Investigation — Alternatives Tested

### Baseline (`54b7c58`)
- **Design:** `outlierFlags` used flat `amountCents >= 3 * median && amountCents >= $500`; `Books Health` had 10 checks with no tax-line compliance audit beyond unfiled GST periods.
- **Observed Result:**
  - `seasonal_winter_utility_tn`: **100% false-alert rate** (flagged every winter peak).
  - `quarterly_insurance_tn`: **100% false-alert rate** (flagged every quarterly policy payment).
  - `high_dispersion_normal_tn`: **100% false-alert rate** (flagged normal `$1,400` parts order at `3.1×` median despite `$250` MAD).
  - Canadian tax compliance anomalies (`meals_itc_overclaim`, `pst_claimed_recoverable`, `tax_province_mismatch`): **0% detection**.

### Rejected Alternative — Gaussian Z-Score (`(x - mean) / std >= 3`)
- **Analysis:** On a 5-payment series `[100, 100, 100, 100, 1000]`, the single outlier inflates the sample mean to `$280` and sample std to `$402`, yielding $z = 1.79 < 3.0$ — completely masking a `10×` anomaly (classic masking effect on small-$N$ SMB histories).

### Implemented Iteration 1 — Hybrid MAD + Multi-Modal Cadence Suppression + CRA Rule-Graph Radar
- **Design:**
  1. `src/lib/health/seasonal-outlier.ts`: Retains `3× median` + `$500` floor, suppresses recurring upper-tier cadences (`>= 2` payments within `±25%` separated by `>= 25` days), and requires Iglewicz–Hoaglin Modified Z-Score $M_i \ge 3.5$ on naturally high-dispersion payees (`MAD / median >= 0.40`).
  2. `src/lib/health/canadian-tax-radar.ts`: Evaluates CRA 50% Meals ITC cap (`GIFI 8523` / meals accounts), BC/SK/MB non-recoverable PST/RST ITC violations (preserving valid `"Tax — BC"` simple-path splits), effective-date statutory rate mismatches (including NS `15% → 14%`), and Canadian city/province statement place-of-supply conflicts.
  3. Wired into `Books Health` as check #11 (`canadian_tax_compliance`) with zero extra DB queries (reads `company.province` and `transaction.splits` on existing queries) and full dismissal-fingerprint persistence.
- **Observed Result:** `600/600` (`TP=300, FP=0, TN=300, FN=0`), **`100%` precision / recall / F1**, **`0%` seasonal false-alert rate** in **`33.11 ms`**.

---

## 4. Quantitative Benchmarks (`npm run bench:rnd`)

| Metric | Baseline (`54b7c58`) | Candidate (`RND-2026-006`) | Target |
| --- | ---: | ---: | ---: |
| Synthetic Evaluations | `600` | **`600`** (`300 TP / 300 TN`) | — |
| Precision | — | **`100.00%`** (`0 FP`) | ≥ 95% |
| Recall | — | **`100.00%`** (`0 FN`) | ≥ 95% |
| F1 Score | — | **`100.00%`** | ≥ 95% |
| Seasonal & High-Dispersion False-Alert Rate | `100.00%` (`150/150`) | **`0.00%`** (`0/150`) | < 5% |
| Total Runtime (600 evals) | — | **`33.11 ms`** | < 200 ms |

---

## 5. Conclusions & Next Roadmap Item

- **Outcome:** Hypothesis validated. `Books Health` now catches high-dollar CRA audit exposures (50% meals ITC overclaims, PST ITC errors, inter-provincial place-of-supply / rate errors) while eliminating seasonal and high-dispersion outlier alert fatigue.
- **Next Roadmap Item (`Phase 4D / RND-2026-007`):** Compositional `Ask Your Books` deterministic financial query DSL/AST with row-level journal citation proofs and adversarial refusal benchmarks.
