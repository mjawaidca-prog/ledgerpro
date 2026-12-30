# R&D Experiment Log — `<EXPERIMENT_ID>: <Short Title>`

> **CRA SR&ED Contemporaneous Documentation Template**
> Record every non-routine engineering investigation involving technological uncertainty, algorithmic iteration, or quantitative trade-offs (e.g., reconciliation subset-sum matching, payee normalization & memory-based categorization, GIFI learning/ranking, Canadian tax-rule resolution, or multi-tenant bank-feed pagination/dedupe).
> Fill this out **during** the investigation (not retroactively) and link exact commit SHAs and benchmark outputs.

---

## Metadata

| Field | Value |
| --- | --- |
| **Experiment ID** | `RND-YYYY-NNN` |
| **Date Started / Completed** | `YYYY-MM-DD` → `YYYY-MM-DD` |
| **Lead / Contributors** | `<Names / Roles>` |
| **Subsystem** | `recon` \| `ai-categorization` \| `gifi-learning` \| `bank-feed` \| `tax-engine` \| `consolidation` |
| **Linked Branch / PR(s)** | `<branch>` / `#<PR>` |
| **Linked Commit SHAs** | `<sha1>`, `<sha2>` |
| **Benchmark Command** | `npm run bench:rnd` (or specific harness command) |

---

## 1. Objective & Hypothesis

- **Goal:** What measurable capability or invariant are we attempting to achieve?
- **Testable Hypothesis:** State a falsifiable claim with concrete target metrics (e.g., *"Bounded 2–3 document subset-sum matching with payee-memory tie-breaking will achieve ≥ 95% Top-1 accuracy on synthetic multi-invoice deposits while keeping p95 latency under 5 ms per bank row"*).

---

## 2. Technological Uncertainty

Describe specifically **why** standard practice or off-the-shelf libraries were insufficient or why the outcome could not be known in advance:

- **Input / Domain Ambiguity:** (e.g., noisy bank statement descriptors, truncated payee strings, duplicate amounts across multiple open invoices, variable FX/fee remainders, ambiguous multi-category merchants)
- **Hard Accounting Constraints:** (e.g., exact-to-the-cent reconciliation gate, zero silent auto-posting, zero false re-proposal of reviewer-rejected pairings, deterministic reproducibility, Vercel serverless execution budget)
- **Unknowns Requiring Experimentation:** What trade-offs (precision vs. recall, combinatorial search cap vs. latency, memory agreement threshold vs. abstention rate) could not be resolved purely theoretically?

---

## 3. Systematic Investigation — Alternatives Tested & Failed Approaches

Document each iteration chronologically, **including approaches that failed or were rejected** (this is critical evidence of systematic investigation):

### Iteration 1 — `<Approach Name>`
- **Design:** `<Summary of algorithm/heuristic/threshold>`
- **Observed Result:** `<Quantitative output from benchmark or test suite>`
- **Failure Mode / Limitation:** `<Why it fell short or violated an invariant>`
- **Commit / Diff Reference:** `<sha or file path>`

### Iteration 2 — `<Approach Name>`
- **Design:** `<What changed based on Iteration 1 findings>`
- **Observed Result:** `<Quantitative output>`
- **Trade-offs Remaining:** `<Edge cases or remaining gaps>`
- **Commit / Diff Reference:** `<sha or file path>`

---

## 4. Quantitative Benchmarks

Capture reproducible, zero-network benchmark results before and after changes (using synthetic, non-client data only — **never** include real client PII or production ledger figures).

| Metric | Baseline (`<commit>`) | Candidate (`<commit>`) | Delta | Target |
| --- | ---: | ---: | ---: | ---: |
| Top-1 Exact Accuracy | — | — | — | ≥ 95% |
| Recall@3 | — | — | — | ≥ 98% |
| Precision (Non-Abstained) | — | — | — | ≥ 98% |
| False-Positive Rate on Noisy/Ambiguous Rows | — | — | — | 0% |
| Throughput (`rows/sec`) | — | — | — | — |
| Latency `p50` / `p95` (`ms/row`) | — | — | — | < 5 ms |

**Raw JSON / CLI Snapshot:**
```text
<paste exact output of `npm run bench:rnd` here>
```

---

## 5. Conclusions & Technological Advancement

- **Outcome:** Was the hypothesis validated, partially validated, or refuted?
- **Knowledge Gained:** What concrete architectural or algorithmic principle did the team establish that can be reused in future LedgerPro modules?
- **Follow-up Hypotheses:** What open technological uncertainties remain for the next iteration?
