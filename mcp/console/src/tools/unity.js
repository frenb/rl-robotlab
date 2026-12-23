// Unity car clients on the Windows desktop (directly from the host bridge, else
// through the lab runner, see ../runner.js) and the car trainer that drives them.
// The trainer (robotaxi.py in sim-controller) runs one env per client, so
// its --num-envs must equal the number of clients or its first reset hangs.
// Unity and MuJoCo gym builds both run as this player; headless is -batchmode
// via the dashboard's /set_desired_gym (RunClientWrapper.ps1 polls it).

import { z } from 'zod';
import { get, list, post } from '../api.js';
import { defineTool, isDuck } from '../util.js';
import { composeExec as sim } from '../docker.js';
import { hostTask, requireRunner } from '../runner.js';

const UNITY_PROCESS = 'robotaxi gym level 1';
// ros-server plus ros-server-1..3 from compose/scale.yml.
const MAX_CLIENTS = 4;
const trainerCmd = (n) => `cd /python_ws/src && python -u robotaxi.py --num-envs ${n} 2>&1 | tee /tmp/trainer.log`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function unityClients() {
  return (await hostTask('unity.list', {}, { timeoutS: 60 })).map((p) => {
    const m = /instances[\\/](\d+)[\\/]/i.exec(p.Path || '');
    const privateMb = Number(p.PrivateMB) || 0;
    const workingSetMb = Number(p.WorkingSetMB) || 0;
    const virtualMb = Number(p.VirtualMB) || 0;
    return {
      pid: p.Id,
      instance: m ? Number(m[1]) : null,
      path: p.Path || null,
      started: p.Started || null,
      responding: p.Responding,
      private_mb: privateMb,
      private_gb: Math.round((privateMb / 1024) * 100) / 100,
      working_set_mb: workingSetMb,
      virtual_mb: virtualMb,
      virtual_gb: Math.round((virtualMb / 1024) * 100) / 100,
    };
  }).sort((a, b) => (a.instance ?? 99) - (b.instance ?? 99));
}

/** Dashboard's in-memory desired-gym rows (wildcard `*` plus per-index). */
async function desiredGymRows() {
  try {
    const sys = await get('/api/v1/system');
    return (sys.unity && sys.unity.desired) || [];
  } catch {
    const one = await get('/get_desired_gym', { index: '*' }).catch(() => ({}));
    return one && one.file_path ? [{ index: '*', ...one }] : [];
  }
}

/**
 * Gym path + metadata for a headless toggle. Prefers the dashboard desired
 * gym (what supervisors already poll); falls back to an IN_PROGRESS car job's
 * gym, then a registered gym matching a running client's folder name.
 */
export async function resolveDesiredGym({ file_path } = {}) {
  if (file_path) {
    return { file_path, gym_id: '', gym_name: '', headless: false, source: 'arg' };
  }
  const rows = await desiredGymRows();
  const pick = rows.find((r) => r.index === '*' && r.file_path)
    || rows.find((r) => r.file_path);
  if (pick) {
    return {
      file_path: pick.file_path,
      gym_id: pick.gym_id || '',
      gym_name: pick.gym_name || '',
      headless: pick.headless === true,
      source: `desired:${pick.index}`,
    };
  }
  const jobs = await list('/get_jobs');
  const active = jobs.find((j) => j.status === 'IN_PROGRESS' && !isDuck(j) && (j.gym_file_path || j.gym_id));
  if (active) {
    let fp = active.gym_file_path || '';
    if (!fp && active.gym_id) {
      const gym = (await list('/get_gyms')).find((g) => String(g._id) === String(active.gym_id));
      fp = (gym && gym.file_path) || '';
    }
    if (fp) {
      return {
        file_path: fp,
        gym_id: String(active.gym_id || ''),
        gym_name: String(active.gym_name || ''),
        headless: Boolean(active.headless),
        source: `job:${active._id}`,
      };
    }
  }
  throw new Error(
    'no gym file_path known to flip headless; pass file_path, start a car job with a gym, '
    + 'or wait until a job has posted /set_desired_gym',
  );
}

/**
 * Top-level robotaxi.py processes in sim-controller (not the bash/tee wrappers
 * around them). A running job forks one env worker per client with the same
 * command line; those are children of a trainer and are counted, not listed.
 */
async function trainers() {
  const out = await sim(['-T', 'sim-controller', 'ps', '-eo', 'pid,ppid,etimes,args']);
  const procs = out.split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S*python\S*\s.*robotaxi\.py.*)$/.exec(l)).filter(Boolean).map((m) => {
    const n = /--num-envs[ =](\d+)/.exec(m[4]);
    return { pid: Number(m[1]), ppid: Number(m[2]), uptime_min: Math.round(Number(m[3]) / 60), num_envs: n ? Number(n[1]) : 1, cmd: m[4].trim() };
  });
  const pids = new Set(procs.map((p) => p.pid));
  return procs.filter((p) => !pids.has(p.ppid)).map(({ ppid, ...p }) => ({
    ...p,
    env_workers: procs.filter((c) => c.ppid === p.pid).length,
  }));
}

async function activeCarJobs() {
  return (await list('/get_jobs'))
    .filter((j) => j.status === 'IN_PROGRESS' && !isDuck(j))
    .map((j) => ({ id: String(j._id), name: j.name || null, course_type: j.course_type || null }));
}

async function status() {
  const [listed, procs, jobs, desired] = await Promise.all([
    unityClients().catch((e) => e), trainers(), activeCarJobs(), desiredGymRows().catch(() => []),
  ]);
  const unknown = listed instanceof Error ? listed.message : null;
  const clients = unknown ? [] : listed;
  const trainer = procs[0] || null;
  const notes = [];
  if (unknown) notes.push(`Unity clients unknown: ${unknown}`);
  if (procs.length > 1) notes.push(`${procs.length} car trainers are running; only one should be.`);
  if (!trainer) notes.push('No car trainer is running, so queued car jobs will not start.');
  else if (!unknown && trainer.num_envs !== clients.length) {
    notes.push(`Trainer expects ${trainer.num_envs} client(s) but ${clients.length} are running; its next car job will hang on reset.`);
  }
  if (clients.some((c) => c.responding === false)) notes.push('A Unity client is not responding.');
  const hot = clients.filter((c) => (c.private_gb || 0) >= 12);
  if (hot.length) {
    notes.push(`${hot.length} Unity client(s) at >=12 GB private memory `
      + `(${hot.map((c) => `#${c.instance ?? '?'} ${c.private_gb} GB`).join(', ')}); `
      + 'supervisors should recycle above MaxPrivateMemoryGB (default 12).');
  }
  const wanted = desired.find((r) => r.index === '*' && r.file_path) || desired.find((r) => r.file_path) || null;
  return {
    unity_clients: unknown ? null : clients,
    client_count: unknown ? null : clients.length,
    private_gb_total: Math.round(clients.reduce((s, c) => s + (c.private_gb || 0), 0) * 100) / 100,
    trainer,
    ...(procs.length > 1 ? { extra_trainers: procs.slice(1) } : {}),
    in_sync: unknown ? null : !!trainer && procs.length === 1 && trainer.num_envs === clients.length,
    active_car_jobs: jobs,
    desired_gym: wanted && {
      index: wanted.index,
      file_path: wanted.file_path,
      gym_id: wanted.gym_id || null,
      gym_name: wanted.gym_name || null,
      headless: wanted.headless === true,
      set_at: wanted.set_at || null,
    },
    notes,
  };
}

async function stopTrainer() {
  await sim(['-T', 'sim-controller', 'pkill', '-f', 'robotaxi[.]py'], { okCodes: [0, 1] });
  for (let i = 0; i < 20 && (await trainers()).length; i++) await sleep(1000);
  const left = await trainers();
  if (left.length) {
    await sim(['-T', 'sim-controller', 'pkill', '-9', '-f', 'robotaxi[.]py'], { okCodes: [0, 1] });
    await sleep(2000);
  }
}

export function register(server) {
  defineTool(server, 'get_unity_clients', {
    title: 'Unity clients and car trainer',
    description: `Unity car clients ("${UNITY_PROCESS}") running on this host, the car trainer (robotaxi.py in sim-controller) `
      + 'and its --num-envs, whether the two match, any IN_PROGRESS car job, and the dashboard desired gym (including '
      + 'headless). A mismatch makes the next car job hang on its first reset. Use set_unity_headless to flip -batchmode.',
    readOnly: true,
  }, status);

  defineTool(server, 'set_unity_headless', {
    title: 'Set Unity / MuJoCo gym clients headless',
    description: 'Flip the car Unity clients (Unity or MuJoCo gym builds — same player process) into or out of headless '
      + 'mode (-batchmode: no windows, still GPU-rendered so camera obs and clips work). POSTs /set_desired_gym; each '
      + 'RunClientWrapper supervisor relaunches within about GymPollSeconds (~10 s). Does not stop the trainer or change '
      + 'client count. The next car job may overwrite this with its own headless flag. Pass file_path only when no desired '
      + 'gym is known yet.',
    destructive: true,
    input: {
      headless: z.boolean().describe('true = -batchmode (no windows); false = windowed again.'),
      file_path: z.string().optional().describe(
        'Gym .exe on this host. Default: dashboard desired gym, else the running car job\'s gym_file_path.',
      ),
      index: z.union([z.literal('*'), z.number().int().min(0).max(MAX_CLIENTS - 1)]).optional()
        .describe('Client index, or "*" (default) to broadcast to every supervisor.'),
    },
  }, async ({ headless, file_path, index = '*' }) => {
    const before = await resolveDesiredGym({ file_path });
    if (before.headless === headless && before.source.startsWith('desired:') && !file_path) {
      return {
        changed: false,
        headless,
        desired: before,
        note: `clients already desired ${headless ? 'headless' : 'windowed'}; supervisors keep that mode on their next poll`,
      };
    }
    const idx = index === '*' || index == null ? '*' : String(index);
    const state = {
      gym_id: before.gym_id,
      gym_name: before.gym_name,
      file_path: before.file_path,
      headless: headless === true,
    };
    const res = await post('/set_desired_gym', { ...state, index: idx });
    return {
      changed: true,
      headless: state.headless,
      index: idx,
      before: { headless: before.headless, file_path: before.file_path, source: before.source },
      desired: res.state || state,
      note: 'Supervisors poll ~every 10s and relaunch Unity with or without -batchmode; check get_unity_clients.desired_gym.',
    };
  });

  defineTool(server, 'set_unity_clients', {
    title: 'Set Unity client count',
    description: `Restart the Unity car clients with a new count (1-${MAX_CLIENTS}) and relaunch the car trainer with a matching `
      + '--num-envs. Stops every running client and its supervisor (scripts/Stop-Clients.ps1), starts the new set '
      + '(scripts/Start-Clients.ps1, one client every stagger_seconds), then restarts robotaxi.py. count 0 stops the '
      + 'clients and the trainer. Docker and duck training are left alone. Refuses while a car job is IN_PROGRESS: '
      + 'pause it first (update_jobs action pause). Takes about stagger_seconds x count plus 30 s.',
    destructive: true,
    input: {
      count: z.number().int().min(0).max(MAX_CLIENTS).describe('Number of Unity clients; the trainer gets the same --num-envs.'),
      stagger_seconds: z.number().min(0).max(60).optional()
        .describe('Seconds between client launches. Default 15; shorter risks clients wedging during GPU init.'),
      restart_trainer: z.boolean().optional().describe('Relaunch robotaxi.py with --num-envs = count. Default true.'),
    },
  }, async ({ count, stagger_seconds, restart_trainer = true }) => {
    const jobs = await activeCarJobs();
    if (jobs.length) {
      throw new Error(`car job ${jobs.map((j) => j.id).join(', ')} is IN_PROGRESS and drives these clients; `
        + 'pause it (update_jobs action pause) or wait for it to finish');
    }
    await requireRunner('unity');
    const before = await status();
    const steps = [];

    if (restart_trainer || count === 0) {
      await stopTrainer();
      steps.push(before.trainer ? `stopped trainer (was --num-envs ${before.trainer.num_envs})` : 'no trainer was running');
    }

    const stagger = stagger_seconds ?? 15;
    const { script_output: script } = await hostTask('unity.set_clients', { count, stagger_seconds: stagger },
      { timeoutS: count === 0 ? 120 : 180 + stagger * count });
    if (count === 0) {
      steps.push('stopped all Unity clients');
    } else {
      steps.push(`started ${count} Unity client(s)`);
      if (restart_trainer) {
        await sim(['-d', 'sim-controller', 'bash', '-c', trainerCmd(count)]);
        for (let i = 0; i < 15 && !(await trainers()).length; i++) await sleep(1000);
        steps.push(`launched trainer with --num-envs ${count}`);
      }
    }

    await sleep(3000);
    const after = await status();
    if (count > 0 && after.client_count < count) {
      after.notes.push(`Only ${after.client_count} of ${count} clients are up yet; supervisors relaunch slow starters, so check again with get_unity_clients.`);
    }
    return {
      steps,
      before: { client_count: before.client_count, trainer_num_envs: before.trainer && before.trainer.num_envs },
      after,
      script_output: script,
      note: 'NUM_ENVS in .env still sets --num-envs for the trainer started when sim-controller is recreated.',
    };
  });
}
