// Runners: workers on a Windows desktop that do what the containers can't (Unity
// clients, gym builds), see docs/lab-runner-plan.md. A runner dials out with its own
// token, heartbeats, long-polls /runners/claim for tasks it has the capability for and
// posts each result back. The console submits tasks under the lab's own auth
// (/runner-tasks) and waits on them.
import * as crypto from 'crypto';
import * as express from 'express';
import { HttpError, intParam, iso, route } from './http';

const ObjectID = require('mongodb').ObjectID;

export const RUNNERS = 'runners';
export const TASKS = 'runner_tasks';
/** A runner that hasn't heartbeat for this long is offline (it heartbeats every 15 s). */
export const OFFLINE_AFTER_MS = 45 * 1000;
/** A running task the runner stops renewing (heartbeat busy list) is lost after this. */
const LEASE_MS = 60 * 1000;
/** A queued task no runner claims fails after this, so a submitter never waits on nothing. */
const UNCLAIMED_MS = 60 * 1000;
const MAX_WAIT_S = 25;
const MAX_OUTPUT_CHARS = 256 * 1024;
/** Lost tasks that are safe to repeat go back to the queue this many times in all. */
const MAX_ATTEMPTS = 2;
const FINAL = ['done', 'failed', 'cancelled'];

export interface TaskKind { capability: string; retry: boolean; timeout_s: number }

/**
 * What a runner can be asked to do (scripts/runner/tasks/). The runner maps each kind to
 * fixed code; none runs arbitrary commands. mcp.relay tasks are not listed: relay.ts
 * queues them itself when the bridge opens a relayed MCP server.
 */
export const KINDS: { [kind: string]: TaskKind } = {
  'unity.list': { capability: 'unity', retry: true, timeout_s: 60 },
  'unity.set_clients': { capability: 'unity', retry: false, timeout_s: 900 },
  'gym.list_builds': { capability: 'gym_build', retry: true, timeout_s: 300 },
  'gym.package': { capability: 'gym_build', retry: true, timeout_s: 1800 },
  'gym.rebuild': { capability: 'gym_build', retry: false, timeout_s: 4 * 3600 },
  'release.list': { capability: 'release', retry: true, timeout_s: 300 },
  'release.add_gym': { capability: 'release', retry: false, timeout_s: 2 * 3600 },
  'release.delete_asset': { capability: 'release', retry: false, timeout_s: 120 },
  'sentis.deploy': { capability: 'sentis', retry: false, timeout_s: 45 * 60 },
};
const MAX_TIMEOUT_S = 4 * 3600;

export const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

export function isOnline(runner: any, now: number): boolean {
  const seen = runner && runner.last_seen ? new Date(runner.last_seen).getTime() : NaN;
  return !isNaN(seen) && now - seen < OFFLINE_AFTER_MS;
}

export function runnerView(r: any, now: number) {
  return {
    id: String(r._id),
    online: isOnline(r, now),
    last_seen: iso(r.last_seen),
    capabilities: r.capabilities || [],
    os: r.os || null,
    version: r.version || null,
    busy: r.busy || [],
    info: r.info || {},
    created_at: iso(r.created_at),
  };
}

export function taskView(t: any) {
  return {
    id: String(t._id),
    kind: t.kind,
    status: t.status,
    input: t.input || {},
    runner_id: t.runner_id || null,
    attempts: t.attempts || 0,
    ok: t.ok === undefined ? null : t.ok,
    output: t.output === undefined ? null : t.output,
    error: t.error || null,
    created_at: iso(t.created_at),
    claimed_at: iso(t.claimed_at),
    finished_at: iso(t.finished_at),
  };
}

/** A task's output as stored: anything larger than the cap is replaced by a note. */
export function cappedOutput(output: any): any {
  if (output === undefined) return null;
  const text = JSON.stringify(output);
  return text && text.length > MAX_OUTPUT_CHARS
    ? { truncated: true, note: `output was ${text.length} chars; the cap is ${MAX_OUTPUT_CHARS}. Keep large files on the runner and return their paths.` }
    : output;
}

/** Requeue or fail running tasks whose runner went quiet, and fail queued tasks nobody claimed. */
export async function sweep(db: any, now: number = Date.now()) {
  const tasks = db.collection(TASKS);
  const at = new Date(now);
  const lost = { status: 'running', lease_until: { $lt: at } };
  await tasks.updateMany(
    { ...lost, retry: true, attempts: { $lt: MAX_ATTEMPTS } },
    { $set: { status: 'queued', created_at: at }, $unset: { runner_id: '', lease_until: '', cancel_requested: '' } },
  );
  await tasks.updateMany(lost, { $set: { status: 'failed', ok: false, error: 'runner lost: it stopped heartbeating while running the task', finished_at: at } });
  await tasks.updateMany(
    { status: 'queued', created_at: { $lt: new Date(now - UNCLAIMED_MS) } },
    { $set: { status: 'failed', ok: false, error: `no runner claimed the task within ${UNCLAIMED_MS / 1000} s`, finished_at: at } },
  );
}

function taskFilter(id: string): any {
  try {
    return { _id: new ObjectID(id) };
  } catch (e) {
    throw new HttpError(404, `no runner task ${id}`);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Mounted on /api/v1. The /runners/heartbeat, /claim and /tasks/:id/result calls bypass sign-in (auth.ts isRunnerPath) and take a runner token instead. */
export function mountRunners(api: express.Router, db: () => any) {
  const runners = () => db().collection(RUNNERS);
  const tasks = () => db().collection(TASKS);

  const runnerFor = async (req: express.Request) => {
    const m = /^Bearer\s+(\S+)$/.exec(String(req.headers.authorization || ''));
    if (!m) throw new HttpError(401, 'runner token required (Authorization: Bearer <token>)');
    const r = await runners().findOne({ token_hash: hashToken(m[1]) });
    if (!r) throw new HttpError(401, 'unknown or revoked runner token; reinstall the runner (scripts\\Install-Runner.ps1)');
    return r;
  };

  const getTask = async (id: string) => {
    const t = await tasks().findOne(taskFilter(id));
    if (!t) throw new HttpError(404, `no runner task ${id}`);
    return t;
  };

  /** Mint (or replace) a runner's token. The token comes back once; only its hash is kept. */
  api.post('/runners/tokens', express.json(), route(async (req) => {
    const id = String((req.body && req.body.runner_id) || '').trim();
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) throw new HttpError(400, 'runner_id must be 1-64 letters, digits, dots, dashes or underscores');
    const token = crypto.randomBytes(32).toString('hex');
    await runners().updateOne(
      { _id: id },
      { $set: { token_hash: hashToken(token), token_at: new Date() }, $setOnInsert: { created_at: new Date() } },
      { upsert: true },
    );
    return { runner_id: id, token };
  }));

  api.get('/runners', route(async () => {
    const now = Date.now();
    return { runners: (await runners().find({}).sort({ _id: 1 }).toArray()).map((r: any) => runnerView(r, now)) };
  }));

  /** Revoke a runner: its token stops working and the tasks it was running fail once their lease runs out. */
  api.delete('/runners/:id', route(async (req) => {
    const r = await runners().deleteOne({ _id: String(req.params.id) });
    if (!r.deletedCount) throw new HttpError(404, `no runner ${req.params.id}`);
    return { deleted: String(req.params.id) };
  }));

  api.post('/runners/heartbeat', express.json(), route(async (req) => {
    const r = await runnerFor(req);
    const body = req.body || {};
    const now = new Date();
    const busy = Array.isArray(body.busy) ? body.busy.map(String) : [];
    await runners().updateOne({ _id: r._id }, {
      $set: {
        last_seen: now,
        capabilities: Array.isArray(body.capabilities) ? body.capabilities.map(String) : [],
        os: String(body.os || ''),
        version: String(body.version || ''),
        busy,
        info: body.info && typeof body.info === 'object' ? body.info : {},
      },
    });
    const owned = { runner_id: r._id, status: 'running' };
    const busyIds = busy.map((id: string) => { try { return new ObjectID(id); } catch (e) { return null; } }).filter(Boolean);
    if (busyIds.length) {
      await tasks().updateMany({ ...owned, _id: { $in: busyIds } }, { $set: { lease_until: new Date(now.getTime() + LEASE_MS) } });
    }
    const cancel = await tasks().find({ ...owned, cancel_requested: true }, { projection: { _id: 1 } }).toArray();
    return { ok: true, cancel: cancel.map((t: any) => String(t._id)) };
  }));

  /** Long poll: the oldest queued task this runner can do, or 204 after up to 25 s. */
  api.post('/runners/claim', express.json(), async (req, res) => {
    try {
      const r = await runnerFor(req);
      const caps: string[] = Array.isArray(req.body && req.body.capabilities) ? req.body.capabilities.map(String) : (r.capabilities || []);
      const waitMs = intParam(req.query.wait, MAX_WAIT_S, 0, MAX_WAIT_S) * 1000;
      const started = Date.now();
      for (;;) {
        if (req.socket.destroyed) return;
        const now = Date.now();
        await runners().updateOne({ _id: r._id }, { $set: { last_seen: new Date(now) } });
        await sweep(db(), now);
        const claimed = await tasks().findOneAndUpdate(
          { status: 'queued', capability: { $in: caps } },
          {
            $set: { status: 'running', runner_id: r._id, claimed_at: new Date(now), lease_until: new Date(now + LEASE_MS) },
            $inc: { attempts: 1 },
          },
          { sort: { created_at: 1 }, returnDocument: 'after' },
        );
        const t = claimed && claimed.value;
        if (t) {
          res.json({ task: { id: String(t._id), kind: t.kind, input: t.input || {}, timeout_s: t.timeout_s } });
          return;
        }
        if (Date.now() - started >= waitMs) break;
        await sleep(1000);
      }
      res.status(204).end();
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error('[api/v1] runner claim:', err);
      if (!res.headersSent) res.status(status).json({ error: String((err && (err as any).message) || err) });
    }
  });

  api.post('/runners/tasks/:id/result', express.json({ limit: '2mb' }), route(async (req) => {
    const r = await runnerFor(req);
    const t = await getTask(String(req.params.id));
    if (t.runner_id !== r._id || t.status !== 'running') {
      throw new HttpError(409, `task ${t._id} is ${t.status}${t.runner_id && t.runner_id !== r._id ? ` on runner ${t.runner_id}` : ''}; result ignored`);
    }
    const body = req.body || {};
    const ok = body.ok === true;
    const cancelled = !ok && t.cancel_requested;
    await tasks().updateOne({ _id: t._id, status: 'running' }, {
      $set: {
        status: ok ? 'done' : cancelled ? 'cancelled' : 'failed',
        ok,
        output: cappedOutput(body.output),
        error: ok ? null : String(body.error || 'failed without an error message').slice(0, 4000),
        finished_at: new Date(),
      },
      $unset: { lease_until: '' },
    });
    return { ok: true };
  }));

  /** Queue a task for a runner. Refuses at once when no online runner has the capability, rather than queueing for nobody. */
  api.post('/runner-tasks', express.json({ limit: '1mb' }), route(async (req) => {
    const body = req.body || {};
    const kind = String(body.kind || '');
    const spec = KINDS[kind];
    if (!spec) throw new HttpError(400, `unknown task kind "${kind}"; kinds: ${Object.keys(KINDS).join(', ')}`);
    const now = Date.now();
    await sweep(db(), now);
    const online = (await runners().find({ capabilities: spec.capability }).toArray()).filter((r: any) => isOnline(r, now));
    if (!online.length) {
      throw new HttpError(409, `no runner with the "${spec.capability}" capability is online. On the Windows machine, run `
        + 'scripts\\Install-Runner.ps1 once (it starts the runner at sign-in), or scripts\\Start-Runner.ps1 to start it now.');
    }
    const timeout = intParam(body.timeout_s, spec.timeout_s, 5, MAX_TIMEOUT_S);
    const doc = {
      kind,
      capability: spec.capability,
      retry: spec.retry,
      input: body.input && typeof body.input === 'object' ? body.input : {},
      timeout_s: timeout,
      status: 'queued',
      attempts: 0,
      created_at: new Date(now),
    };
    const ins = await tasks().insertOne(doc);
    return taskView({ ...doc, _id: ins.insertedId });
  }));

  /** A task, waiting up to ?wait= seconds (max 25) for it to finish. */
  api.get('/runner-tasks/:id', route(async (req) => {
    const id = String(req.params.id);
    const waitMs = intParam(req.query.wait, 0, 0, MAX_WAIT_S) * 1000;
    const started = Date.now();
    for (;;) {
      await sweep(db());
      const t = await getTask(id);
      if (FINAL.indexOf(t.status) >= 0 || Date.now() - started >= waitMs || req.socket.destroyed) return taskView(t);
      await sleep(1000);
    }
  }));

  /** Cancel: a queued task ends now; a running one is cancelled by its runner on its next heartbeat. */
  api.post('/runner-tasks/:id/cancel', route(async (req) => {
    const t = await getTask(String(req.params.id));
    if (t.status === 'queued') {
      await tasks().updateOne({ _id: t._id, status: 'queued' }, { $set: { status: 'cancelled', ok: false, error: 'cancelled before a runner claimed it', finished_at: new Date() } });
    } else if (t.status === 'running') {
      await tasks().updateOne({ _id: t._id, status: 'running' }, { $set: { cancel_requested: true } });
    }
    return taskView(await getTask(String(req.params.id)));
  }));
}
