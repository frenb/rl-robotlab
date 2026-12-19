// Helpers the runner's task modules share.

import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SCRIPTS = path.join(REPO, 'scripts');
export const SAVED_MODELS = path.join(REPO, '..', 'saved_models');
/** Where the installer and the lab snapshot put Unity gym builds, one folder per build. */
export const GYMS_DIR = path.join(process.env.LOCALAPPDATA || path.join(REPO, '..'), 'Programs', 'rl-robotlab', 'gyms');

/** A stored path with Windows-style %NAME% variables (e.g. %LOCALAPPDATA%) expanded; unknown ones stay as they are. */
export function expandEnv(p) {
  return String(p || '').replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (all, name) => process.env[name] ?? all);
}

/** stdout of a command; rejects with the tail of its output when it exits outside okCodes. */
export function run(cmd, args, { timeoutMs = 60000, signal, okCodes = [0], cwd = REPO } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, signal, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && !okCodes.includes(err.code)) {
        const why = err.name === 'AbortError' ? 'cancelled'
          : err.code === 'ENOENT' ? 'not installed or not on PATH'
            : err.killed ? `timed out after ${timeoutMs / 1000} s` : `exit ${err.code}`;
        const out = String(stderr || stdout || '').trim().split('\n').slice(-15).join('\n');
        reject(new Error(`${cmd} ${args.slice(0, 2).join(' ')}: ${why}${out ? `\n${out}` : ''}`));
        return;
      }
      resolve(String(stdout));
    });
  });
}

export const powershell = (args, opts) => run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], opts);

export const tail = (s, n = 15) => String(s).replace(/\r/g, '').trim().split('\n').slice(-n);

/** A PowerShell single-quoted string. */
export const psQuote = (value) => `'${String(value).replace(/'/g, "''")}'`;
