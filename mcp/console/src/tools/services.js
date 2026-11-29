// The stack's own services (docker compose on this host): their state and logs,
// and restarting them, so the assistant can recover a stale or stuck service
// itself instead of handing the user a docker command.

import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { defineTool, robotOf, truncate } from '../util.js';
import { REPO_ROOT, run } from '../docker.js';
import { pickLists } from '../jobPayload.js';

/** Services no tool restarts: every other service keeps its state there, and a restart mid-write can lose it. */
export const PROTECTED = new Set(['mongo']);
/** Car services that run roboracer jobs. */
const CAR_SERVICES = /^(ros-server(-\d+)?|sim-controller)$/;
const ACTIVE = ['IN_PROGRESS', 'PAUSE_REQUESTED'];

/** `docker compose` args for the whole stack: the base file plus every overlay under compose/. */
export function stackCompose(root = REPO_ROOT) {
  const dir = path.join(root, 'compose');
  const overlays = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort() : [];
  return ['compose', '-f', 'docker-compose.yml', ...overlays.flatMap((f) => ['-f', `compose/${f}`])];
}

/** Each service's robot from its ROBOT_TYPE environment variable (how a worker knows which robot's jobs to claim). */
export function serviceRobots(config) {
  const out = {};
  for (const [name, svc] of Object.entries(config.services || {})) {
    const env = Array.isArray(svc.environment)
      ? Object.fromEntries(svc.environment.map((e) => [e.split('=')[0], e.slice(e.indexOf('=') + 1)]))
      : svc.environment || {};
    // The car services still say robotaxi, the car's old name; its jobs say roboracer.
    if (env.ROBOT_TYPE) out[name] = env.ROBOT_TYPE === 'robotaxi' ? 'roboracer' : env.ROBOT_TYPE;
  }
  return out;
}

const robotForService = (service, map) => map[service] ?? (CAR_SERVICES.test(service) ? 'roboracer' : null);

/** The stack's resolved compose config: every service and its environment. */
async function stackConfig(compose) {
  return JSON.parse(await run('docker', [...compose, 'config', '--format', 'json'], { timeoutMs: 60000 }));
}

async function serviceStates(compose) {
  const out = await run('docker', [...compose, 'ps', '-a', '--format', 'json'], { timeoutMs: 60000 });
  const rows = out.trim().startsWith('[') ? JSON.parse(out) : out.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  return rows.map((r) => ({ service: r.Service, container: r.Name, state: r.State, status: r.Status, ...(r.Health ? { health: r.Health } : {}) }));
}

/** Why each service can't be restarted now (protected, or one of its robot's jobs is running), else nothing. */
export function restartBlocks(services, jobs, map) {
  const blocks = {};
  for (const s of services) {
    if (PROTECTED.has(s)) {
      blocks[s] = `${s} holds every service's state; restart it by hand if you really mean to.`;
      continue;
    }
    const robot = robotForService(s, map);
    const busy = robot && jobs.find((j) => robotOf(j) === robot && ACTIVE.includes(j.status));
    if (busy) blocks[s] = `job ${busy._id} (${robot}) is running on ${s}; restarting would kill it. Wait for it to finish or pause it.`;
  }
  return blocks;
}

async function logsSince(compose, service, since, lines) {
  const out = await run('docker', [...compose, 'logs', '--no-color', '--no-log-prefix', '--since', since, '--tail', String(lines), service], { timeoutMs: 60000 });
  return truncate(out.trim(), 6000);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function register(server) {
  defineTool(server, 'list_services', {
    title: 'List the stack\'s services',
    description: 'Every service of the training stack (docker compose on this host): its container state and status, and '
      + 'for robot workers which robot\'s jobs it runs. Use it to check whether a service is up, or how long ago it started '
      + '(a service started before a change, such as a robot import, may not know about it).',
    readOnly: true,
  }, async () => {
    const compose = stackCompose();
    const [config, states] = await Promise.all([stackConfig(compose), serviceStates(compose)]);
    const map = serviceRobots(config);
    const byService = new Map(states.map((s) => [s.service, s]));
    return {
      services: Object.keys(config.services || {}).sort().map((s) => ({
        ...(byService.get(s) || { service: s, state: 'not created' }),
        ...(robotForService(s, map) ? { robot: robotForService(s, map) } : {}),
        ...(PROTECTED.has(s) ? { protected: true } : {}),
      })),
    };
  });

  defineTool(server, 'tail_service_log', {
    title: 'Tail a service\'s log',
    description: 'The end of one stack service\'s container log (e.g. curriculum-runner, experiment-engine, dashboard, '
      + 'madscientist, a robot worker). For a job\'s training output use tail_trainer_log instead.',
    readOnly: true,
    input: {
      service: z.string().describe('Compose service name, as list_services shows it.'),
      lines: z.number().int().min(1).max(500).optional().describe('Default 80.'),
      since: z.string().optional().describe('Only lines newer than this: a duration like "30m" or "2h", or an ISO time.'),
      grep: z.string().optional().describe('Keep only lines matching this regular expression (case-insensitive).'),
    },
  }, async ({ service, lines = 80, since, grep }) => {
    const compose = stackCompose();
    if (!Object.hasOwn((await stackConfig(compose)).services || {}, service)) throw new Error(`no service "${service}"; see list_services`);
    const args = [...compose, 'logs', '--no-color', '--no-log-prefix', '--tail', String(grep ? 2000 : lines), ...(since ? ['--since', since] : []), service];
    let out = (await run('docker', args, { timeoutMs: 60000 })).split(/\r?\n/);
    if (grep) out = out.filter((l) => new RegExp(grep, 'i').test(l)).slice(-lines);
    return truncate(out.join('\n').trim() || '(no lines)', 20000);
  });

  defineTool(server, 'restart_services', {
    title: 'Restart stack services',
    description: 'Restarts services of the training stack so they reload their code and the robot manifests, e.g. a '
      + 'curriculum-runner or experiment-engine that predates a robot import, a dashboard after a server change, or a '
      + 'stuck service. recreate rebuilds the container from the compose files instead (needed after a compose or '
      + 'environment change). Refuses mongo, and a robot\'s worker while one of its jobs is running. Returns each '
      + 'service\'s state and its log since the restart. For a newly scaffolded robot\'s worker use start_robot_worker.',
    destructive: true,
    input: {
      services: z.array(z.string()).min(1).describe('Compose service names, as list_services shows them.'),
      recreate: z.boolean().optional().describe('docker compose up -d --force-recreate instead of restart.'),
      wait_s: z.number().int().min(0).max(120).optional().describe('Seconds to wait before reading the logs; default 10.'),
    },
  }, async ({ services, recreate, wait_s = 10 }) => {
    const compose = stackCompose();
    const config = await stackConfig(compose);
    const unknown = services.filter((s) => !Object.hasOwn(config.services || {}, s));
    if (unknown.length) throw new Error(`no such service: ${unknown.join(', ')}; see list_services`);
    const blocks = restartBlocks(services, await pickLists().jobs(), serviceRobots(config));
    if (Object.keys(blocks).length) throw new Error(Object.values(blocks).join(' '));

    const since = new Date().toISOString();
    await run('docker', [...compose, ...(recreate ? ['up', '-d', '--force-recreate'] : ['restart']), ...services], { timeoutMs: 300000 });
    await sleep(wait_s * 1000);
    const states = new Map((await serviceStates(compose)).map((s) => [s.service, s]));
    const results = [];
    for (const s of services) {
      results.push({ ...(states.get(s) || { service: s, state: 'unknown' }), log_since_restart: await logsSince(compose, s, since, 40).catch((e) => `(couldn't read: ${e.message})`) });
    }
    return { restarted: services, recreated: Boolean(recreate), results };
  });
}
