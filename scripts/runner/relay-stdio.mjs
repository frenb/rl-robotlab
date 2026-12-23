// Stand-in for an MCP server that runs on the Windows desktop: the bridge starts this
// over stdio in place of an agent/mcp.json entry marked "viaRunner" when it is not on
// Windows itself, and this passes each JSON-RPC line through the dashboard to the lab
// runner that runs the real server (dashboard/src/api/relay.ts).
//   node relay-stdio.mjs <server>
// Env: ROBORACER_DASHBOARD_URL (default http://localhost), AUTH_SERVICE_TOKEN when lab auth is on.

import readline from 'node:readline';

const server = process.argv[2];
if (!server) {
  process.stderr.write('usage: node relay-stdio.mjs <server>\n');
  process.exit(2);
}
const base = String(process.env.ROBORACER_DASHBOARD_URL || 'http://localhost').replace(/\/+$/, '').replace(/^http/, 'ws');
const token = process.env.AUTH_SERVICE_TOKEN;
const ws = new WebSocket(`${base}/api/v1/relay/${encodeURIComponent(server)}`,
  token ? { headers: { authorization: `Bearer ${token}` } } : undefined);

const pending = [];
ws.addEventListener('open', () => {
  for (const line of pending.splice(0)) ws.send(line);
});
readline.createInterface({ input: process.stdin })
  .on('line', (line) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(line);
    else pending.push(line);
  })
  .on('close', () => ws.close(1000));
ws.addEventListener('message', (e) => process.stdout.write(`${e.data}\n`));
ws.addEventListener('close', (e) => {
  if (e.code !== 1000) process.stderr.write(`relay to ${server} closed (${e.code}): ${e.reason || 'no reason given'}\n`);
  process.exit(e.code === 1000 ? 0 : 1);
});
ws.addEventListener('error', () => { /* a close event follows with the reason */ });
