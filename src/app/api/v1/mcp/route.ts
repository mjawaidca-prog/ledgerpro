import { NextRequest, NextResponse } from 'next/server';
import { authenticateApiRequest } from '@/lib/api/auth';
import {
  handleMcpJsonRpc,
  MCP_PROTOCOL_VERSION,
  MCP_RESOURCES,
  MCP_SERVER_INFO,
  MCP_TOOLS,
} from '@/lib/mcp/server';
import { auditLog } from '@/lib/api-helpers';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/mcp — public MCP discovery manifest (metadata only, grants nothing).
 */
export async function GET() {
  return NextResponse.json(
    {
      name: MCP_SERVER_INFO.name,
      version: MCP_SERVER_INFO.version,
      protocolVersion: MCP_PROTOCOL_VERSION,
      transport: 'streamable-http-jsonrpc-2.0',
      readOnly: true,
      auth: 'Authorization: Bearer lp_live_… (read permission; Settings → Developer / API Access)',
      tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description })),
      resources: MCP_RESOURCES.map((r) => ({ uri: r.uri, name: r.name })),
    },
    { headers: { 'cache-control': 'public, max-age=300' } },
  );
}

/**
 * POST /api/v1/mcp — authenticated read-only MCP JSON-RPC 2.0 endpoint.
 * Tenant scope is derived exclusively from the API key; zero mutations allowed.
 */
export async function POST(req: NextRequest) {
  const { context, error } = await authenticateApiRequest(req, {
    permission: 'read',
    rateScope: 'report',
  });
  if (error) return error;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON body.' } },
      { status: 400 },
    );
  }

  try {
    const response = await handleMcpJsonRpc(body, {
      companyId: context!.companyId,
      apiKeyId: context!.apiKeyId,
      apiKeyName: context!.apiKeyName,
    });

    if (response === null) {
      return new NextResponse(null, { status: 204 });
    }

    const method = typeof (body as any)?.method === 'string' ? (body as any).method : 'unknown';
    if (method === 'tools/call' || method === 'resources/read') {
      await auditLog(
        context!.companyId,
        undefined,
        'api.mcp.read',
        'api_key',
        context!.apiKeyId,
        undefined,
        {
          method,
          target: (body as any)?.params?.name ?? (body as any)?.params?.uri ?? null,
          hadError: Boolean(response.error),
        },
      ).catch(() => {});
    }

    return NextResponse.json(response, { status: 200 });
  } catch (err) {
    console.error('POST /api/v1/mcp error:', err);
    return NextResponse.json(
      { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal MCP server error.' } },
      { status: 500 },
    );
  }
}
