// Building the dashboard from chat: the web app (dashboard/app, served straight from
// its dist/ folder) and the API server (dashboard/, rebuilt when its container starts).

import { execFile } from 'node:child_process';
import path from 'node:path';
import { z } from 'zod';
import { defineTool, truncate } from '../util.js';
import { BASE_URL } from '../api.js';
import { REPO_ROOT, run } from '../docker.js';
import { stackCompose } from './services.js';

const TARGETS = {
  app: { dir: path.join(REPO_ROOT, 'dashboard', 'app'), about: 'web app (tsc -b && vite build into dashboard/app/dist)' },
  server: { dir: path.join(REPO_ROOT, 'dashboard'), about: 'API server (tsc into dashboard/build)' },
};
const BUILD_TIMEOUT_MS = 10 * 60 * 1000;
const READY_TIMEOUT_MS = 5 * 60 * 1000;

/** `npm run build` in a folder; never rejects, so a failed build comes back with its compiler errors. */
export function npmBuild(dir, { timeoutMs = BUILD_TIMEOUT_MS } = {}) {
  // npm is a .cmd script on Windows, which execFile can only start through cmd.exe.
  const [cmd, args] = process.platform === 'win32' ? ['cmd.exe', ['/d', '/s', '/c', 'npm run build']] : ['npm', ['run', 'build']];
  const started = Date.now();
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd: dir, maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      const output = `${stdout || ''}${stderr ? `\n${stderr}` : ''}`.trim();
      resolve({
        ok: !err,
        seconds: Math.round((Date.now() - started) / 100) / 10,
        ...(err?.killed ? { error: `timed out after ${timeoutMs / 1000}s` } : err && err.code === 'ENOENT' ? { error: 'npm is not on PATH' } : {}),
        output: truncate(output.split(/\r?\n/).slice(err ? -60 : -8).join('\n'), err ? 8000 : 1500),
      });
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait until the restarted dashboard answers its API again (it compiles its server before listening). */
async function waitForDashboard(timeoutMs = READY_TIMEOUT_MS) {
  const started = Date.now();
  await sleep(3000);
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`${BASE_URL}/api/v1/robots`, { signal: AbortSignal.timeout(5000) });
      if (res.ok) return { ready: true, seconds: Math.round((Date.now() - started) / 1000) };
    } catch { /* still starting */ }
    await sleep(3000);
  }
  return { ready: false, seconds: Math.round(timeoutMs / 1000) };
}

export function register(server) {
  defineTool(server, 'build_dashboard', {
    title: 'Build the dashboard',
    description: 'Runs `npm run build` for the dashboard on this host (see skills/change-ui/SKILL.md) and reports the result, with the compiler errors when it '
      + 'fails. target "app" (default) builds the web app; the dashboard serves dashboard/app/dist directly, so a reload of the '
      + 'page picks it up and nothing restarts. "server" builds the API server and then restarts the dashboard container so it '
      + 'runs the new code (the page is unavailable for the minute or so it takes; skip that with restart: false to only check '
      + 'that it compiles). "both" builds the server first, then the app.',
    input: {
      target: z.enum(['app', 'server', 'both']).optional().describe('Default "app".'),
      restart: z.boolean().optional().describe('After a server build, restart the dashboard container (default true).'),
    },
  }, async ({ target = 'app', restart = true }) => {
    const order = target === 'both' ? ['server', 'app'] : [target];
    const builds = [];
    for (const t of order) {
      const result = await npmBuild(TARGETS[t].dir);
      builds.push({ target: t, what: TARGETS[t].about, ...result });
      if (!result.ok) break;
    }
    const ok = builds.every((b) => b.ok) && builds.length === order.length;
    const serverBuilt = builds.some((b) => b.target === 'server' && b.ok);
    let dashboard;
    if (serverBuilt && restart) {
      await run('docker', [...stackCompose(), 'restart', 'dashboard'], { timeoutMs: 120000 });
      dashboard = { restarted: true, ...(await waitForDashboard()) };
    }
    return {
      ok: ok && (!dashboard || dashboard.ready),
      builds,
      ...(dashboard ? { dashboard } : {}),
      next: !ok
        ? 'Fix the errors above and build again.'
        : dashboard && !dashboard.ready
          ? 'The dashboard did not come back in time; check it with tail_service_log service=dashboard.'
          : builds.some((b) => b.target === 'app') ? 'Reload the dashboard page to load the new app.' : undefined,
    };
  });
}
