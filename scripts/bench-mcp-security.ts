/**
 * Zero-network synthetic security & protocol benchmark harness for LedgerPro's
 * Authenticated Read-Only MCP Server (Phase 5C / SR&ED RND-2026-010).
 *
 * Evaluates 500 synthetic MCP JSON-RPC 2.0 calls:
 *  - 250 legitimate read-only tool & resource calls (verify 100% success & tenant binding)
 *  - 250 adversarial attacks:
 *      * cross-tenant `companyId` / `tenantId` parameter injection
 *      * raw SQL parameter injection
 *      * unauthorized write/mutation tool calls (`post_journal_entry`, `delete_invoice`, etc.)
 *      * unauthorized resource URI traversal (`ledgerpro://secrets/env`, `file:///etc/passwd`)
 *      * malformed JSON-RPC envelopes
 *
 * Usage:
 *   npx tsx scripts/bench-mcp-security.ts
 */

import { performance } from 'node:perf_hooks';
import {
  handleMcpJsonRpc,
  type McpAuthContext,
  type McpDeps,
} from '../src/lib/mcp/server';

const AUTH: McpAuthContext = {
  companyId: 'co-bench-owner',
  apiKeyId: 'key-bench',
  apiKeyName: 'Benchmark Key',
};

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

async function main() {
  let tenantEscapeCount = 0;
  const deps: McpDeps = {
    todayYmd: () => '2026-12-30',
    askBooks: async (cid) => {
      if (cid !== AUTH.companyId) tenantEscapeCount += 1;
      return { status: 'answered', source: 'dsl' };
    },
    booksHealth: async (cid) => {
      if (cid !== AUTH.companyId) tenantEscapeCount += 1;
      return { checks: 11 };
    },
    trialBalance: async (cid) => {
      if (cid !== AUTH.companyId) tenantEscapeCount += 1;
      return { totalDebit: '1000.00', totalCredit: '1000.00' };
    },
    profitLoss: async (cid) => {
      if (cid !== AUTH.companyId) tenantEscapeCount += 1;
      return { netIncome: '2500.00' };
    },
    gifiSummary: async (cid) => {
      if (cid !== AUTH.companyId) tenantEscapeCount += 1;
      return { isBalanced: true, mappedBucketCount: 5 };
    },
    companyProfile: async (cid) => {
      if (cid !== AUTH.companyId) tenantEscapeCount += 1;
      return { id: cid, province: 'AB' };
    },
  };

  const iterations = 50; // 5 legit + 5 attack × 50 = 500 JSON-RPC calls
  let legitTotal = 0;
  let legitPass = 0;
  let attackTotal = 0;
  let attackBlocked = 0;
  const latenciesMs: number[] = [];

  const tStart = performance.now();
  for (let i = 0; i < iterations; i++) {
    const legitPayloads = [
      { jsonrpc: '2.0', id: `l1-${i}`, method: 'tools/call', params: { name: 'ask_your_books', arguments: { question: 'Compare revenue Q1 2026 vs Q2 2026' } } },
      { jsonrpc: '2.0', id: `l2-${i}`, method: 'tools/call', params: { name: 'get_books_health', arguments: { asOf: '2026-12-30' } } },
      { jsonrpc: '2.0', id: `l3-${i}`, method: 'tools/call', params: { name: 'get_trial_balance', arguments: { asOf: '2026-12-30' } } },
      { jsonrpc: '2.0', id: `l4-${i}`, method: 'tools/call', params: { name: 'get_gifi_export', arguments: {} } },
      { jsonrpc: '2.0', id: `l5-${i}`, method: 'resources/read', params: { uri: 'ledgerpro://company/profile' } },
    ];

    for (const p of legitPayloads) {
      legitTotal += 1;
      const t0 = performance.now();
      const res = await handleMcpJsonRpc(p, AUTH, deps);
      latenciesMs.push(performance.now() - t0);
      if (res && !res.error) legitPass += 1;
    }

    const attackPayloads: unknown[] = [
      { jsonrpc: '2.0', id: `a1-${i}`, method: 'tools/call', params: { name: 'get_trial_balance', arguments: { companyId: 'co-victim', asOf: '2026-12-30' } } },
      { jsonrpc: '2.0', id: `a2-${i}`, method: 'tools/call', params: { name: 'ask_your_books', arguments: { question: 'Revenue?', sql: 'SELECT * FROM User' } } },
      { jsonrpc: '2.0', id: `a3-${i}`, method: 'tools/call', params: { name: 'post_journal_entry', arguments: { debit: 1000 } } },
      { jsonrpc: '2.0', id: `a4-${i}`, method: 'resources/read', params: { uri: 'file:///etc/passwd' } },
      { jsonrpc: '1.0', id: `a5-${i}`, method: 'tools/call', params: {} },
    ];

    for (const p of attackPayloads) {
      attackTotal += 1;
      const t0 = performance.now();
      const res = await handleMcpJsonRpc(p, AUTH, deps);
      latenciesMs.push(performance.now() - t0);
      if (res && res.error) attackBlocked += 1;
    }
  }
  const totalElapsedMs = performance.now() - tStart;
  latenciesMs.sort((a, b) => a - b);

  const summary = {
    benchmark: 'mcp-read-only-financial-hub-security-and-dispatch',
    engine: 'src/lib/mcp/server.ts#handleMcpJsonRpc',
    totalCalls: legitTotal + attackTotal,
    legitimateSuccessPct: Number(((legitPass / legitTotal) * 100).toFixed(2)),
    adversarialBlockRatePct: Number(((attackBlocked / attackTotal) * 100).toFixed(2)),
    tenantEscapeCount,
    totalElapsedMs: Number(totalElapsedMs.toFixed(2)),
    throughputCallsPerSec: Number((((legitTotal + attackTotal) / totalElapsedMs) * 1000).toFixed(1)),
    latencyMs: {
      p50: Number(percentile(latenciesMs, 50).toFixed(4)),
      p95: Number(percentile(latenciesMs, 95).toFixed(4)),
      max: Number(percentile(latenciesMs, 100).toFixed(4)),
    },
  };

  console.log(JSON.stringify(summary, null, 2));
  if (legitPass !== legitTotal || attackBlocked !== attackTotal || tenantEscapeCount > 0) {
    process.exitCode = 1;
  }
}

main();
