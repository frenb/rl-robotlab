// The lab runner: does the Windows-only tasks (tasks.mjs) for the lab's containers, see
// docs/lab-runner-plan.md. It dials out to the dashboard and never listens: heartbeats,
// long-polls for tasks it has the capability for and posts each result.
// Install-Runner.ps1 writes its config (.runner.json) and starts it at sign-in.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO, TASKS, capabilities } from './tasks.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VERSION = '2';
const HEARTBEAT_MS = 15000;
// mcp.relay tasks hold a slot for as long as the bridge keeps that server open.
const MAX_RUNNING = 8;
const LOG = path.join(REPO, 'tmpdata', 'runner.log');
const MAX_LOG_BYTES = 5 * 1024 * 1024;

const config = JSON.parse(fs.readFileSync(process.env.LAB_RUNNER_CONFIG || path.join(HERE, '.runner.json'), 'utf8'));
const base = String(config.url).replace(/\/+$/, '');
const caps = capabilities();
/** task id -> AbortController, while it runs. */
const running = new Map();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(...parts) {
  const line = `${new Date().toISOString()} ${parts.join(' ')}`;
  console.log(line);
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > MAX_LOG_BYTES) fs.renameSync(LOG, `${LOG}.1`);
    fs.appendFileSync(LOG, `${line}\n`);
  } catch { /* logging must not stop the runner */ }
}

async function call(method, p, body, timeoutMs = 40000) {
  const res = await fetch(base + p, {
    method,
    headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 204) return null;
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${p}: HTTP ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function heartbeat() {
  const r = await call('POST', '/api/v1/runners/heartbeat', {
    capabilities: caps,
    os: `${os.platform()} ${os.release()}`,
    version: VERSION,
    busy: [...running.keys()],
    info: { host: os.hostname(), node: process.version, pid: process.pid },
  });
  for (const id of (r && r.cancel) || []) {
    if (running.has(id)) {
      log(`cancel ${id}`);
      running.get(id).abort();
    }
  }
}

async function postResult(id, result) {
  for (let i = 0; i < 5; i++) {
    try {
      await call('POST', `/api/v1/runners/tasks/${id}/result`, result);
      return;
    } catch (e) {
      // A 409 means the lab already gave up on it (lost lease or revoked); retrying won't help.
      if (/HTTP 409/.test(e.message)) { log(`result for ${id} refused: ${e.message}`); return; }
      log(`result for ${id} failed (${e.message}); retrying`);
      await sleep(3000 * (i + 1));
    }
  }
}

async function run(task) {
  const controller = new AbortController();
  running.set(task.id, controller);
  const started = Date.now();
  log(`start ${task.id} ${task.kind} ${JSON.stringify(task.input)}`);
  let result;
  try {
    const fn = TASKS[task.kind];
    if (!fn) throw new Error(`this runner (version ${VERSION}) has no task "${task.kind}"; update the repo on this machine`);
    const output = await fn(task.input || {}, {
      timeoutMs: (task.timeout_s || 600) * 1000,
      signal: controller.signal,
      runner: { base, token: config.token },
    });
    result = { ok: true, output };
  } catch (e) {
    result = { ok: false, error: controller.signal.aborted ? 'cancelled' : String(e.message || e) };
  } finally {
    running.delete(task.id);
  }
  log(`${result.ok ? 'done' : 'failed'} ${task.id} ${task.kind} in ${Math.round((Date.now() - started) / 1000)} s${result.ok ? '' : `: ${result.error}`}`);
  await postResult(task.id, result);
}

async function claimLoop() {
  for (;;) {
    if (running.size >= MAX_RUNNING) { await sleep(1000); continue; }
    try {
      const r = await call('POST', '/api/v1/runners/claim', { capabilities: caps });
      if (r && r.task) run(r.task);
    } catch (e) {
      log(`claim failed: ${e.message}`);
      await sleep(5000);
    }
  }
}

log(`runner ${config.runner_id} v${VERSION} -> ${base}, capabilities: ${caps.join(', ') || 'none'}`);
const beat = () => heartbeat().catch((e) => log(`heartbeat failed: ${e.message}`));
await beat();
setInterval(beat, HEARTBEAT_MS);
await claimLoop();
