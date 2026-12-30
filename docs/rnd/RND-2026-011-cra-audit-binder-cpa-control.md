# R&D Experiment Log — `RND-2026-011`: SHA-256 Sealed CRA Audit-Ready Binder & Multi-Client CPA Control Center

## Metadata

| Field | Value |
| --- | --- |
| **Experiment ID** | `RND-2026-011` |
| **Date Started / Completed** | `2026-12-30` → `2026-12-30` |
| **Subsystem** | `accountant` + `year-end` (`src/lib/accountant/practice-control.ts`, `src/lib/year-end/audit-binder.ts`, `src/app/api/accountant/portfolio/route.ts`, `src/app/api/reports/year-end-package/route.ts`, `src/app/accountant/page.tsx`, `src/app/reports/year-end-package/page.tsx`) |
| **Linked Branch** | `feat/phase5d-cra-audit-binder-cpa-control` |
| **Baseline Commit SHA** | `9134462` (`main`) |
| **Benchmark Command** | `npm run bench:rnd` (`scripts/bench-cpa-portfolio.ts`) |

---

## 1. Objective & Hypothesis

- **Goal:** Give Canadian CPA firms and bookkeepers two capabilities that QuickBooks Online, Xero, and Sage lack natively:
  1. A **tamper-evident, SHA-256 sealed CRA Audit-Ready Year-End Binder (`cra-audit-binder/1`)** + printable Markdown Cover Memorandum combining `year-end-package/1` (GIFI T2 Trial Balance, CCA Schedule 8, Loan Proofs, GST/HST Worksheets) with LedgerPro's 11-check `Books Health` + CRA Tax Compliance Radar snapshot and complete reviewer dismissal audit trail.
  2. A live **Multi-Client CPA Control Center (`/accountant` + `GET /api/accountant/portfolio`)** replacing hardcoded `0` placeholders with real per-company Books Health scores, CRA GST/HST (monthly/quarterly/annual) & T2 filing deadlines, unreconciled counts, and deterministic urgency ranking.
- **Hypothesis:** Combining Canadian statutory filing-deadline rules (ETA s. 238 / ITA s. 150(1)(a)) with a deterministic 0–100 composite readiness penalty model and canonical SHA-256 binder sealing will achieve `100%` portfolio ranking accuracy, `100%` seal verification, and `100%` tamper detection across `500` synthetic evaluations at `< 0.1 ms` `p95` latency.

---

## 2. Technological Uncertainty

- **Multi-Tenant Aggregation Without Cross-Tenant Data Leakage or Connection-Pool Exhaustion:** Previously, `/accountant` could not call `/api/dashboard` per client because `/api/dashboard` only served the active session cookie's company. Computing live 11-check Books Health + GST/HST deadlines across up to 40 client companies inside Vercel/PgBouncer limits requires batched groupBy queries + bounded concurrency (`4` companies per chunk) strictly scoped to `Membership(userId)`.
- **Cryptographic Tamper-Evidence Across Heterogeneous Year-End Artifacts:** Standard accounting exports produce loose CSV/JSON files where post-export edits to a dismissal log or GIFI trial balance go undetected during a CRA review. Binding `packageHash`, Books Health summaries, and sorted dismissal fingerprints into one deterministic SHA-256 seal (`binderSealSha256`) ensures any alteration invalidates verification immediately.

---

## 3. Systematic Investigation — Alternatives Tested

### Baseline (`9134462`)
- **Design:** `/accountant` hardcoded `overdueInvoices: 0, unreconciledCount: 0` with no Books Health or CRA deadline visibility; `/reports/year-end-package` exported `year-end-package/1` without Books Health / CRA dismissal audit logs or a printable CRA cover memo.

### Implemented Iteration 1 — Deterministic Practice Control Scorer + SHA-256 Sealed CRA Audit Binder
- **Design:**
  1. `src/lib/accountant/practice-control.ts`: Pure deadline & readiness scorer implementing CRA ETA s. 238 (1-month monthly/quarterly GST grace; 3-month annual corporate GST grace) and ITA s. 150(1)(a) (6-month T2 return deadline), ranking clients by `critical > action_needed > on_track`, nearest due date, and lowest readiness score.
  2. `src/lib/year-end/audit-binder.ts`: Composes `cra-audit-binder/1` with canonical SHA-256 integrity seal (`computeCraBinderSeal` / `verifyCraBinderSeal`) and printable Markdown CRA Cover Memo (`formatCraBinderMarkdown`).
  3. Wired into `GET /api/accountant/portfolio`, `/accountant`, `GET /api/reports/year-end-package?format=cra-binder|cra-memo`, and `/reports/year-end-package` with zero schema migrations.
- **Observed Result:** All 3 unit tests pass; `500/500` synthetic evaluations pass with `100%` portfolio ranking accuracy, `100%` seal verification, and `100%` tamper detection in `9.08 ms`.

---

## 4. Quantitative Benchmarks (`npm run bench:rnd`)

| Metric | Baseline (`9134462`) | Candidate (`RND-2026-011`) | Target |
| --- | ---: | ---: | ---: |
| Synthetic Evaluations | — | **`500`** (`250` portfolios + `250` binder seals) | — |
| Multi-Client Urgency Ranking Accuracy | — | **`100.00%`** (`250/250`) | 100% |
| SHA-256 Binder Seal Verification | — | **`100.00%`** (`250/250`) | 100% |
| Post-Export Tamper Detection Rate | — | **`100.00%`** (`250/250`) | 100% |
| Throughput (`evals/sec`) | — | **`55,057.6 evals/sec`** | ≥ 5,000 evals/sec |
| Latency `p50` / `p95` (`ms`) | — | **`0.0118 ms` / `0.0291 ms`** | < 1 ms |

---

## 5. Conclusions & Next Roadmap Item

- **Outcome:** Hypothesis validated. LedgerPro now offers firm-wide CPA portfolio triage and tamper-evident CRA audit binders with zero migrations and zero new env vars.
- **Next Roadmap Item (`Phase 5E`):** Deterministic 13-Week Cash-Flow & CRA Remittance Forecaster (scenario simulator over open AR/AP, recurring templates, loan schedules, and upcoming CRA GST/HST remittance dates).
