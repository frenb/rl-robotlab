// MCP servers that run on the Windows desktop (agent/mcp.json entries with "viaRunner",
// e.g. blender), reached by the bridge in its container through a lab runner.
//
//   bridge  --stdio-->  scripts/runner/relay-stdio.mjs  --ws-->  /api/v1/relay/<server>
//   runner  --ws-->  /api/v1/runners/relay/<session>  <--stdio-->  the real server
//
// A client socket queues an mcp.relay task for a runner with the mcp:<server>
// capability; the runner that claims it starts the server and dials back in for the
// session, and the two sockets are joined, one JSON-RPC message per text frame.
// Either side closing ends the session (and the runner's task).
import * as crypto from 'crypto';
import { Server } from 'http';
import { authorize, loadAuthConfig } from '../auth';
import { Context } from './runs';
import { RUNNERS, TASKS, hashToken, isOnline } from './runners';

const WebSocket = require('ws');

const CLIENT_PATH = /^\/api\/v1\/relay\/([A-Za-z0-9._-]{1,64})$/;
const RUNNER_PATH = /^\/api\/v1\/runners\/relay\/([a-f0-9]{24})$/;
/** How long a client waits for a runner to pick its session up. */
const PAIR_TIMEOUT_MS = 60 * 1000;
const PING_MS = 30 * 1000;
const MAX_PENDING = 1000;
const SESSION_TIMEOUT_S = 24 * 3600;

interface Session { server: string; client: any; runner: any; pending: string[]; taskId: any; timer: any }

/** ws close reasons are capped at 123 bytes. */
const reason = (s: string) => Buffer.from(s).slice(0, 123).toString().replace(/\uFFFD$/, '');

function refuse(socket: any, status: number, message: string) {
  socket.write(`HTTP/1.1 ${status} ${message.replace(/[\r\n]/g, ' ')}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${message}`);
  socket.destroy();
}

export function attachRelay(server: Server, ctx: Context): void {
  const wss = new WebSocket.Server({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  const sessions = new Map<string, Session>();

  const end = (id: string, code = 1000, why = '') => {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    clearTimeout(s.timer);
    for (const ws of [s.client, s.runner]) {
      if (ws && ws.readyState === WebSocket.OPEN) ws.close(code, reason(why));
    }
    const db = ctx.db();
    if (db && s.taskId) {
      const at = new Date();
      db.collection(TASKS).updateOne({ _id: s.taskId, status: 'queued' }, { $set: { status: 'cancelled', ok: false, error: 'relay client left before a runner picked it up', finished_at: at } })
        .then(() => db.collection(TASKS).updateOne({ _id: s.taskId, status: 'running' }, { $set: { cancel_requested: true } }))
        .catch(() => { /* the sweep catches it */ });
    }
  };

  const openClient = (ws: any, name: string) => {
    const id = crypto.randomBytes(12).toString('hex');
    const s: Session = { server: name, client: ws, runner: null, pending: [], taskId: null, timer: null };
    sessions.set(id, s);
    // Before the runner is in, the bridge's first messages (initialize) wait here.
    ws.on('message', (data: any) => {
      const text = String(data);
      if (s.runner) s.runner.send(text);
      else if (s.pending.length < MAX_PENDING) s.pending.push(text);
    });
    ws.on('close', () => end(id));
    ws.on('error', () => end(id));

    (async () => {
      const db = ctx.db();
      if (!db) return end(id, 1013, 'database not ready');
      const capability = `mcp:${name}`;
      const now = Date.now();
      const online = (await db.collection(RUNNERS).find({ capabilities: capability }).toArray()).filter((r: any) => isOnline(r, now));
      if (!online.length) {
        return end(id, 4004, `no runner offers ${name}: start the lab runner on the Windows machine, with "viaRunner": true on ${name} in agent/mcp.json`);
      }
      const ins = await db.collection(TASKS).insertOne({
        kind: 'mcp.relay',
        capability,
        retry: false,
        input: { server: name, session: id },
        timeout_s: SESSION_TIMEOUT_S,
        status: 'queued',
        attempts: 0,
        created_at: new Date(now),
      });
      if (!sessions.has(id)) return;
      s.taskId = ins.insertedId;
      s.timer = setTimeout(() => {
        if (!s.runner) end(id, 4008, `no runner picked up the ${name} relay within ${PAIR_TIMEOUT_MS / 1000} s`);
      }, PAIR_TIMEOUT_MS);
    })().catch((e) => end(id, 1011, `relay failed: ${e.message}`));
  };

  const joinRunner = (ws: any, id: string) => {
    const s = sessions.get(id);
    if (!s || s.runner) return ws.close(4004, 'no such relay session');
    s.runner = ws;
    clearTimeout(s.timer);
    for (const text of s.pending.splice(0)) ws.send(text);
    ws.on('message', (data: any) => {
      if (s.client.readyState === WebSocket.OPEN) s.client.send(String(data));
    });
    ws.on('close', (code: number, why: string) => end(id, 1000, why || `${s.server} on the runner stopped`));
    ws.on('error', () => end(id));
  };

  server.on('upgrade', (req: any, socket: any, head: any) => {
    const p = String(req.url || '').split('?')[0];
    const client = CLIENT_PATH.exec(p);
    const runner = client ? null : RUNNER_PATH.exec(p);
    if (!client && !runner) return;
    (async () => {
      const db = ctx.db();
      if (!db) return refuse(socket, 503, 'database not ready');
      if (client) {
        const cfg = loadAuthConfig();
        const decision = authorize('GET', p, req.headers, cfg);
        if (decision.status !== 200) return refuse(socket, decision.status, decision.error || 'refused');
        // Relayed servers act on the desktop, like runner tasks: god only.
        if (cfg.enabled && (!decision.lab || decision.lab.role !== 'god')) return refuse(socket, 403, 'god role required');
        wss.handleUpgrade(req, socket, head, (ws: any) => openClient(ws, client[1]));
        return;
      }
      const m = /^Bearer\s+(\S+)$/.exec(String(req.headers.authorization || ''));
      const r = m && await db.collection(RUNNERS).findOne({ token_hash: hashToken(m[1]) });
      if (!r) return refuse(socket, 401, 'runner token required');
      wss.handleUpgrade(req, socket, head, (ws: any) => joinRunner(ws, runner[1]));
    })().catch((e) => refuse(socket, 500, String(e && e.message || e)));
  });

  // Keeps idle sessions open through proxies and finds dead peers.
  setInterval(() => {
    sessions.forEach((s) => {
      for (const ws of [s.client, s.runner]) {
        if (ws && ws.readyState === WebSocket.OPEN) ws.ping();
      }
    });
  }, PING_MS).unref();
}

export const __test = { CLIENT_PATH, RUNNER_PATH, reason };
