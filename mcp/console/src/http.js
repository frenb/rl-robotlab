// Streamable HTTP transport for the console MCP server.
// Same tools as stdio; bind locally now, put behind Ingress on GKE later.
// Stateless (one transport per request) so replicas don't share session state.

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';

function unauthorized(res) {
  res.status(401).json({
    jsonrpc: '2.0',
    error: { code: -32001, message: 'unauthorized: set Authorization: Bearer <MCP_AUTH_TOKEN>' },
    id: null,
  });
}

function methodNotAllowed(res) {
  res.writeHead(405).end(JSON.stringify({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method not allowed.' },
    id: null,
  }));
}

/**
 * Serve the MCP tools over Streamable HTTP at /mcp.
 * @param {() => import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} createServer
 * @param {{ host?: string, port?: number, authToken?: string | null }} [opts]
 */
export async function listenHttp(createServer, opts = {}) {
  const host = opts.host || process.env.MCP_HOST || '127.0.0.1';
  const port = Number(opts.port || process.env.MCP_PORT || 3100);
  const authToken = opts.authToken !== undefined
    ? opts.authToken
    : (process.env.MCP_AUTH_TOKEN || null);

  const app = createMcpExpressApp({
    host,
    ...(host === '0.0.0.0' || host === '::'
      ? { allowedHosts: (process.env.MCP_ALLOWED_HOSTS || 'localhost,127.0.0.1').split(',').map((s) => s.trim()).filter(Boolean) }
      : {}),
  });

  app.get('/health', (_req, res) => {
    res.json({ ok: true, transport: 'streamable-http', path: '/mcp' });
  });

  const checkAuth = (req, res) => {
    if (!authToken) return true;
    const hdr = String(req.headers.authorization || '');
    const ok = hdr === `Bearer ${authToken}`;
    if (!ok) unauthorized(res);
    return ok;
  };

  app.post('/mcp', async (req, res) => {
    if (!checkAuth(req, res)) return;
    const server = createServer();
    try {
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      res.on('close', () => {
        transport.close();
        server.close();
      });
    } catch (error) {
      console.error('MCP request failed:', error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    }
  });

  app.get('/mcp', (req, res) => { if (checkAuth(req, res)) methodNotAllowed(res); });
  app.delete('/mcp', (req, res) => { if (checkAuth(req, res)) methodNotAllowed(res); });

  await new Promise((resolve, reject) => {
    const httpServer = app.listen(port, host, (err) => (err ? reject(err) : resolve()));
    httpServer.on('error', reject);
  });

  const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}/mcp`;
  console.error(`roboracer-console MCP (streamable-http) at ${url}`
    + (authToken ? ' (auth required)' : ' (no auth; set MCP_AUTH_TOKEN before exposing beyond localhost)'));
  return { host, port, url };
}
