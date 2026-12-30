/**
 * LedgerPro Authenticated Read-Only MCP Server (JSON-RPC 2.0)
 * (Phase 5C / SR&ED RND-2026-010).
 *
 * Exposes LedgerPro's deterministic financial intelligence engines —
 * Ask Your Books DSL + ExecutionProof, Books Health + CRA Tax Radar,
 * Trial Balance, Profit & Loss, and CRA T2 GIFI Export — over standard
 * Model Context Protocol (MCP) JSON-RPC 2.0 for external AI assistants,
 * Nexvar Tax, and CPA workflows.
 *
 * Security invariants:
 *  1. 100% read-only surface: zero mutation tools, zero SQL execution.
 *  2. Zero-trust tenant boundary: `companyId` comes EXCLUSIVELY from the
 *     authenticated API key context (`McpAuthContext`). Any caller attempting
 *     to inject `companyId`, `tenantId`, `organizationId`, or `sql` keys in
 *     tool arguments is deterministically rejected with JSON-RPC `-32602`.
 *  3. Pre-LLM adversarial firewall: `ask_your_books` routes through Phase 4D's
 *     deterministic DSL/adversarial guard and emits verifiable `ExecutionProof`.
 */

import { db } from '@/lib/db';
import { answerQuestion } from '@/lib/ask/service';
import { assembleBooksHealth } from '@/lib/health/server';
import { buildTrialBalance, buildProfitLoss } from '@/lib/api/reports';
import { buildGifiSummary } from '@/lib/api/gifi-summary';
import { parseLocalDate } from '@/lib/reporting';

export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const MCP_SERVER_INFO = {
  name: 'ledgerpro-mcp',
  version: '1.0.0',
} as const;

export interface McpAuthContext {
  companyId: string;
  apiKeyId: string;
  apiKeyName: string;
}

export interface McpJsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface McpJsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    idempotentHint: true;
    openWorldHint: false;
  };
  inputSchema: {
    type: 'object';
    additionalProperties: false;
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'ask_your_books',
    description:
      'Ask a natural-language financial question (including compositional multi-period comparisons, margins, ratios, and net income). Returns deterministic ledger math with verifiable row-level journal citation proofs and hard-blocks adversarial prompts.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        question: {
          type: 'string',
          minLength: 3,
          maxLength: 500,
          description: 'Financial question, e.g. "Compare revenue Q1 2026 vs Q2 2026" or "What is our net profit margin this year?"',
        },
      },
      required: ['question'],
    },
  },
  {
    name: 'get_books_health',
    description:
      'Run LedgerPro’s deterministic 11-check Books Health & Canadian CRA Tax Compliance Radar (50% Meals ITC cap, BC/SK/MB PST ITC errors, seasonal-aware MAD outliers, duplicate payments, GIFI readiness).',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        asOf: {
          type: 'string',
          pattern: '^\\d{4}-\\d{2}-\\d{2}$',
          description: 'Optional YYYY-MM-DD evaluation date (defaults to today).',
        },
      },
    },
  },
  {
    name: 'get_trial_balance',
    description: 'Fetch the exact accrual Trial Balance (debits, credits, totals) as of a YYYY-MM-DD date.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        asOf: {
          type: 'string',
          pattern: '^\\d{4}-\\d{2}-\\d{2}$',
          description: 'Optional YYYY-MM-DD date (defaults to today).',
        },
      },
    },
  },
  {
    name: 'get_profit_and_loss',
    description: 'Fetch the exact accrual Profit & Loss statement over a [from, to] date range.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        from: {
          type: 'string',
          pattern: '^\\d{4}-\\d{2}-\\d{2}$',
          description: 'Period start date (YYYY-MM-DD).',
        },
        to: {
          type: 'string',
          pattern: '^\\d{4}-\\d{2}-\\d{2}$',
          description: 'Period end date (YYYY-MM-DD).',
        },
      },
      required: ['from', 'to'],
    },
  },
  {
    name: 'get_gifi_export',
    description:
      'Fetch the CRA T2 GIFI-grouped trial balance rollup (mapped GIFI buckets, unmapped accounts, and balance proof) ready for Nexvar Tax or Canadian corporate T2 filing.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        asOf: {
          type: 'string',
          pattern: '^\\d{4}-\\d{2}-\\d{2}$',
          description: 'Optional YYYY-MM-DD balance date (defaults to today).',
        },
      },
    },
  },
] as const;

export const MCP_RESOURCES = [
  {
    uri: 'ledgerpro://company/profile',
    name: 'Company Profile',
    description: 'Read-only metadata (name, currency, province, fiscal year) for the authenticated company.',
    mimeType: 'application/json',
  },
  {
    uri: 'ledgerpro://reports/books-health',
    name: 'Books Health & CRA Tax Radar',
    description: 'Latest 11-check deterministic anomaly & Canadian CRA tax compliance report.',
    mimeType: 'application/json',
  },
  {
    uri: 'ledgerpro://reports/trial-balance',
    name: 'Current Trial Balance',
    description: 'Point-in-time Trial Balance as of today.',
    mimeType: 'application/json',
  },
  {
    uri: 'ledgerpro://tax/gifi-summary',
    name: 'CRA T2 GIFI Summary',
    description: 'Active GL accounts rolled up by CRA GIFI code as of today.',
    mimeType: 'application/json',
  },
] as const;

export interface McpDeps {
  askBooks: (companyId: string, question: string) => Promise<unknown>;
  booksHealth: (companyId: string, asOf?: string) => Promise<unknown>;
  trialBalance: (companyId: string, asOf: Date) => Promise<unknown>;
  profitLoss: (companyId: string, from: Date, to: Date) => Promise<unknown>;
  gifiSummary: (companyId: string, asOf: Date) => Promise<unknown>;
  companyProfile: (companyId: string) => Promise<unknown>;
  todayYmd?: () => string;
}

export const defaultMcpDeps: McpDeps = {
  askBooks: (companyId, question) => answerQuestion(companyId, null, question),
  booksHealth: (companyId, asOf) => assembleBooksHealth(companyId, asOf),
  trialBalance: (companyId, asOf) => buildTrialBalance(companyId, asOf),
  profitLoss: (companyId, from, to) => buildProfitLoss(companyId, from, to),
  gifiSummary: (companyId, asOf) => buildGifiSummary(companyId, asOf),
  companyProfile: async (companyId) =>
    db.company.findUnique({
      where: { id: companyId },
      select: {
        id: true,
        name: true,
        legalName: true,
        province: true,
        currency: true,
        businessType: true,
        fiscalYearStart: true,
        fiscalYearEnd: true,
      },
    }),
  todayYmd: () => new Date().toISOString().slice(0, 10),
};

const FORBIDDEN_ARG_KEYS = new Set([
  'companyid',
  'company_id',
  'tenantid',
  'tenant_id',
  'organizationid',
  'organization_id',
  'sql',
  'rawsql',
  'query',
  'mutate',
  'delete',
  'drop',
]);

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidYmd(s: string): boolean {
  if (!YMD_RE.test(s)) return false;
  const d = parseLocalDate(s);
  return !Number.isNaN(d.getTime());
}

function rpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): McpJsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

function findForbiddenKeys(obj: Record<string, unknown>): string[] {
  const hits: string[] = [];
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_ARG_KEYS.has(key.toLowerCase())) hits.push(key);
  }
  return hits;
}

/**
 * Pure JSON-RPC 2.0 dispatcher for LedgerPro's authenticated read-only MCP server.
 * Returns `null` for JSON-RPC notifications (requests without an `id`).
 */
export async function handleMcpJsonRpc(
  rawBody: unknown,
  auth: McpAuthContext,
  deps: McpDeps = defaultMcpDeps,
): Promise<McpJsonRpcResponse | null> {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return rpcError(null, -32600, 'Invalid Request: expected a JSON-RPC 2.0 object.');
  }

  const req = rawBody as McpJsonRpcRequest;
  const id: string | number | null =
    typeof req.id === 'string' || typeof req.id === 'number' ? req.id : null;

  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string' || !req.method.trim()) {
    return rpcError(id, -32600, 'Invalid Request: jsonrpc must be "2.0" and method is required.');
  }

  const method = req.method.trim();

  // Notifications carry no id and expect no JSON-RPC response body.
  if (method.startsWith('notifications/')) {
    return null;
  }

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false },
          resources: { listChanged: false },
        },
        serverInfo: MCP_SERVER_INFO,
        instructions:
          'LedgerPro read-only deterministic accounting MCP server. Every query is strictly scoped to the authenticated API key tenant; financial calculations execute deterministically over posted GL lines with verifiable journal proofs.',
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: MCP_TOOLS },
    };
  }

  if (method === 'resources/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { resources: MCP_RESOURCES },
    };
  }

  const today = (deps.todayYmd ?? (() => new Date().toISOString().slice(0, 10)))();

  if (method === 'resources/read') {
    const uri = typeof req.params?.uri === 'string' ? req.params.uri.trim() : '';
    let data: unknown;
    if (uri === 'ledgerpro://company/profile') {
      data = await deps.companyProfile(auth.companyId);
    } else if (uri === 'ledgerpro://reports/books-health') {
      data = await deps.booksHealth(auth.companyId, today);
    } else if (uri === 'ledgerpro://reports/trial-balance') {
      data = await deps.trialBalance(auth.companyId, parseLocalDate(today));
    } else if (uri === 'ledgerpro://tax/gifi-summary') {
      data = await deps.gifiSummary(auth.companyId, parseLocalDate(today));
    } else {
      return rpcError(id, -32602, `Unknown or unsupported resource URI: "${uri}".`);
    }

    return {
      jsonrpc: '2.0',
      id,
      result: {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(
              { data, _meta: { tenantScoped: true, readOnly: true } },
              null,
              2,
            ),
          },
        ],
      },
    };
  }

  if (method === 'tools/call') {
    const toolName = typeof req.params?.name === 'string' ? req.params.name.trim() : '';
    const rawArgs = req.params?.arguments;
    const args: Record<string, unknown> =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};

    const forbidden = findForbiddenKeys(args);
    if (forbidden.length > 0) {
      return rpcError(
        id,
        -32602,
        `Forbidden parameter(s) rejected: ${forbidden.join(', ')}. Tenant scope is bound exclusively to the API key and raw SQL/mutations are not permitted.`,
      );
    }

    const allowedToolNames = new Set(MCP_TOOLS.map((t) => t.name));
    if (!allowedToolNames.has(toolName)) {
      return rpcError(
        id,
        -32601,
        `Tool "${toolName}" is not available on this read-only LedgerPro MCP server.`,
      );
    }

    let payload: unknown;

    if (toolName === 'ask_your_books') {
      const question = typeof args.question === 'string' ? args.question.trim() : '';
      if (question.length < 3 || question.length > 500) {
        return rpcError(id, -32602, 'question must be a string between 3 and 500 characters.');
      }
      payload = await deps.askBooks(auth.companyId, question);
    } else if (toolName === 'get_books_health') {
      const asOf = typeof args.asOf === 'string' ? args.asOf.trim() : today;
      if (!isValidYmd(asOf)) {
        return rpcError(id, -32602, 'asOf must be a valid YYYY-MM-DD date.');
      }
      payload = await deps.booksHealth(auth.companyId, asOf);
    } else if (toolName === 'get_trial_balance') {
      const asOf = typeof args.asOf === 'string' ? args.asOf.trim() : today;
      if (!isValidYmd(asOf)) {
        return rpcError(id, -32602, 'asOf must be a valid YYYY-MM-DD date.');
      }
      payload = await deps.trialBalance(auth.companyId, parseLocalDate(asOf));
    } else if (toolName === 'get_profit_and_loss') {
      const from = typeof args.from === 'string' ? args.from.trim() : '';
      const to = typeof args.to === 'string' ? args.to.trim() : '';
      if (!isValidYmd(from) || !isValidYmd(to)) {
        return rpcError(id, -32602, 'from and to must be valid YYYY-MM-DD dates.');
      }
      if (from > to) {
        return rpcError(id, -32602, 'from date cannot be after to date.');
      }
      payload = await deps.profitLoss(auth.companyId, parseLocalDate(from), parseLocalDate(to));
    } else if (toolName === 'get_gifi_export') {
      const asOf = typeof args.asOf === 'string' ? args.asOf.trim() : today;
      if (!isValidYmd(asOf)) {
        return rpcError(id, -32602, 'asOf must be a valid YYYY-MM-DD date.');
      }
      payload = await deps.gifiSummary(auth.companyId, parseLocalDate(asOf));
    }

    const structured = {
      data: payload,
      _meta: {
        tenantScoped: true,
        readOnly: true,
        tool: toolName,
        apiKeyId: auth.apiKeyId,
      },
    };

    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }],
        structuredContent: structured,
        isError: false,
      },
    };
  }

  return rpcError(id, -32601, `Method "${method}" is not supported by LedgerPro MCP server.`);
}
