// Importing a robot (skills/import-robot): scaffold its files from the skill's
// templates, then check it against the skill's acceptance checks: the manifest
// validates, the tasks register, and a short training run exports and records
// clips.

import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { get, list } from '../api.js';
import { defineTool, robotOf } from '../util.js';
import { REPO_ROOT, run, composeExec } from '../docker.js';
import { buildJob, insertJob, pickLists } from '../jobPayload.js';
import { PLUGIN_FILES, scaffoldFiles, writeScaffold } from '../robotScaffold.js';
import { jobMedia } from './jobs.js';

export const SMOKE_NAME = 'import-robot smoke test';
const SMOKE = { max_iterations: 30, num_envs: 512, save_interval: 10 };
const robotId = z.string().regex(/^[a-z][a-z0-9_]*$/).describe('Robot id (the manifest id and rl_agent/<id> folder).');

/** Every manifest as rl_agent/robots_registry.py validates it: host Python first, else the dashboard container. */
export async function validatedManifests() {
  const script = path.join(REPO_ROOT, 'rl_agent', 'robots_registry.py');
  const robotsDir = path.join(REPO_ROOT, 'robots');
  let lastError = null;
  for (const py of ['python', 'python3', 'py']) {
    try {
      return { robots: JSON.parse(await run(py, [script, robotsDir], { timeoutMs: 30000 })).robots, via: py };
    } catch (e) {
      lastError = e;
      if (/robots_registry|RobotManifestError|Traceback/.test(e.message)) break;
    }
  }
  if (lastError && /RobotManifestError|Traceback/.test(lastError.message)) {
    return { error: lastError.message.split('\n').filter(Boolean).slice(-1)[0] };
  }
  try {
    const out = await composeExec(['-T', 'dashboard', 'python3', '/python_ws/src/robots_registry.py', '/robots'], { timeoutMs: 30000 });
    return { robots: JSON.parse(out).robots, via: 'dashboard container' };
  } catch (e) {
    return { error: e.message.split('\n').filter(Boolean).slice(-1)[0] };
  }
}

/** The robot's compose overlay and the service it defines (compose/<id>.yml, written by scaffold_robot). */
export function robotService(robot) {
  const overlay = path.join('compose', `${robot}.yml`);
  const file = path.join(REPO_ROOT, overlay);
  if (!fs.existsSync(file)) throw new Error(`${overlay} doesn't exist; scaffold the robot first (scaffold_robot)`);
  const m = fs.readFileSync(file, 'utf8').match(/^services:[^\S\n]*\r?\n(?:[^\S\n]*(?:#.*)?\r?\n)*[^\S\n]+([A-Za-z0-9_.-]+):/m);
  if (!m) throw new Error(`${overlay} defines no service`);
  return { overlay, service: m[1], compose: ['compose', '-f', 'docker-compose.yml', '-f', 'compose/scale.yml', '-f', overlay] };
}

/** pytest's closing summary ("3 passed, 1 failed in 2.1s") and whether it is a clean pass. */
export function pytestSummary(output) {
  const lines = String(output).trim().split(/\r?\n/);
  const summary = [...lines].reverse().find((l) => /\b(passed|failed|error|errors|no tests ran)\b/.test(l)) || '';
  return { summary: summary.replace(/^=+\s*|\s*=+$/g, ''), passed: /\bpassed\b/.test(summary) && !/\b(failed|error|errors)\b/.test(summary) };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const check = (name, ok, detail, extra = {}) => ({ name, ok: Boolean(ok), detail, ...extra });

/** The smoke-test checks for one finished (or running) TRAIN job. */
export function smokeChecks(job, model) {
  const out = [];
  out.push(check('smoke: training finished', job.status === 'DONE',
    `job ${job._id} is ${job.status}${job.error ? `: ${String(job.error).slice(0, 300)}` : ''}`));
  out.push(check('smoke: ONNX exported', Boolean(job.onnx_location),
    job.onnx_location ? job.onnx_location : 'no onnx_location on the job (export failed or never ran; see tail_trainer_log)'));
  const shape = model && model.obs_dim ? `${model.obs_dim} observations -> ${model.act_dim} actions` : null;
  out.push(check('smoke: export validated', Boolean(shape), shape || 'the model has no obs_dim/act_dim (ONNX check failed)'));
  const media = jobMedia(job) || {};
  const clips = media.training_clips || [];
  const onDisk = clips.filter((c) => c.host_path && fs.existsSync(c.host_path));
  out.push(check('smoke: clips recorded', onDisk.length > 0,
    clips.length ? `${onDisk.length} of ${clips.length} clips on disk` : 'no clips on the job',
    onDisk.length ? { clips: onDisk.map((c) => ({ iteration: c.iteration, url: c.url, host_path: c.host_path })) } : {}));
  return out;
}

export function register(server) {
  defineTool(server, 'scaffold_robot', {
    title: 'Scaffold a robot import',
    description: 'Step 2 of the import-robot skill (skills/import-robot/SKILL.md): writes a new mjlab robot\'s manifest '
      + '(robots/<id>/robot.yaml), worker plugin (rl_agent/<id>/, configuration over rl_agent/mjlab_core) and compose '
      + 'overlay (compose/<id>.yml) from the skill\'s templates. The robot\'s tasks must already be registered with '
      + 'mjlab in a trainer image (its package\'s mjlab.tasks entry point, or mjlab\'s own robots). dry_run returns the '
      + 'files without writing. Refuses to replace files unless overwrite. Afterwards: start the worker, then check_robot.',
    input: {
      id: robotId,
      display_name: z.string().describe('Shown in the app, e.g. "Unitree Go1".'),
      morphology: z.string().describe('e.g. quadruped, biped, wheel_legged, arm.'),
      description: z.string().optional(),
      task_pattern: z.string().describe('Regular expression matching the robot\'s mjlab task ids, e.g. "-Unitree-Go1$".'),
      default_task: z.string().describe('The task new jobs use by default; must match task_pattern.'),
      image: z.string().optional().describe('An existing trainer image whose mjlab registers the tasks, e.g. beni_trainer (mjlab 1.6) or duck_trainer (mjlab 1.3).'),
      build: z.object({ context: z.string(), dockerfile: z.string() }).optional()
        .describe('Build a new image instead: compose build context and Dockerfile, relative to the repo root.'),
      register_modules: z.array(z.string()).optional().describe('Python packages to import so the tasks register (none for mjlab\'s own robots).'),
      library_modules: z.array(z.string()).optional().describe('Extra modules whose reward functions designs may use; mjlab.envs.mdp.rewards is always included.'),
      workdir: z.string().optional().describe('Trainer working folder in the container; default /<id>_rl.'),
      deploy_shape: z.array(z.number().int()).optional().describe('[observations, actions] the exported ONNX must have; leave out until the first export reports it.'),
      recurrent: z.boolean().optional(),
      camera: z.object({ distance: z.number(), elevation: z.number() }).optional().describe('Clip camera; default distance 2.5 m, elevation -20 degrees.'),
      badge_color: z.string().optional(),
      overwrite: z.boolean().optional(),
      dry_run: z.boolean().optional(),
    },
  }, async ({ overwrite, dry_run, ...spec }) => {
    const files = scaffoldFiles(spec);
    if (dry_run) return { dry_run: true, files };
    const result = writeScaffold(files, { overwrite });
    const manifests = await validatedManifests();
    const ok = manifests.robots && manifests.robots.some((r) => r.id === spec.id);
    return {
      ...result,
      manifest: ok ? 'validates' : `does NOT validate: ${manifests.error || 'not listed'}. Every robot\'s manifest load fails until this is fixed.`,
      next: [
        `start_robot_worker robot: ${spec.id}`,
        `run_robot_tests robot: ${spec.id}`,
        `check_robot robot: ${spec.id}, then start_robot_smoke and check_robot again when it finishes.`,
      ],
    };
  });

  defineTool(server, 'start_robot_worker', {
    title: 'Start or restart a robot\'s worker',
    description: 'Step 4 of the import-robot skill: starts the robot\'s job worker container from its compose overlay '
      + '(docker compose ... -f compose/<id>.yml up -d <service>), then waits up to wait_s for its heartbeat. On start the '
      + 'worker registers the robot\'s gyms and seeds its designs. A running container is left alone unless restart, '
      + 'which recreates it so it picks up '
      + 'changed plugin files or a re-scaffolded manifest; it refuses while one of the robot\'s jobs is running.',
    input: {
      robot: robotId,
      restart: z.boolean().optional().describe('Recreate the container even if it is already running.'),
      wait_s: z.number().int().min(0).max(300).optional().describe('Seconds to wait for the worker\'s heartbeat; default 90.'),
    },
  }, async ({ robot, restart, wait_s = 90 }) => {
    const { overlay, service, compose } = robotService(robot);
    const manifests = await validatedManifests();
    if (!manifests.robots || !manifests.robots.some((r) => r.id === robot)) {
      throw new Error(`robot "${robot}" has no valid manifest (${manifests.error || 'not found'}); fix robots/${robot}/robot.yaml first`);
    }
    if (restart) {
      const running = (await pickLists().jobs()).filter((j) => robotOf(j) === robot && ['IN_PROGRESS', 'PAUSE_REQUESTED'].includes(j.status));
      if (running.length) throw new Error(`job ${running[0]._id} is running on this worker; restarting would kill it. Wait for it to finish.`);
    }
    const alreadyUp = !restart && (await run('docker', [...compose, 'ps', '--status', 'running', '-q', service], { timeoutMs: 30000 })).trim() !== '';
    if (!alreadyUp) await run('docker', [...compose, 'up', '-d', '--no-deps', ...(restart ? ['--force-recreate'] : []), service], { timeoutMs: 300000 });
    const started = Date.now();
    let worker = null;
    while (true) {
      const queue = await get('/api/v1/queue').catch(() => ({}));
      worker = (queue.workers || []).find((w) => w.robot === robot);
      const fresh = worker && worker.online && (!restart || new Date(worker.last_seen).getTime() >= started - 5000);
      if (fresh || Date.now() - started >= wait_s * 1000) break;
      await sleep(5000);
    }
    const online = Boolean(worker && worker.online);
    return {
      robot, service, overlay, already_running: alreadyUp, restarted: Boolean(restart), online,
      last_seen: worker ? worker.last_seen : null,
      next: online
        ? [`run_robot_tests robot: ${robot}`, `check_robot robot: ${robot}`]
        : [`No heartbeat after ${wait_s}s. tail_trainer_log robot: ${robot} shows whether it is still importing or crashed.`],
    };
  });

  defineTool(server, 'run_robot_tests', {
    title: 'Run a robot\'s plugin tests',
    description: 'Step 4 of the import-robot skill: runs the robot\'s plugin tests (pytest /python_ws/src/<id>) inside its '
      + 'running worker container. Returns whether they passed, pytest\'s summary line and the end of its output. '
      + 'Changes nothing; start the worker first (start_robot_worker).',
    readOnly: true,
    input: {
      robot: robotId,
      filter: z.string().regex(/^[A-Za-z0-9_ ]+$/).optional().describe('pytest -k expression to run a subset, e.g. "gym or lint".'),
    },
  }, async ({ robot, filter }) => {
    const { service, compose } = robotService(robot);
    const args = [...compose, 'exec', '-T', service, 'python', '-m', 'pytest', `/python_ws/src/${robot}`, '-q', '-p', 'no:cacheprovider',
      ...(filter ? ['-k', filter] : [])];
    let output;
    try {
      output = await run('docker', args, { timeoutMs: 600000, okCodes: [0, 1, 5] });
    } catch (e) {
      if (/is not running|no container found|not running/i.test(e.message)) {
        throw new Error(`${service} isn't running; start it with start_robot_worker robot: ${robot}`);
      }
      throw e;
    }
    const lines = output.trim().split(/\r?\n/);
    return { robot, service, ...pytestSummary(output), output: lines.slice(-60).join('\n') };
  });

  defineTool(server, 'check_robot', {
    title: 'Check a robot import',
    description: 'The import-robot skill\'s acceptance checks for one robot: manifest present and valid, plugin files and '
      + 'compose overlay present, worker online, tasks registered as gyms (including the default task), reward library '
      + 'and default designs seeded, and, once a smoke test ran (start_robot_smoke), that its short training run '
      + 'finished, exported a validated ONNX and recorded clips. Each check has ok and a detail; ok is true when all pass.',
    readOnly: true,
    input: {
      robot: robotId,
      smoke_job: z.string().optional().describe('Job id of the smoke test; default the robot\'s newest job named "' + SMOKE_NAME + '".'),
    },
  }, async ({ robot, smoke_job }) => {
    const checks = [];
    const manifestPath = path.join(REPO_ROOT, 'robots', robot, 'robot.yaml');
    checks.push(check('manifest: file', fs.existsSync(manifestPath), `robots/${robot}/robot.yaml`));
    const manifests = await validatedManifests();
    const manifest = manifests.robots && manifests.robots.find((r) => r.id === robot);
    checks.push(check('manifest: validates', manifest, manifest ? `valid (checked with ${manifests.via})` : (manifests.error || 'no manifest with this id')));
    if (manifest) {
      const pattern = manifest.task_pattern ? new RegExp(manifest.task_pattern) : null;
      checks.push(check('manifest: default task matches task_pattern', pattern && manifest.default_task && pattern.test(manifest.default_task),
        `${manifest.default_task || '(no default_task)'} vs ${manifest.task_pattern || '(no task_pattern)'}`));
      checks.push(check('manifest: media under models_dir', manifest.media_prefix === `${manifest.models_dir}/`,
        `media_prefix ${manifest.media_prefix}, models_dir ${manifest.models_dir}`));
    }
    const missing = PLUGIN_FILES.filter((f) => !fs.existsSync(path.join(REPO_ROOT, 'rl_agent', robot, f)));
    checks.push(check('plugin: files', !missing.length, missing.length ? `missing in rl_agent/${robot}: ${missing.join(', ')}` : `rl_agent/${robot} complete`));
    checks.push(check('plugin: compose overlay', fs.existsSync(path.join(REPO_ROOT, 'compose', `${robot}.yml`)), `compose/${robot}.yml`));

    const queue = await get('/api/v1/queue');
    const worker = (queue.workers || []).find((w) => w.robot === robot);
    checks.push(check('worker: online', worker && worker.online, worker ? `last seen ${worker.last_seen}` : 'no heartbeat from this robot\'s worker (is its container running?)'));

    const lists = pickLists();
    const gyms = (await lists.gyms()).filter((g) => robotOf(g) === robot && !g.archived);
    checks.push(check('tasks: registered', gyms.length > 0, gyms.length ? `${gyms.length} gyms: ${gyms.map((g) => g.task_id).join(', ')}` : 'no gyms for this robot (the worker syncs them at start; see its log)'));
    if (manifest && manifest.default_task) {
      checks.push(check('tasks: default task registered', gyms.some((g) => g.task_id === manifest.default_task), manifest.default_task));
    }
    const rewards = (await lists.rewardDesigns()).filter((d) => robotOf(d) === robot);
    const experiments = (await lists.experimentDesigns()).filter((d) => robotOf(d) === robot);
    const catalog = await get('/get_reward_term_catalog', { robot }).catch(() => null);
    const fns = (catalog && catalog.functions) || [];
    checks.push(check('designs: seeded', rewards.length && experiments.length && fns.length,
      `${rewards.length} reward designs, ${experiments.length} experiment designs, ${fns.length} library reward functions`));

    const jobs = (await lists.jobs()).filter((j) => robotOf(j) === robot);
    const smoke = smoke_job
      ? jobs.find((j) => String(j._id) === smoke_job || String(j._id).endsWith(smoke_job))
      : jobs.filter((j) => j.name === SMOKE_NAME).sort((a, b) => String(b._id).localeCompare(String(a._id)))[0];
    if (!smoke) {
      checks.push(check('smoke: test run', false, 'no smoke test yet: start_robot_smoke', { pending: true }));
    } else if (['NOT_STARTED', 'IN_PROGRESS', 'PAUSE_REQUESTED'].includes(smoke.status)) {
      checks.push(check('smoke: test run', false, `job ${smoke._id} is ${smoke.status} (${smoke.percent_complete ?? 0}%); check again when it finishes`, { pending: true }));
    } else {
      // /get_robot_models leaves out obs_dim and act_dim; /get_models has the whole document.
      const models = (await list('/get_models')).filter((m) => m.job_id === String(smoke._id) && m.onnx_location);
      checks.push(...smokeChecks(smoke, models[0]));
    }
    return { robot, ok: checks.every((c) => c.ok), passed: checks.filter((c) => c.ok).length, of: checks.length, checks };
  });

  defineTool(server, 'start_robot_smoke', {
    title: 'Start a robot import smoke test',
    description: `Queues the import-robot skill's smoke test: a short TRAIN job (${SMOKE.max_iterations} iterations, `
      + `${SMOKE.num_envs} envs, a checkpoint every ${SMOKE.save_interval}) on the robot's default task, with clips. `
      + 'It waits its turn in the queue like any job. When it finishes, check_robot verifies the export and clips.',
    input: { robot: robotId, gym: z.string().optional().describe('Gym id or task id; default the manifest\'s default_task.') },
  }, async ({ robot, gym }) => {
    const manifests = await validatedManifests();
    const manifest = manifests.robots && manifests.robots.find((r) => r.id === robot);
    if (!manifest) throw new Error(`robot "${robot}" has no valid manifest (${manifests.error || 'not found'})`);
    const task = gym || manifest.default_task;
    if (!task) throw new Error('no gym given and the manifest has no default_task');
    const { payload, notes } = await buildJob({
      robot, job_type: 'TRAIN', gym: task.includes(':') ? task : `${robot}:${task}`, name: SMOKE_NAME,
      ...SMOKE, video: true, progress_video: false, init_from: 'none',
    });
    const id = await insertJob(payload);
    const queue = await get('/api/v1/queue');
    return { job_id: id, task: payload.task_id, ...SMOKE, ahead: (queue.running || []).length + (queue.queued || []).length - 1, notes };
  });
}
