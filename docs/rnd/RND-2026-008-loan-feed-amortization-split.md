# R&D Experiment Log — `RND-2026-008`: Loan Bank-Feed Linking & Deterministic Principal/Interest Auto-Split Reconciliation

## Metadata

| Field | Value |
| --- | --- |
| **Experiment ID** | `RND-2026-008` |
| **Date Started / Completed** | `2026-12-30` → `2026-12-30` |
| **Subsystem** | `loans` + `bank-feed` + `recon` (`src/lib/loans/feed-matcher.ts`, `src/lib/bank-feed/mapping-ui.ts`, `src/lib/recon/engine.ts`, `src/lib/recon/server.ts`, `src/app/api/bank-transactions/[id]/match/route.ts`) |
| **Linked Branch** | `feat/phase5a-loan-feeds-principal-interest` |
| **Baseline Commit SHA** | `40b9e53` (`main`) |
| **Benchmark Command** | `npm run bench:rnd` (`scripts/bench-loan-splits.ts`) |

---

## 1. Objective & Hypothesis

- **Goal:** Enable Canadian SMBs and bookkeepers to:
  1. Map Plaid loan and line-of-credit feeds (commercial, auto, equipment, mortgage) to a dedicated liability `FinancialAccount` (`AccountKind.loan`) without misclassifying debt as Cash/Checking or Credit Card liability.
  2. Automatically recognize recurring bank-feed loan withdrawals in Review — even under noisy Canadian PAD descriptors (`PRE-AUTH DEBIT`, `RBC LOAN PMT #7001`, trailing reference numbers) and extra-principal prepayments — and propose exact balanced 3-line **Principal vs. Interest** double-entry splits (`Dr Loan Payable`, `Dr Interest Expense`, `Cr Bank`) with automatic tail re-amortization upon human approval.
- **Hypothesis:** A deterministic multi-signal loan payment matcher combining descriptor token + 4-digit loan-mask matching, payment-account alignment, due-date proximity, bounded variance handling (via canonical `splitActualPayment`), and a strict corroboration gate will achieve `100%` precision/recall and `100%` double-entry balance proof across `600` synthetic loan-reconciliation evaluations (`300 TP / 300 TN`) at `< 1 ms` `p95` latency with `0` false positives on coincident-amount vendor purchases or bank inflows.

---

## 2. Technological Uncertainty

- **Plaid Subtype vs. Accounting Classification Mismatch:** Plaid surfaces loan, auto, commercial, mortgage, and line-of-credit accounts alongside depository chequing/savings and credit cards. Binary `credit vs. depository` classification either forced loan feeds into Cash/Checking (corrupting Balance Sheet & Cash KPIs) or forced users to leave loans permanently unmapped.
- **Ambiguity Between Scheduled Loan Payments and Regular Vendor Outflows:** In SMB bank feeds, a monthly `$1,482.50` outflow can coincide with a wholesale purchase, refund, or stale historical transaction. Moreover, borrowers frequently make extra-principal prepayments (e.g., paying `$2,400.00` against a `$2,150.00` scheduled installment), which must apply 100% of the excess to principal (never inflating interest expense) and re-amortize the remaining unposted schedule tail without silently auto-posting to the GL.

---

## 3. Systematic Investigation — Alternatives Tested

### Baseline (`40b9e53`)
- **Design:** `AccountKind` supported only `checking | savings | creditcard | payoutclearing | cash`; Plaid mapping checked `/credit/i` vs. non-credit; `proposeMatches` only considered open Invoices, Bills, and already-posted Journal Entries (0% automatic matching against scheduled `LoanPayment` rows).
- **Observed Limitation:**
  - Plaid loan feeds had to stay unlinked to avoid distorting Cash.
  - Every recurring loan withdrawal required manual navigation to `/loans`, manual posting, and a second manual match step in Banking Review.

### Rejected Alternative — Amount-Only Fuzzy Matching Against Open Loan Schedules
- **Analysis:** Matching any outflow within `±25%` of a scheduled payment amount without descriptor/account corroboration triggers high false-positive rates on regular supplier payments (e.g., Costco/supplier bills coinciding with loan amounts) and on out-of-window historical lines.

### Implemented Iteration 1 — Native `AccountKind.loan` + Canonical Plaid Subtype Classifier + Corroborated P/I Split Solver
- **Design:**
  1. **Additive Migration (`20261230180000_loan_account_kind`):** Adds `loan` to Postgres `AccountKind` enum, maps defaults to liability GL codes (`2510 / 2500 / 2520`), and excludes `loan` from Dashboard `totalCash`.
  2. **Canonical Subtype Guard (`src/lib/bank-feed/mapping-ui.ts`):** `classifyPlaidAccountSubtype` + `isGlAccountCompatibleWithPlaidSubtype` enforced identically on server (`PATCH /api/plaid/connections/[id]/accounts`) and Feeds UI.
  3. **Corroborated P/I Split Solver (`src/lib/loans/feed-matcher.ts`):** Evaluates active term-loan `LoanPayment` schedules against bank outflows only, scoring exact/prepayment/short-payment amounts (`splitActualPayment`), normalized lender + 4-digit loan-mask signals, mapped payment GL alignment, and due-date proximity (`<= 35d`), gated on corroboration and reviewer rejection memory (`rejectedSingles`).
  4. **Approval-Gated Posting (`POST /api/bank-transactions/[id]/match` + Review UI):** Displays exact `Principal + Interest` split and `Re-amortizes tail` notice in Review; approval invokes `postLoanPayment` atomically with lock/closed-period guards and marks the bank row reconciled.
- **Observed Result:** `600/600` (`TP=300, FP=0, TN=300, FN=0`), **`100%` precision / recall / F1**, **`100%` double-entry balance proof**, **`9,170.7 rows/sec`**, `p50 = 0.0998 ms`, `p95 = 0.1770 ms`.

---

## 4. Quantitative Benchmarks (`npm run bench:rnd`)

| Metric | Baseline (`40b9e53`) | Candidate (`RND-2026-008`) | Target |
| --- | ---: | ---: | ---: |
| Synthetic Evaluations | — | **`600`** (`300 TP / 300 TN`) | — |
| Precision | — | **`100.00%`** (`0 FP`) | ≥ 95% |
| Recall | `0.00%` | **`100.00%`** (`0 FN`) | ≥ 95% |
| F1 Score | — | **`100.00%`** | ≥ 95% |
| Double-Entry Balance Proof (`Δ = 0¢`) | — | **`100.00%`** (`300/300`) | 100% |
| Throughput (`rows/sec`) | — | **`9,170.7 rows/sec`** | ≥ 1,000 rows/sec |
| Latency `p50` / `p95` (`ms/row`) | — | **`0.0998 ms` / `0.1770 ms`** | < 5 ms |

---

## 5. Conclusions & Next Roadmap Item

- **Outcome:** Hypothesis validated. Loan feeds now map safely to dedicated liability accounts, and bank-feed loan withdrawals propose exact double-entry Principal/Interest splits (including extra-principal prepayments and tail re-amortization) right inside Banking Review.
- **Next Roadmap Item (`Phase 5B`):** Closed-loop AI Receipt OCR ↔ Bank-Feed matching & CRA GST/HST/PST verification before GL posting.
