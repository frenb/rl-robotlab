import { config } from './config.js';

/**
 * Each chat's job ledger (`session.jobs`): the queue jobs it has created, looked at or been shown on its page,
 * with the state the model last saw. Before each turn the active ones are read again, and what changed since
 * goes into the user's message as a <job_updates> block, so the model never answers from a stale tool result.
 */

export const UPDATES_TAG = 'job_updates';
const TERMINAL = new Set(['DONE', 'FAILED', 'CANCELLED']);
const MAX_WATCHED = 20;
const MAX_LINES = 12;
const FETCH_TIMEOUT_MS = 4000;
const HEX = /^[0-9a-f]{24}$/i;
/** Listing tools: only their active jobs are worth following. */
const LISTINGS = new Set(['list_jobs', 'get_queue_state']);

const terminal = (status) => TERMINAL.has(status);
const pct = (v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : null);

/** The fields the ledger keeps from a job document (tool result) or a run summary (dashboard API). */
function snapshot(j) {
  return {
    name: j.name ?? null,
    robot: j.robot ?? 'roboracer',
    job_type: j.job_type ?? null,
    status: j.status ?? null,
    percent: pct(j.percent_complete),
    ...(j.error || j.eval_error ? { error: String(j.error || j.eval_error).trim().split('\n').at(-1).slice(0, 200) } : {}),
  };
}

const looksLikeJob = (o) => o && typeof o === 'object' && typeof o.status === 'string' && typeof o.job_type === 'string';

/** Jobs in one tool result: documents with an id, a type and a status, plus create_job's `{created, job}`. */
export function jobsInResult(name, text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  const found = new Map();
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 4) return;
    if (Array.isArray(o)) return o.forEach((x) => walk(x, depth + 1));
    if (typeof o.created === 'string' && HEX.test(o.created) && looksLikeJob(o.job)) found.set(o.created, o.job);
    const id = String(o._id ?? o.id ?? '');
    if (HEX.test(id) && looksLikeJob(o)) found.set(id, o);
    for (const v of Object.values(o)) walk(v, depth + 1);
  };
  walk(data, 0);
  return [...found].filter(([, j]) => !LISTINGS.has(name) || !terminal(j.status)).map(([id, j]) => ({ id, ...snapshot(j) }));
}

/** The model just saw these jobs in a tool result: follow them, with what it saw as the baseline. */
export function noteJobs(session, name, text) {
  const jobs = jobsInResult(name, text);
  if (!jobs.length) return false;
  session.jobs ??= {};
  const now = new Date().toISOString();
  for (const { id, ...snap } of jobs) session.jobs[id] = { ...snap, seen: { status: snap.status, percent: snap.percent }, at: now };
  trim(session);
  return true;
}

/** The run open on the user's page (`/app/runs/<id>`), followed with no baseline so its state is reported. */
export function noteContext(session, context) {
  const id = /\/app\/runs\/([0-9a-f]{24})\b/i.exec(String(context?.page || ''))?.[1];
  if (!id || session.jobs?.[id]) return false;
  session.jobs ??= {};
  session.jobs[id] = { name: null, status: null, percent: null, seen: null, at: new Date().toISOString(), on_page: true };
  trim(session);
  return true;
}

/** Keep the most recent MAX_WATCHED, dropping finished ones the model has already seen first. */
function trim(session) {
  const entries = Object.entries(session.jobs);
  if (entries.length <= MAX_WATCHED) return;
  const settled = ([, j]) => terminal(j.status) && j.seen?.status === j.status;
  entries.sort(([, a], [, b]) => Number(settled([, b])) - Number(settled([, a])) || String(a.at).localeCompare(String(b.at)));
  for (const [id] of entries.slice(0, entries.length - MAX_WATCHED)) delete session.jobs[id];
}

/** One run's summary from the dashboard API; null when it no longer exists. */
export async function fetchRun(id) {
  const res = await fetch(`${config.dashboardUrl}/api/v1/runs/${id}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return (await res.json()).run;
}

const label = (id, j) => `${id}${j.name ? ` "${j.name}"` : ''}${j.job_type ? ` (${[j.robot, j.job_type].filter(Boolean).join(' ')})` : ''}`;
const state = (s) => (s?.status ? `${s.status}${s.status === 'IN_PROGRESS' && s.percent != null ? ` ${s.percent}%` : ''}` : 'unknown');

/**
 * Read the followed jobs that may still change, update the ledger, and return a line per job whose status
 * (or a running job's progress) differs from what the model last saw. Finished jobs it has seen are dropped.
 */
export async function jobUpdates(session, read = fetchRun) {
  const entries = Object.entries(session.jobs || {}).filter(([, j]) => !(terminal(j.status) && j.seen?.status === j.status));
  const lines = [];
  await Promise.all(entries.map(async ([id, j]) => {
    let run;
    try {
      run = await read(id);
    } catch {
      return;
    }
    if (run === null) {
      if (j.seen) lines.push(`- ${label(id, j)}: was ${state(j.seen)}, now deleted`);
      delete session.jobs[id];
      return;
    }
    const now = snapshot(run);
    const moved = now.status !== j.seen?.status
      || (now.status === 'IN_PROGRESS' && now.percent != null && Math.abs(now.percent - (j.seen?.percent ?? 0)) >= 1);
    if (moved) {
      const was = j.seen ? `${state(j.seen)} -> ` : j.on_page ? 'on the user\'s page, ' : '';
      const err = now.status === 'FAILED' && now.error ? `: ${now.error}` : '';
      lines.push(`- ${label(id, now)}: ${was}${state(now)}${run.ended_at && terminal(now.status) ? ` (ended ${run.ended_at})` : ''}${err}`);
    }
    session.jobs[id] = { ...j, ...now, seen: { status: now.status, percent: now.percent }, at: j.at };
  }));
  for (const [id, j] of Object.entries(session.jobs || {})) if (terminal(j.status) && j.seen?.status === j.status && !lines.some((l) => l.includes(id))) delete session.jobs[id];
  return lines.slice(0, MAX_LINES);
}

/** The followed jobs and their last known state, for the panel to watch. */
export function watchedJobs(session) {
  return Object.entries(session.jobs || {}).map(([id, j]) => ({ id, name: j.name, status: j.status }));
}

/** The block added to the user's message, or null when nothing changed. */
export function updatesBlock(lines) {
  if (!lines.length) return null;
  return {
    type: 'text',
    text: `<${UPDATES_TAG}>\nQueue jobs this chat follows that changed since you last saw them (earlier tool results in the chat are older than this):\n${lines.join('\n')}\n</${UPDATES_TAG}>`,
  };
}
