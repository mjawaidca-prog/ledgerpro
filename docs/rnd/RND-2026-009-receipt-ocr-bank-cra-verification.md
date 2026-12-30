# R&D Experiment Log — `RND-2026-009`: Closed-Loop Receipt OCR ↔ Bank-Feed Matching & Canadian CRA Pre-Post ITC Verification

## Metadata

| Field | Value |
| --- | --- |
| **Experiment ID** | `RND-2026-009` |
| **Date Started / Completed** | `2026-12-30` → `2026-12-30` |
| **Subsystem** | `receipts` (`src/lib/receipts/parse.ts`, `src/lib/receipts/match.ts`, `src/lib/receipts/match-server.ts`, `src/lib/receipts/cra-tax-verify.ts`, `src/lib/receipts/service.ts`, `src/app/receipts/page.tsx`) |
| **Linked Branch** | `feat/phase5b-receipt-ocr-bank-cra-tax` |
| **Baseline Commit SHA** | `dbcea51` (`main`) |
| **Benchmark Command** | `npm run bench:rnd` (`scripts/bench-receipt-cra-match.ts`) |

---

## 1. Objective & Hypothesis

- **Goal:** Close the loop between Receipt OCR capture, incoming Plaid bank feeds, and Canadian CRA GST/HST/PST/QST compliance **before** any transaction posts to the GL by:
  1. Extracting CRA 15-character GST/HST registration numbers (`9-digit BN + RT + 4-digit`), separate federal GST/HST vs. non-recoverable provincial PST/RST vs. recoverable QST, gratuity/tip lines, and currency cues from OCR text.
  2. Extending receipt-to-bank matching beyond exact/2% tolerances to reliably pair **tipped restaurant/hospitality receipts** (`+5%–30%` terminal tip delta) and **cross-border USD→CAD receipts** (`1.18×–1.58×` FX corridor) even under noisy POS prefixes (`TST*`, `SQ *`, store numbers) with **0% false positives** on retail/unrelated charges.
  3. Running deterministic CRA pre-post ITC audits (ETA s. 169(4) missing `RT#` on receipts `≥ $100`, ETA s. 236(1) / ITA s. 67.1 50% Meals & Entertainment ITC cap with pre-tip GST locking, BC/SK/MB non-recoverable PST separation, OCR tax-math verification, and foreign USD `$0` Canadian ITC checks) directly inside the Receipts Inbox.
- **Hypothesis:** Combining normalized POS descriptor matching with domain-gated tip/FX match corridors and a deterministic CRA pre-post ITC verifier will achieve `100%` matching precision/recall and `100%` CRA compliance accuracy across `600` synthetic evaluations (`300` bank-matching + `300` CRA verification) at `< 1 ms` `p95` latency with `0` false positives.

---

## 2. Technological Uncertainty

- **Pre-Tip Receipt vs. Post-Tip Bank Clearing Gap:** Restaurant and hospitality receipts commonly show a pre-tip total (e.g., `$68.25`), while the Plaid credit-card settlement includes a `15%–20%` terminal tip (`$79.50`). Naive tolerance widening (`±30%`) would falsely pair unrelated retail charges (e.g., two different Home Depot trips `$100` vs `$118`), whereas exact/2% matching fails on 100% of tipped dining receipts. Moreover, if the bookkeeper calculates GST on the `$79.50` bank total instead of the pre-tip receipt GST, they over-claim ITCs on non-taxable voluntary gratuities (CRA GST/HST Policy P-209R).
- **Multi-Format Canadian Tax Identifiers & Mixed Recoverability:** Canadian receipts print CRA Business Numbers in multiple groupings (`123456789RT0001`, `123 456 789 RT 0001`, `89412-3456 RT 0001`) and mix recoverable taxes (GST 5%, HST 13–15%, QST 9.975%) with non-recoverable taxes (BC/SK/MB PST/RST 6–7%) and 50%-capped Meals & Entertainment ITCs.

---

## 3. Systematic Investigation — Alternatives Tested

### Baseline (`dbcea51`)
- **Design:** `parseReceiptText` summed all tax labels without separating PST/RST from QST or extracting CRA `RT` numbers; `proposeReceiptMatches` rejected any variance `> $1.00` and `> 2%`, and had no POS-prefix normalization or CRA pre-post tax audit.
- **Observed Limitation:**
  - `0%` match recall on tipped restaurant receipts (`+5%–30%`) and cross-border USD→CAD SaaS receipts.
  - `0%` pre-post detection of missing CRA `RT#` on `≥ $100` receipts, non-recoverable PST leakage, or 50% Meals ITC overclaims.

### Iteration 1 — Initial `3-3-3` BN Regex Failure (Caught by Tests)
- **Design:** Initial `parseCraGstHstNumber` matched `(\d{3})[\s-]?(\d{3})[\s-]?(\d{3})\s*RT\s*(\d{4})`.
- **Observed Failure:** Failed on real-world Canadian `5-4` Business Number grouping (`89412-3456 RT 0001`, standard on CRA and Canadian POS receipts).
- **Fix:** Generalized digit capture to `((?:\d[\s-]?){8}\d)\s*RT\s*(\d{4})` with canonical 9-digit stripping (`894123456RT0001`).

### Implemented Iteration 2 — Corroborated Tip/FX Matcher + Closed-Loop CRA Pre-Post ITC Verifier
- **Design:**
  1. `src/lib/receipts/parse.ts`: Extracts `gstHstNumber`, `gstHstAmount`, `pstRstAmount`, `qstAmount`, `tipAmount`, and `currency` while preserving 100% backward compatibility with all existing receipt tests.
  2. `src/lib/receipts/match.ts`: Adds `normalizePayeeName` descriptor matching plus two strictly corroborated match modes (`tip_adjusted` gated on strong merchant + `≤ 5d` + hospitality/service cues; `fx_converted` gated on explicit `USD` vs `CAD` + `1.18×–1.58×` corridor + strong merchant + `≤ 7d`).
  3. `src/lib/receipts/cra-tax-verify.ts` + `service.ts` + `src/app/receipts/page.tsx`: Computes exact `claimableItc`, `nonRecoverableTax`, `tipAmount`, `netExpenseBase`, and statutory CRA checks directly in the Receipts Inbox with zero schema migrations.
- **Observed Result:** All 14 receipt test suites (`120/120` tests) pass; `600/600` synthetic benchmark evaluations pass with `100%` precision, `100%` recall, and `100%` CRA verification accuracy in `39.65 ms`.

---

## 4. Quantitative Benchmarks (`npm run bench:rnd`)

| Metric | Baseline (`dbcea51`) | Candidate (`RND-2026-009`) | Target |
| --- | ---: | ---: | ---: |
| Synthetic Evaluations | — | **`600`** (`300` matching + `300` CRA) | — |
| Receipt ↔ Bank Matching Precision | — | **`100.00%`** (`150 TP / 0 FP`) | ≥ 95% |
| Receipt ↔ Bank Matching Recall (Exact + Tip + FX) | `33.33%` | **`100.00%`** (`150 TP / 0 FN`) | ≥ 95% |
| CRA Pre-Post ITC Verification Accuracy | `0.00%` | **`100.00%`** (`300/300`) | 100% |
| Throughput (`evals/sec`) | — | **`15,132.1 evals/sec`** | ≥ 1,000 evals/sec |
| Latency `p50` / `p95` (`ms/eval`) | — | **`0.0160 ms` / `0.1035 ms`** | < 5 ms |

---

## 5. Conclusions & Next Roadmap Item

- **Outcome:** Hypothesis validated. LedgerPro now bridges OCR receipts, noisy Plaid bank feeds (including restaurant tips and USD→CAD FX charges), and CRA ITC rules before posting — with zero database migrations and zero LLM arithmetic.
- **Next Roadmap Item (`Phase 5C`):** AI-Ready Integration Hub (authenticated read-only MCP Server + OpenAPI v1 SDK exposing deterministic `Ask Your Books` DSL, `Books Health` radar, and GIFI/Trial Balance exports).
