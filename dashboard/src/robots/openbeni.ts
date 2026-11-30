// OpenBeni's server slots (see ./index.ts).
import * as fs from 'fs';
import * as path from 'path';

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Whether OpenBeni's trainer has turned jump training on for this run, from the
 * files it writes in the run folder: jump_transition.json once jumps are on, and
 * curriculum/recovery_<update>.json for each recovery check before that. Null
 * for runs without either (tasks without jumps).
 */
export function jumpStatus(dirs: string[]) {
  for (const dir of [...dirs].reverse()) {
    const t = readJson(path.join(dir, 'jump_transition.json'));
    if (t && typeof t.start_iteration === 'number') {
      return { enabled: true, since_update: t.start_iteration, reason: t.transition_reason || null, last_check: null };
    }
  }
  let latest: { update: number; file: string } | null = null;
  for (const dir of dirs) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(dir, 'curriculum'));
    } catch {
      continue;
    }
    for (const name of names) {
      const m = /^recovery_(\d+)\.json$/.exec(name);
      if (m && (!latest || Number(m[1]) >= latest.update)) latest = { update: Number(m[1]), file: path.join(dir, 'curriculum', name) };
    }
  }
  if (!latest) return null;
  const check = readJson(latest.file);
  if (!check) return null;
  const failing = Object.entries(check.scenarios || {})
    .filter(([name, row]: [string, any]) => !name.includes('/') && row && row.passed === false)
    .map(([name, row]: [string, any]) => ({ name, success_rate: typeof row.success_rate === 'number' ? row.success_rate : null }))
    .sort((a, b) => (a.success_rate ?? 0) - (b.success_rate ?? 0));
  return {
    enabled: false, since_update: null, reason: null,
    last_check: {
      update: latest.update, passed: !!check.passed,
      consecutive_passes: typeof check.consecutive_passes === 'number' ? check.consecutive_passes : null,
      failing,
    },
  };
}

export function runStatus(dirs: string[]) {
  const jump = jumpStatus(dirs);
  return jump ? { jump } : null;
}
