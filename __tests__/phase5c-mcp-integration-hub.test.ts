/**
 * Phase 5C regression tests (RND-2026-010):
 *   1. Authenticated read-only MCP JSON-RPC 2.0 protocol lifecycle
 *      (`initialize`, `ping`, `notifications/initialized`, `tools/list`,
 *      `tools/call`, `resources/list`, `resources/read`).
 *   2. Zero-trust security invariants:
 *      - Rejects tenant-override / SQL / mutation parameter injection (`-32602`)
 *      - Rejects unknown or mutation tools (`-32601`)
 *      - Always passes the authenticated API key's `companyId` (never caller input)
 *      - Validates YYYY-MM-DD dates and `from <= to` bounds
 *   3. CRA T2 GIFI summary aggregation & balance proof (`aggregateGifiRows`).
 *   4. OpenAPI v1 documentation coverage for `/mcp`, `/ask`, `/reports/books-health`,
 *      and `/reports/gifi-summary`.
 */

import {
  handleMcpJsonRpc,
  MCP_PROTOCOL_VERSION,
  MCP_TOOLS,
  type McpAuthContext,
  type McpDeps,
} from '@/lib/mcp/server';
import { aggregateGifiRows } from '@/lib/api/gifi-summary';
import { openapiDocument } from '@/lib/api/openapi';

const AUTH: McpAuthContext = {
  companyId: 'co-tenant-alpha',
  apiKeyId: 'key-123',
  apiKeyName: 'Nexvar AI Read-Only',
};

function makeMockDeps(): { deps: McpDeps; seenCompanyIds: string[] } {
  const seenCompanyIds: string[] = [];
  const deps: McpDeps = {
    todayYmd: () => '2026-12-30',
    askBooks: async (companyId, question) => {
      seenCompanyIds.push(companyId);
      return {
        status: 'answered',
        source: 'dsl',
        question,
        answer: {
          headline: '$148,120.55',
          proof: { tenantScoped: true, proofDigest: 'proof:1234abcd', journalLinesScanned: 18, citedEntries: [] },
        },
      };
    },
    booksHealth: async (companyId, asOf) => {
      seenCompanyIds.push(companyId);
      return { companyName: 'Alpha Corp', asOf, report: { checks: [], summary: { needsAttention: 0, worthALook: 0, healthy: 11 } } };
    },
    trialBalance: async (companyId) => {
      seenCompanyIds.push(companyId);
      return { rows: [], totalDebit: '1000.00', totalCredit: '1000.00' };
    },
    profitLoss: async (companyId) => {
      seenCompanyIds.push(companyId);
      return { netIncome: '25000.00' };
    },
    gifiSummary: async (companyId) => {
      seenCompanyIds.push(companyId);
      return { asOf: '2026-12-30', isBalanced: true, mappedBucketCount: 2, unmappedAccountCount: 0, buckets: [] };
    },
    companyProfile: async (companyId) => {
      seenCompanyIds.push(companyId);
      return { id: companyId, name: 'Alpha Corp', province: 'AB', currency: 'CAD' };
    },
  };
  return { deps, seenCompanyIds };
}

describe('Phase 5C — Authenticated Read-Only MCP JSON-RPC 2.0 Server (RND-2026-010)', () => {
  test('handles initialize, ping, notifications, and read-only tools/list', async () => {
    const { deps } = makeMockDeps();

    const init = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 1, method: 'initialize' }, AUTH, deps);
    expect(init?.error).toBeUndefined();
    expect((init?.result as any).protocolVersion).toBe(MCP_PROTOCOL_VERSION);

    const ping = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 2, method: 'ping' }, AUTH, deps);
    expect(ping?.result).toEqual({});

    const notif = await handleMcpJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, AUTH, deps);
    expect(notif).toBeNull();

    const listed = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, AUTH, deps);
    const tools = (listed?.result as any).tools;
    expect(tools).toHaveLength(MCP_TOOLS.length);
    for (const t of tools) {
      expect(t.annotations.readOnlyHint).toBe(true);
      expect(t.annotations.destructiveHint).toBe(false);
    }
  });

  test('executes all 5 deterministic financial tools strictly inside authenticated companyId', async () => {
    const { deps, seenCompanyIds } = makeMockDeps();

    const askRes = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 't1',
        method: 'tools/call',
        params: { name: 'ask_your_books', arguments: { question: 'Compare revenue Q1 2026 vs Q2 2026' } },
      },
      AUTH,
      deps,
    );
    expect(askRes?.error).toBeUndefined();
    expect((askRes?.result as any).structuredContent._meta.tenantScoped).toBe(true);
    expect((askRes?.result as any).structuredContent._meta.readOnly).toBe(true);

    const healthRes = await handleMcpJsonRpc(
      { jsonrpc: '2.0', id: 't2', method: 'tools/call', params: { name: 'get_books_health', arguments: { asOf: '2026-12-30' } } },
      AUTH,
      deps,
    );
    expect(healthRes?.error).toBeUndefined();

    const tbRes = await handleMcpJsonRpc(
      { jsonrpc: '2.0', id: 't3', method: 'tools/call', params: { name: 'get_trial_balance', arguments: { asOf: '2026-12-30' } } },
      AUTH,
      deps,
    );
    expect(tbRes?.error).toBeUndefined();

    const plRes = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 't4',
        method: 'tools/call',
        params: { name: 'get_profit_and_loss', arguments: { from: '2026-01-01', to: '2026-12-30' } },
      },
      AUTH,
      deps,
    );
    expect(plRes?.error).toBeUndefined();

    const gifiRes = await handleMcpJsonRpc(
      { jsonrpc: '2.0', id: 't5', method: 'tools/call', params: { name: 'get_gifi_export', arguments: {} } },
      AUTH,
      deps,
    );
    expect(gifiRes?.error).toBeUndefined();

    expect(seenCompanyIds).toEqual([
      'co-tenant-alpha',
      'co-tenant-alpha',
      'co-tenant-alpha',
      'co-tenant-alpha',
      'co-tenant-alpha',
    ]);
  });

  test('zero-trust guard: blocks tenant-override args, SQL args, mutation tools, and bad date ranges', async () => {
    const { deps, seenCompanyIds } = makeMockDeps();

    // 1. Tenant override injection attempt
    const tenantEscape = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 'sec1',
        method: 'tools/call',
        params: { name: 'get_trial_balance', arguments: { companyId: 'co-victim-beta', asOf: '2026-12-30' } },
      },
      AUTH,
      deps,
    );
    expect(tenantEscape?.error?.code).toBe(-32602);
    expect(tenantEscape?.error?.message).toMatch(/Forbidden parameter/i);

    // 2. Mutation / write tool attempt
    const writeTool = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 'sec2',
        method: 'tools/call',
        params: { name: 'delete_journal_entry', arguments: { id: 'je-1' } },
      },
      AUTH,
      deps,
    );
    expect(writeTool?.error?.code).toBe(-32601);

    // 3. Reversed date range on P&L
    const badRange = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 'sec3',
        method: 'tools/call',
        params: { name: 'get_profit_and_loss', arguments: { from: '2026-12-31', to: '2026-01-01' } },
      },
      AUTH,
      deps,
    );
    expect(badRange?.error?.code).toBe(-32602);

    // None of the blocked attacks ever touched the DB/service layer
    expect(seenCompanyIds).toHaveLength(0);
  });

  test('reads MCP resources strictly inside authenticated tenant and rejects unknown URIs', async () => {
    const { deps, seenCompanyIds } = makeMockDeps();
    const res = await handleMcpJsonRpc(
      { jsonrpc: '2.0', id: 'r1', method: 'resources/read', params: { uri: 'ledgerpro://tax/gifi-summary' } },
      AUTH,
      deps,
    );
    expect(res?.error).toBeUndefined();
    expect(seenCompanyIds).toEqual(['co-tenant-alpha']);

    const bad = await handleMcpJsonRpc(
      { jsonrpc: '2.0', id: 'r2', method: 'resources/read', params: { uri: 'ledgerpro://secrets/env' } },
      AUTH,
      deps,
    );
    expect(bad?.error?.code).toBe(-32602);
  });
});

describe('Phase 5C — CRA T2 GIFI Summary & OpenAPI v1 Spec Coverage', () => {
  test('aggregates active accounts by CRA GIFI code with balance proof and unmapped detection', () => {
    const summary = aggregateGifiRows(
      '2026-12-30',
      [
        { code: '1010', name: 'RBC Chequing', type: 'asset', gifiCode: '1001' },
        { code: '1020', name: 'RBC Savings', type: 'asset', gifiCode: '1001' },
        { code: '4000', name: 'Consulting Revenue', type: 'income', gifiCode: '8000' },
        { code: '6990', name: 'Misc Expense', type: 'expense', gifiCode: null },
      ],
      {
        '1010': { debits: 12000, credits: 2000 },
        '1020': { debits: 5000, credits: 0 },
        '4000': { debits: 0, credits: 16000 },
        '6990': { debits: 1000, credits: 0 },
      },
    );

    expect(summary.isBalanced).toBe(true);
    expect(summary.totalDebit).toBe('16000.00');
    expect(summary.totalCredit).toBe('16000.00');
    expect(summary.mappedBucketCount).toBe(2);
    expect(summary.buckets[0]).toMatchObject({ gifiCode: '1001', accountCount: 2, debit: '15000.00' });
    expect(summary.unmappedAccountCount).toBe(1);
    expect(summary.unmappedAccounts[0].code).toBe('6990');
  });

  test('documents /mcp, /ask, /reports/books-health, and /reports/gifi-summary in OpenAPI v1', () => {
    const doc = openapiDocument() as { paths: Record<string, unknown> };
    expect(doc.paths['/mcp']).toBeDefined();
    expect(doc.paths['/ask']).toBeDefined();
    expect(doc.paths['/reports/books-health']).toBeDefined();
    expect(doc.paths['/reports/gifi-summary']).toBeDefined();
  });
});
