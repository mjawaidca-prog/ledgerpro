# R&D Experiment Log — `RND-2026-012`: Deterministic 13-Week Cash-Flow & CRA Remittance Scenario Simulator

## Metadata

| Field | Value |
| --- | --- |
| **Experiment ID** | `RND-2026-012` |
| **Date Started / Completed** | `2026-12-30` → `2026-12-30` |
| **Subsystem** | `cashflow` (`src/lib/cashflow/scenarios.ts`, `src/app/api/reports/cash-flow-outlook/route.ts`, `src/app/reports/cash-flow-outlook/page.tsx`) |
| **Linked Branch** | `feat/phase5e-cashflow-cra-remittance-forecaster` |
| **Baseline Commit SHA** | `1150f01` (`main`) |
| **Benchmark Command** | `npm run bench:rnd` (`scripts/bench-cashflow-scenarios.ts`) |

---

## 1. Objective & Hypothesis

- **Goal:** Upgrade LedgerPro's 13-week Cash-Flow Outlook with a zero-LLM, integer-cent **CRA Remittance & What-If Scenario Simulator** that lets Canadian business owners and CPAs test real liquidity shocks (AR collection delays `0–90d`, collection haircuts `0–100%`, AP deferral `0–60d`, minimum operating safety floors, and one-time planned purchases / T2 tax reserves) while explicitly auditing every upcoming CRA GST/HST and payroll source-deduction remittance inside the 13-week window.
- **Hypothesis:** A pure integer-cent day-ordered re-bucketing simulator layered directly on `CashflowOutlook` will achieve `100%` exact integer-cent conservation (`opening + inflow - outflow === ending`), `100%` monotonic liquidity ordering (`Base >= Conservative >= Severe`), and `100%` CRA reserve audit consistency across `600` synthetic 13-week stress scenarios at `< 1 ms` `p95` latency per 3-tier matrix.

---

## 2. Technological Uncertainty

- **Intra-Week Cash-Trough Masking & CRA Trust-Fund Exposure:** Weekly net-cash summaries hide intra-week insolvency when a CRA GST/HST remittance (due month-end) or payroll source-deduction remittance (due the 15th) leaves on Tuesday before a customer invoice arrives on Friday. In Canada, directors face personal liability under ETA s. 323 / ITA s. 227.1 for unremitted GST/HST and payroll source deductions, making exact day-level CRA coverage verification critical.
- **Floating-Point Drift & Non-Deterministic LLM Forecasting:** Off-the-shelf AI cash-flow forecasts hallucinate future sales or introduce rounding drift across multi-week rollups. Pure integer-cent re-bucketing guarantees exact traceability to every underlying invoice, bill, loan installment, payroll run, and CRA filing period.

---

## 3. Systematic Investigation — Alternatives Tested

### Baseline (`1150f01`)
- **Design:** `buildCashflowOutlook` generated a single static 13-week projection with no AR slip/haircut stress testing, no one-time CapEx/tax-reserve shock modeling, no operating safety-floor breach calculation, and no consolidated CRA GST/HST + payroll remittance reserve summary.

### Implemented Iteration 1 — Integer-Cent Day-Ordered Scenario Simulator + 3-Tier Stress Matrix
- **Design:**
  1. `src/lib/cashflow/scenarios.ts`: Implements `simulateCashflowScenario` and `runCashflowStressMatrix` (`Base Case`, `Conservative (+14d AR, 85%)`, `Severe Stress (+30d AR, 70%)`) with deterministic intra-week chronological ordering (date ascending, inflows before outflows on the same day), explicit `CraObligationEvent` tracking (`gst` + `remittance`), `freeCashAfterCraCents`, `lowestBalance` trough date, `cashNeededForFloorCents`, and `covered | tight | shortfall` verdict.
  2. `src/app/api/reports/cash-flow-outlook/route.ts`: Attaches `stressMatrix` and optional query-parameter `customScenario` without breaking existing consumers.
  3. `src/app/reports/cash-flow-outlook/page.tsx`: Adds an interactive **CRA Remittance & What-If Scenario Simulator** panel that recalculates live in the browser with zero server round-trips.
- **Observed Result:** Both cash-flow test suites (`22/22` tests) pass; `600/600` synthetic 13-week stress scenarios pass with `100%` integer-cent conservation, `100%` monotonic ordering, and `100%` CRA reserve consistency in `165.14 ms`.

---

## 4. Quantitative Benchmarks (`npm run bench:rnd`)

| Metric | Baseline (`1150f01`) | Candidate (`RND-2026-012`) | Target |
| --- | ---: | ---: | ---: |
| Synthetic 13-Week Scenarios Evaluated | — | **`600`** (`200` companies × `3` tiers) | — |
| Exact Integer-Cent Cash Conservation | — | **`100.00%`** (`600/600`) | 100% |
| Monotonic Stress Ordering (`Base ≥ Cons ≥ Severe`) | — | **`100.00%`** (`200/200`) | 100% |
| CRA Reserve Audit Consistency | — | **`100.00%`** (`600/600`) | 100% |
| Throughput (`scenarios/sec`) | — | **`3,633.4 scenarios/sec`** | ≥ 500/sec |
| Latency `p50` / `p95` (`ms/3-tier matrix`) | — | **`0.3284 ms` / `0.4884 ms`** | < 5 ms |

---

## 5. Conclusions & Program Milestone

- **Outcome:** Hypothesis validated. Completing `Phase 5E (RND-2026-012)` finishes the entire **Phase 5 Roadmap (`5A` through `5E`)**, bringing LedgerPro to **10 documented CRA SR&ED experiments (`RND-2026-003` through `RND-2026-012`)** backed by **9 automated zero-network benchmark suites** in `npm run bench:rnd`.
