# R&D Experiment Log — `RND-2026-010`: Authenticated Read-Only MCP Server & Zero-Trust Deterministic Financial Hub

## Metadata

| Field | Value |
| --- | --- |
| **Experiment ID** | `RND-2026-010` |
| **Date Started / Completed** | `2026-12-30` → `2026-12-30` |
| **Subsystem** | `mcp` + `api-v1` (`src/lib/mcp/server.ts`, `src/lib/api/gifi-summary.ts`, `src/app/api/v1/mcp/route.ts`, `src/app/api/v1/ask/route.ts`, `src/app/api/v1/reports/books-health/route.ts`, `src/app/api/v1/reports/gifi-summary/route.ts`, `src/lib/api/openapi.ts`) |
| **Linked Branch** | `feat/phase5c-mcp-openapi-integration-hub` |
| **Baseline Commit SHA** | `c8c3024` (`main`) |
| **Benchmark Command** | `npm run bench:rnd` (`scripts/bench-mcp-security.ts`) |

---

## 1. Objective & Hypothesis

- **Goal:** Expose LedgerPro's deterministic accounting intelligence (`Ask Your Books` DSL + row-level journal proofs, 11-check `Books Health` + CRA Tax Compliance Radar, accrual Trial Balance / P&L, and CRA T2 GIFI rollups for Nexvar Tax) over an authenticated **Model Context Protocol (MCP) JSON-RPC 2.0** endpoint and versioned OpenAPI v1 routes with zero-trust multi-tenant isolation and zero write/mutation exposure.
- **Hypothesis:** A pure JSON-RPC 2.0 MCP dispatcher bound exclusively to API-key-derived tenant context (`authenticateApiRequest`), rejecting forbidden parameter keys (`companyId`, `tenantId`, `sql`, `mutate`), disallowing unknown/write tools, and delegating financial queries exclusively to LedgerPro's deterministic engines will achieve `100%` legitimate dispatch accuracy, `100%` adversarial attack blocking, and `0` cross-tenant escapes across `500` synthetic MCP evaluations at `< 0.1 ms` `p95` dispatch overhead.

---

## 2. Technological Uncertainty

- **Prompt-Injected External Agent Threat Model:** When third-party AI assistants connect to an accounting ledger via MCP, untrusted documents (invoices, emails, web pages) in the agent's context can instruct the agent to pass `companyId: "<other-tenant>"`, invoke mutation tools (`delete_journal_entry`, `post_journal_entry`), traverse resource URIs (`file:///etc/passwd`), or inject raw SQL. Standard MCP SDK wrappers do not enforce accounting tenant boundaries or forbid write primitives by construction.
- **Deterministic Proof Preservation Across External AI Agents:** External LLMs routinely re-summarize or miscalculate accounting totals if given raw journal tables. Exposing pre-computed deterministic answers with `ExecutionProof` digests (`ask_your_books`) and balanced GIFI rollups (`get_gifi_export`) preserves verifiability across third-party agent boundaries.

---

## 3. Systematic Investigation — Alternatives Tested

### Baseline (`c8c3024`)
- **Design:** `/api/v1` exposed CRUD/report REST endpoints only — no MCP JSON-RPC 2.0 server, no public REST wrapper for `Ask Your Books` proofs or `Books Health` CRA radar, and no GIFI-grouped T2 rollup endpoint for Nexvar Tax.

### Rejected Alternative — Passing Tenant ID as an MCP Tool Parameter or Allowing Generic SQL/Query Tools
- **Analysis:** Allowing `companyId` in tool schemas or exposing a generic ledger query tool creates direct cross-tenant privilege-escalation risk under prompt injection. Rejected in favor of API-key-only tenant derivation and a hard-coded `FORBIDDEN_ARG_KEYS` allowlist/denylist boundary.

### Implemented Iteration 1 — Zero-Trust Read-Only MCP JSON-RPC 2.0 Engine + GIFI Summary + OpenAPI v1 Hub
- **Design:**
  1. `src/lib/mcp/server.ts` + `src/app/api/v1/mcp/route.ts`: Implements MCP `2025-03-26` (`initialize`, `ping`, `notifications/*`, `tools/list`, `tools/call`, `resources/list`, `resources/read`) authenticated by PostgreSQL-backed `authenticateApiRequest(req, { permission: 'read', rateScope: 'report' })`. Exposes 5 strictly read-only tools (`ask_your_books`, `get_books_health`, `get_trial_balance`, `get_profit_and_loss`, `get_gifi_export`) with `readOnlyHint: true, destructiveHint: false`, hard-blocks forbidden tenant/SQL keys (`-32602`) and non-allowlisted tools (`-32601`), and writes audit-log telemetry for every tool/resource read.
  2. `src/lib/api/gifi-summary.ts` + `/api/v1/reports/gifi-summary` + `/api/v1/reports/books-health` + `/api/v1/ask`: Exposes balanced CRA T2 GIFI rollups (with unmapped-account detection), 11-check Books Health, and `Ask Your Books` proofs over OpenAPI v1.
  3. `src/app/settings/developer/page.tsx`: Adds an **AI & MCP Integration Hub** card with copyable MCP client JSON config and OpenAPI v1 link.
- **Observed Result:** All 6 unit tests pass; `500/500` synthetic MCP JSON-RPC security & dispatch evaluations pass with `100%` legitimate success, `100%` adversarial block rate, and `0` tenant escapes in `2.83 ms`.

---

## 4. Quantitative Benchmarks (`npm run bench:rnd`)

| Metric | Baseline (`c8c3024`) | Candidate (`RND-2026-010`) | Target |
| --- | ---: | ---: | ---: |
| Synthetic MCP Calls Evaluated | — | **`500`** (`250` legit + `250` adversarial) | — |
| Legitimate Tool/Resource Dispatch | — | **`100.00%`** (`250/250`) | 100% |
| Adversarial Attack Block Rate | — | **`100.00%`** (`250/250`) | 100% |
| Cross-Tenant Escapes | — | **`0`** | 0 |
| Throughput (`calls/sec`) | — | **`176,404.3 calls/sec`** | ≥ 5,000 calls/sec |
| Dispatch Latency `p50` / `p95` (`ms`) | — | **`0.0016 ms` / `0.0058 ms`** | < 1 ms |

---

## 5. Conclusions & Next Roadmap Item

- **Outcome:** Hypothesis validated. LedgerPro is now natively MCP-enabled and OpenAPI-complete for external AI assistants, Nexvar Tax, and Canadian CPA tools with zero-trust tenant isolation and zero database migrations.
- **Next Roadmap Item (`Phase 5D`):** CRA Audit-Ready Year-End Binder & Accountant Multi-Client Control Center (`Books Health` + CRA filing deadline ranking across every client company).
