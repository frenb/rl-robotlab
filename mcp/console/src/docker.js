// Commands on this host: docker compose for the stack's containers. Work that needs
// the Windows desktop (Unity, gym builds, releases) goes through runner.js instead.

import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
// In the agent container this is the repo's path as the Docker daemon sees it (linked to the repo),
// so compose resolves bind mounts to the host folders when it recreates a service.
const COMMAND_DIR = process.env.LAB_COMPOSE_DIR || REPO_ROOT;
const COMPOSE = ['compose', '-f', 'docker-compose.yml', '-f', 'compose/scale.yml', '-f', 'compose/duck.yml'];

export function run(cmd, args, { timeoutMs = 60000, okCodes = [0] } = {}) {
  return new Promise((resolve, reject) => {
    // compose takes the project folder from PWD when it names the working directory.
    const env = COMMAND_DIR === REPO_ROOT ? process.env : { ...process.env, PWD: COMMAND_DIR };
    execFile(cmd, args, { cwd: COMMAND_DIR, env, maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err && !okCodes.includes(err.code)) {
        const msg = (stderr || stdout || err.message || '').trim().split('\n').slice(-15).join('\n');
        reject(new Error(err.code === 'ENOENT' ? `${cmd} is not installed or not on PATH` : `${cmd} ${args.slice(0, 6).join(' ')}: ${msg}`));
        return;
      }
      resolve(String(stdout));
    });
  });
}

/** `docker compose exec <args>` against the stack (base, scale and duck overlays). */
export const composeExec = (args, opts) => run('docker', [...COMPOSE, 'exec', ...args], opts);
