// Desktop MCP servers for the bridge in the container: agent/mcp.json entries marked
// "viaRunner" (e.g. blender, whose addon listens on this machine). The bridge talks to
// scripts/runner/relay-stdio.mjs, the dashboard (dashboard/src/api/relay.ts) queues an
// mcp.relay task, and this starts the real server and joins its stdio to the session's
// socket, one JSON-RPC message per line, until either side closes.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { REPO } from '../lib.mjs';

const expand = (s) => String(s)
  .replaceAll('${workspaceFolder}', REPO)
  .replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, k) => process.env[k] ?? '');

/** name -> { command, args, env } for the agent/mcp.json servers this machine runs for the bridge. */
export function relayedServers() {
  const file = path.join(REPO, 'agent', 'mcp.json');
  if (!fs.existsSync(file)) return {};
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
  const out = {};
  for (const [name, s] of Object.entries(parsed.mcpServers || {})) {
    if (!s?.viaRunner || s.disabled || !s.command) continue;
    const command = expand(s.command);
    if (/[\\/]/.test(command) && !fs.existsSync(command)) continue;
    out[name] = {
      command,
      args: (s.args || []).map(expand),
      env: Object.fromEntries(Object.entries(s.env || {}).map(([k, v]) => [k, expand(v)])),
      cwd: s.cwd ? expand(s.cwd) : REPO,
    };
  }
  return out;
}

export const TASKS = {
  'mcp.relay': ({ server, session } = {}, { signal, runner } = {}) => new Promise((resolve, reject) => {
    const spec = relayedServers()[server];
    if (!spec) throw new Error(`agent/mcp.json on this machine has no viaRunner server "${server}"`);
    if (!runner) throw new Error('mcp.relay only runs inside the lab runner');
    if (!/^[a-f0-9]{16,64}$/.test(String(session))) throw new Error('bad session id');

    const url = `${runner.base.replace(/^http/, 'ws')}/api/v1/runners/relay/${session}`;
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${runner.token}` } });
    let child = null;
    let messages = 0;
    const stderr = [];
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      try { child?.kill(); } catch { /* already gone */ }
      try { ws.close(); } catch { /* already closed */ }
      if (err) reject(err);
      else resolve({ server, messages, stderr: stderr.slice(-10) });
    };

    ws.addEventListener('open', () => {
      child = spawn(spec.command, spec.args, {
        cwd: spec.cwd, env: { ...process.env, ...spec.env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      });
      readline.createInterface({ input: child.stdout }).on('line', (line) => {
        messages++;
        if (ws.readyState === WebSocket.OPEN) ws.send(line);
      });
      readline.createInterface({ input: child.stderr }).on('line', (line) => {
        stderr.push(line);
        if (stderr.length > 50) stderr.shift();
      });
      child.on('exit', (code) => finish(code ? new Error(`${server} exited (${code}): ${stderr.slice(-3).join(' | ')}`) : null));
      child.on('error', (e) => finish(e));
    });
    ws.addEventListener('message', (e) => {
      if (child?.stdin.writable) child.stdin.write(`${e.data}\n`);
    });
    ws.addEventListener('close', () => finish(null));
    ws.addEventListener('error', () => {
      if (!child) finish(new Error(`could not open the relay socket ${url}`));
    });
    signal?.addEventListener('abort', () => finish(null));
  }),
};
