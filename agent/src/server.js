import http from 'node:http';
import { applyFork, cleanTodos, compactSession, runTurn } from './agent.js';
import { config, REPO_DIR } from './config.js';
import { loadMcpServers, McpClient } from './mcp.js';
import { cursorCatalog, cursorProblem, dropAgent } from './cursor.js';
import { catalogProblem } from './catalog.js';
import { defaultModel, listModels } from './models.js';
import { PROVIDERS, providerProblems } from './openai.js';
import { deleteSession, listSessions, loadSession, newSession, openSessions, saveSession } from './sessions.js';
import { loadSettings, saveSettings } from './settings.js';
import { Toolbox } from './toolbox.js';
import { shell } from './shell.js';
import { createSkillTools } from './skill_bench.js';
import { fileForViewer, searchFiles, workspace } from './workspace.js';
import { pullRequests } from './pull_request.js';
import { authRequired, labTokenFromRequest, roleFromRequest } from './role.js';
import { modelFailure } from './model_error.js';
import { decideReview, reviewView, settleReview } from './review.js';

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_IMAGES = 8;
const MAX_IMAGE_B64 = 7_000_000;

const mcp = new McpClient({
  name: 'roboracer-console',
  command: process.execPath,
  args: [config.consoleEntry],
  env: { ROBORACER_DASHBOARD_URL: config.dashboardUrl },
  cwd: REPO_DIR,
});
const extraServers = loadMcpServers(config.mcpFile).map((s) => new McpClient(s));
const skillTools = createSkillTools({ getToolbox: () => tools, runTurnFn: runTurn });
const tools = new Toolbox([workspace, shell, pullRequests, skillTools, mcp, ...extraServers]);

/** sessionId -> { controller, approvals: Map<toolUseId, resolve> } while a turn runs. */
const running = new Map();

const allowedHosts = new Set([`127.0.0.1:${config.port}`, `localhost:${config.port}`]);

function cors(req) {
  const origin = req.headers.origin;
  const h = { vary: 'Origin' };
  if (origin && config.origins.includes(origin)) {
    Object.assign(h, {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
      'access-control-allow-headers': 'content-type, x-lab-token',
      'access-control-allow-private-network': 'true',
    });
  }
  return h;
}

function send(req, res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', ...cors(req) });
  res.end(JSON.stringify(body));
}

async function readJson(req, limit = 1_000_000) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('request too large'), { status: 413 });
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('invalid JSON'), { status: 400 });
  }
}

const INTERRUPTED = 'interrupted to send a message';
const STALE_TURN_WAIT_MS = 10_000;
// docker/agent/entrypoint.sh sets the compose project; -p makes the command work from any folder.
const RESTART = `docker compose -p ${process.env.LAB_COMPOSE_PROJECT || 'rl-robotlab'} restart agent`;
const NO_KEY = `Set a model key in .env (ANTHROPIC_API_KEY, OPENAI_API_KEY, GOOGLE_GEMINI_API_KEY, XAI_API_KEY or CURSOR_API_KEY), then restart SMART-E: ${RESTART}`;
const hasKey = () => Boolean(config.anthropicKey || config.cursorKey || config.openaiKey || config.googleKey || config.xaiKey);

async function status() {
  const cursor = config.cursorKey ? ((await cursorCatalog()).length ? 'ok' : cursorProblem() || 'unavailable') : 'off';
  await listModels();
  const providers = Object.fromEntries(Object.entries(PROVIDERS).map(([api, p]) => [api, p.key() ? providerProblems[api] || 'ok' : 'off']));
  const base = { model: config.model, key: hasKey(), anthropic: Boolean(config.anthropicKey), cursor, providers, auth: authRequired(), restart: RESTART };
  const listed = await tools.listTools();
  const servers = Object.fromEntries([mcp, ...extraServers].map((s) => [s.name, tools.problems[s.name] || `${s.tools.length} tools`]));
  const consoleError = tools.problems[mcp.name];
  if (consoleError) return { ...base, ok: false, tools: 0, mcp: 'error', error: consoleError, servers };
  return { ...base, ok: hasKey(), tools: listed.length, mcp: 'ok', servers };
}

/** A chat as the page gets it: the review card in place of the kept originals it's built from. */
function forPage(session) {
  const { review, reviewNote, labToken, ...rest } = session;
  const card = reviewView(session);
  return card ? { ...rest, review: card } : rest;
}

/** A message body (text, @-attached file paths, images) checked; throws a 400. */
async function readMessage(req) {
  const body = await readJson(req, 60_000_000);
  const { text, attachments = [], images = [] } = body;
  const bad = (error) => Object.assign(new Error(error), { status: 400 });
  if (typeof text !== 'string' || !text.trim()) throw bad('text is required');
  if (!Array.isArray(attachments) || attachments.some((p) => typeof p !== 'string')) throw bad('attachments must be file paths');
  if (!Array.isArray(images) || images.length > MAX_IMAGES) throw bad(`up to ${MAX_IMAGES} images`);
  if (images.some((i) => !IMAGE_TYPES.has(i?.media_type) || typeof i.data !== 'string' || i.data.length > MAX_IMAGE_B64)) {
    throw bad('images must be PNG, JPEG, GIF or WebP, up to 5 MB each');
  }
  return { ...body, text: text.trim(), attachments, images };
}

/**
 * A turn no page is streaming any more (its page closed, or it was stopped) gives way to a new message:
 * it's stopped and given a few seconds to finish; one that won't is cut loose and doesn't save over the chat.
 */
async function clearStaleTurn(id) {
  const prev = running.get(id);
  if (!prev) return true;
  if (!prev.orphaned && !prev.controller.signal.aborted) return false;
  prev.controller.abort(new Error('replaced by a new message'));
  await Promise.race([prev.done, new Promise((r) => setTimeout(r, STALE_TURN_WAIT_MS))]);
  if (running.get(id) === prev) {
    console.warn(`${new Date().toISOString()} chat ${id}: a stopped turn didn't finish in ${STALE_TURN_WAIT_MS / 1000}s; starting the new one without it`);
    prev.superseded = true;
    running.delete(id);
  }
  return true;
}

async function streamTurn(req, res, id) {
  if (!(await clearStaleTurn(id))) return send(req, res, 409, { error: 'this chat is already answering' });
  if (!hasKey()) return send(req, res, 503, { error: NO_KEY });
  const { text, context, options, attachments, images } = await readMessage(req);
  const session = await loadSession(id);
  session.role = roleFromRequest(req);
  session.godMode = session.role === 'god';
  session.labToken = labTokenFromRequest(req);
  // A new message is the retry: the last failure (out of credits, a bad key) stops showing until this one fails too.
  delete session.lastError;
  delete session.lastErrorModel;

  let markDone;
  const run = { controller: new AbortController(), approvals: new Map(), inbox: [], engine: null, session, done: new Promise((r) => { markDone = r; }) };
  const { signal } = run.controller;
  running.set(id, run);
  let finished = false;

  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache', ...cors(req) });
  let stopReason = null;
  const emit = (e) => {
    if (e.type === 'settings') run.engine = e.engine;
    if (e.type === 'done') stopReason = e.stop_reason;
    if (!res.writableEnded) res.write(`${JSON.stringify(e)}\n`);
  };
  res.on('close', () => {
    if (finished) return;
    // Keep the turn going so a refresh can pick the answer back up. A later message replaces it.
    run.orphaned = true;
  });
  const approve = (call) => new Promise((resolve) => {
    run.approvals.set(call.id, resolve);
    signal.addEventListener('abort', () => resolve(false), { once: true });
  });

  try {
    await runTurn({ session, text, context, options, attachments, images, tools, emit, approve, signal, inbox: run.inbox });
  } catch (e) {
    const interrupted = signal.aborted && signal.reason?.message === INTERRUPTED;
    if (!interrupted) console.warn(`${new Date().toISOString()} turn failed in chat ${id} (${session.model}): ${signal.aborted ? `stopped: ${signal.reason?.message}` : e.stack || e.message}`);
    const message = interrupted ? null : signal.aborted ? 'Stopped.' : modelFailure(e.message, session.model);
    if (message) {
      session.lastError = message;
      session.lastErrorModel = session.model || null;
    }
    emit(interrupted ? { type: 'status', text: 'Interrupted to send your message.' } : { type: 'error', message });
  } finally {
    finished = true;
    if (running.get(id) === run) running.delete(id);
    // Sent now but not delivered (the turn ended first, or a Cursor model was interrupted): the page sends them next.
    if (run.inbox.length) emit({ type: 'unsent', messages: run.inbox.splice(0) });
    if (session.todos?.length && session.todos.every((t) => t.status === 'completed')) {
      session.todos = [];
      emit({ type: 'todos', todos: [] });
    }
    // A stopped or failed turn shows its card too, so half-done work can be rejected.
    settleReview(session, stopReason);
    try {
      if (!run.superseded) await saveSession(session);
    } catch (e) {
      emit({ type: 'error', message: `Could not save the chat: ${e.message}` });
    }
    markDone();
    res.end();
  }
}

async function route(req, res) {
  if (!allowedHosts.has(req.headers.host || '')) return send(req, res, 403, { error: 'bad host' });
  const origin = req.headers.origin;
  if (origin && !config.origins.includes(origin)) return send(req, res, 403, { error: `origin ${origin} not allowed` });
  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors(req));
    return res.end();
  }

  const url = new URL(req.url, `http://${req.headers.host}`);
  const parts = url.pathname.split('/').filter(Boolean);
  const [a, id, action] = parts;

  if (req.method === 'GET' && url.pathname === '/status') return send(req, res, 200, await status());
  if (req.method === 'GET' && url.pathname === '/models') {
    const models = await listModels();
    return send(req, res, 200, { default: await defaultModel(), source: models.some((m) => m.engine === 'cursor') ? 'cursor' : 'direct', models });
  }
  if (url.pathname === '/settings') {
    if (req.method === 'GET') return send(req, res, 200, loadSettings());
    if (req.method === 'PUT') return send(req, res, 200, saveSettings(await readJson(req)));
  }
  if (req.method === 'GET' && url.pathname === '/files/search') {
    return send(req, res, 200, await searchFiles(url.searchParams.get('q') || ''));
  }
  if (req.method === 'GET' && url.pathname === '/files') {
    try {
      return send(req, res, 200, fileForViewer(url.searchParams.get('path') || ''));
    } catch (e) {
      return send(req, res, e.status || (e.code === 'ENOENT' ? 404 : 400), { error: e.code === 'ENOENT' ? 'no such file' : e.message });
    }
  }
  if (a !== 'sessions') return send(req, res, 404, { error: 'not found' });

  if (!id) {
    if (req.method === 'GET') return send(req, res, 200, await listSessions());
    if (req.method === 'POST') {
      const s = newSession();
      await saveSession(s);
      return send(req, res, 200, s);
    }
  } else if (!action) {
    // A running answer is saved only when it ends, so a page that rejoins it reads the live copy.
    if (req.method === 'GET') {
      const run = running.get(id);
      return send(req, res, 200, { ...forPage(run?.session ?? await loadSession(id)), running: Boolean(run) });
    }
    if (req.method === 'DELETE') {
      running.get(id)?.controller.abort(new Error('deleted'));
      dropAgent(id);
      await deleteSession(id);
      return send(req, res, 200, { ok: true });
    }
    if (req.method === 'PATCH') {
      const { title } = await readJson(req);
      if (typeof title !== 'string' || !title.trim()) return send(req, res, 400, { error: 'title is required' });
      const session = await loadSession(id);
      session.title = title.trim().slice(0, 120);
      await saveSession(session);
      return send(req, res, 200, { ok: true });
    }
  } else if (req.method === 'POST' && action === 'messages') {
    return streamTurn(req, res, id);
  } else if (req.method === 'POST' && action === 'approve') {
    const { id: callId, allow } = await readJson(req);
    const resolve = running.get(id)?.approvals.get(callId);
    if (!resolve) return send(req, res, 404, { error: 'nothing is waiting for that approval' });
    running.get(id).approvals.delete(callId);
    resolve(Boolean(allow));
    return send(req, res, 200, { ok: true });
  } else if (req.method === 'POST' && action === 'compact') {
    if (running.has(id)) return send(req, res, 409, { error: 'wait for the current answer to finish' });
    if (!hasKey()) return send(req, res, 503, { error: NO_KEY });
    const session = await loadSession(id);
    const compacted = await compactSession({ session, tools });
    if (compacted) await saveSession(session);
    return send(req, res, 200, { ...forPage(session), compacted });
  } else if (req.method === 'POST' && action === 'fork') {
    // Split the chat at a stored message. That message stays; the other side is a new archived chat.
    if (running.has(id)) return send(req, res, 409, { error: 'wait for the current answer to finish' });
    const body = await readJson(req);
    const session = await loadSession(id);
    const archive = newSession();
    const at = body.at == null ? undefined : Number(body.at);
    applyFork(session, archive, { turn: body.turn, at: Number.isInteger(at) ? at : undefined, keep: body.keep });
    await saveSession(archive);
    try {
      await saveSession(session);
    } catch (e) {
      await deleteSession(archive.id);
      throw e;
    }
    return send(req, res, 200, {
      session: forPage(session),
      archive: { id: archive.id, title: archive.title, archived: true, holds: archive.holds },
    });
  } else if (req.method === 'POST' && action === 'review') {
    // Accept or reject everything on the review card; rejecting puts the files back.
    if (running.has(id)) return send(req, res, 409, { error: 'wait for the current answer to finish' });
    const { accept } = await readJson(req);
    if (typeof accept !== 'boolean') return send(req, res, 400, { error: 'accept must be true or false' });
    const session = await loadSession(id);
    const outcome = decideReview(session, accept);
    await saveSession(session);
    return send(req, res, 200, { ...outcome, session: forPage(session) });
  } else if (req.method === 'PUT' && action === 'todos') {
    // The page ticks items off or dismisses the list; a running answer saves its own copy, so edit that one.
    const todos = cleanTodos((await readJson(req)).todos);
    const run = running.get(id);
    if (run) {
      run.session.todos = todos;
    } else {
      const session = await loadSession(id);
      session.todos = todos;
      await saveSession(session);
    }
    return send(req, res, 200, { todos });
  } else if (req.method === 'POST' && action === 'steer') {
    const run = running.get(id);
    if (!run) return send(req, res, 409, { error: 'nothing is running; send it as a message' });
    const { text, attachments, images } = await readMessage(req);
    run.inbox.push({ text, attachments, images });
    // Cursor's SDK runs the whole turn itself, so its turn is interrupted and the message sent after.
    if (run.engine === 'cursor') {
      run.controller.abort(new Error(INTERRUPTED));
      return send(req, res, 200, { mode: 'interrupt' });
    }
    return send(req, res, 200, { mode: 'inject' });
  } else if (req.method === 'POST' && action === 'stop') {
    running.get(id)?.controller.abort(new Error('stopped'));
    return send(req, res, 200, { ok: true });
  }
  return send(req, res, 405, { error: 'method not allowed' });
}

const server = http.createServer((req, res) => {
  route(req, res).catch((e) => {
    if (res.headersSent) return res.end();
    send(req, res, e.status || 500, { error: e.message });
  });
});

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE'
    ? `Port ${config.port} is taken: the bridge is probably already running. Set AGENT_PORT to use another port.`
    : e.message);
  process.exit(1);
});

server.listen(config.port, config.host, async () => {
  console.log(`robot-lab agent bridge on http://${config.host}:${config.port} (model ${config.model})`);
  openSessions().then(
    () => console.log(`Chats: ${config.sessionStore === 'files' ? config.sessionsDir : `Mongo ${config.databaseName}.agent_sessions`}`),
    (e) => console.warn(`Chats: ${e.message}; retried on the next request`),
  );
  if (!hasKey()) console.warn(`No model key: ${NO_KEY}. Chats will be refused.`);
  const s = await status();
  console.log(s.mcp === 'ok' ? `roboracer-console: ${s.servers[mcp.name]}` : `roboracer-console failed to start: ${s.error}`);
  for (const c of extraServers) console.log(`${c.name} (from agent/mcp.json): ${tools.problems[c.name] ? `failed to start: ${tools.problems[c.name]}` : s.servers[c.name]}`);
  for (const [api, state] of Object.entries(s.providers)) if (state !== 'off') console.log(`${PROVIDERS[api].label} models: ${state === 'ok' ? `${(await listModels()).filter((m) => m.api === api).length} direct` : `unavailable (${state})`}`);
  const models = await listModels();
  console.log(`Models: ${models.filter((m) => m.engine === 'anthropic').length} Anthropic direct; model details from ${catalogProblem ? `the last saved catalog (refresh failed: ${catalogProblem})` : 'models.dev and OpenRouter'}`);
  if (config.cursorKey) console.log(s.cursor === 'ok' ? `Cursor fallback: ${models.filter((m) => m.engine === 'cursor').length} models no direct key offers, run via @cursor/sdk` : `Cursor fallback unavailable: ${s.cursor}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    mcp.close();
    for (const c of extraServers) c.close();
    server.close();
    process.exit(0);
  });
}
