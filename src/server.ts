import 'dotenv/config';
import { z } from 'zod';
import * as http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

// ---------- Config ----------
const BASE = process.env.TRIPLESHOT_BASE ?? 'https://api.tripleshot.ai';
const TIMEOUT_MS = Number(process.env.HTTP_TIMEOUT_MS ?? 15000);
const PORT = Number(process.env.PORT ?? 8787);
const BIND = process.env.BIND ?? '127.0.0.1';
const MCP_TOKEN = process.env.MCP_TOKEN; // optional shared secret

// ---------- Helpers ----------
async function httpGet(path: string, params?: Record<string, any>) {
  const url = new URL(path, BASE);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { accept: 'application/json' } });
    const txt = await res.text();
    try {
      const json = JSON.parse(txt);
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${JSON.stringify(json)}`);
      return json;
    } catch {
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${txt.slice(0, 500)}`);
      return { raw: txt };
    }
  } finally {
    clearTimeout(timer);
  }
}

function renderTemplate(tpl: string, vars: Record<string, unknown>) {
  return tpl.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, k) => {
    const v = vars[k];
    return v === undefined || v === null ? `{{${k}}}` : String(v);
  });
}

// ---------- MCP server ----------
const mcp = new McpServer(
  {
    name: 'mcp-tripleshot-http',
    version: '1.0.0',
    description: 'Streamable HTTP MCP for api.tripleshot.ai'
  },
  { capabilities: { tools: {} } }
);

type Structured = Record<string, unknown>;
function toolResult(data: unknown) {
  const structured: Structured | undefined =
    data !== null && typeof data === 'object' ? (data as Structured) : undefined;
  return {
    ...(structured ? { structuredContent: structured } : {}),
    content: [
      {
        type: 'text' as const,
        text: typeof data === 'string' ? data : JSON.stringify(data, null, 2)
      }
    ]
  };
}

// ---------- Tools ----------
mcp.registerTool(
  'list_communities',
  {
    description: 'Return all communities from /api/public/communities.',
    inputSchema: {}
  },
  async () => toolResult(await httpGet('/api/public/communities'))
);

mcp.registerTool(
  'search_prompts',
  {
    description: 'Search prompts via /api/public/prompts/search.',
    inputSchema: {
      q: z.string().min(1, 'q is required'),
      community: z.number().int().optional(),
      limit: z.number().int().min(1).max(50).optional(),
      offset: z.number().int().min(0).optional()
    }
  },
  async ({ q, community, limit, offset }) =>
    toolResult(await httpGet('/api/public/prompts/search', { q, community, limit, offset }))
);

mcp.registerTool(
  'get_prompt',
  {
    description: 'Get a specific prompt by ID via /api/public/prompts/:id.',
    inputSchema: { id: z.number().int() }
  },
  async ({ id }) => toolResult(await httpGet(`/api/public/prompts/${id}`))
);

mcp.registerTool(
  'trending_prompts',
  {
    description: 'Get trending prompts via /api/public/prompts/trending.',
    inputSchema: {
      community: z.number().int().optional(),
      limit: z.number().int().min(1).max(50).optional()
    }
  },
  async ({ community, limit }) =>
    toolResult(await httpGet('/api/public/prompts/trending', { community, limit }))
);

mcp.registerTool(
  'featured_prompts',
  {
    description: 'Get featured prompts via /api/public/prompts/featured.',
    inputSchema: {
      limit: z.number().int().min(1).max(50).optional()
    }
  },
  async ({ limit }) => toolResult(await httpGet('/api/public/prompts/featured', { limit }))
);

mcp.registerTool(
  'render_prompt',
  {
    description: 'Fetch a prompt by id and substitute {{variables}} into its body.',
    inputSchema: {
      id: z.number().int(),
      variables: z.record(z.any()).default({})
    }
  },
  async ({ id, variables }) => {
    const data = await httpGet(`/api/public/prompts/${id}`);
    const body = data?.data?.body ?? data?.body ?? '';
    const rendered = renderTemplate(String(body), variables);
    const unresolved = Array.from(
      new Set(
        (rendered.match(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g) || [])
          .map(m => m.replace(/[{}]/g, '').trim())
          .map(s => s.replace(/\s/g, ''))
      )
    );
    return toolResult({
      id,
      title: data?.data?.title ?? data?.title ?? null,
      rendered,
      unresolved_variables: unresolved,
      raw: data
    });
  }
);

// ---------- HTTP routing ----------
const server = http.createServer(async (req: http.IncomingMessage, res: http.ServerResponse) => {
  try {
    // Basic CORS for curl convenience (MCP clients don't require it)
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, accept, mcp-session-id, mcp-protocol-version');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    const url = new URL(req.url || '/', `http://${req.headers.host}`);

    // Lightweight auth (shared secret)
    if (MCP_TOKEN) {
      const auth = req.headers['authorization'];
      if (auth !== `Bearer ${MCP_TOKEN}`) {
        res.writeHead(401).end('Unauthorized');
        return;
      }
    }

    if (url.pathname === '/') {
      res.setHeader('Content-Type', 'application/json');
      res.writeHead(200).end(JSON.stringify({ ok: true, mcp: '/mcp' }));
      return;
    }

    if (url.pathname === '/mcp') {
      // For each request, create a transport and connect
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
      return;
    }

    res.writeHead(404).end('Not Found');
  } catch (err) {
    res.writeHead(500).end('Internal Server Error');
  }
});

server.listen(PORT, BIND, () => {
  console.log(`MCP (Streamable HTTP) listening at http://${BIND}:${PORT}/mcp`);
});
