import { z } from 'zod';
import path from 'node:path';
import { get, list, post, BASE_URL } from '../api.js';
import { defineTool, confirmArg, requireConfirm, objectIdTime, resolveRow, compact, truncate, robotArg, robotOf, isDuck, isMjlab, currentRobotMeta } from '../util.js';
import { buildJob, insertJob, pickLists, ALL_JOB_TYPES, MODEL_TYPES, JOB_STATUSES, COURSES } from '../jobPayload.js';
import { planJob, loadPlanData, DEFAULTABLE } from '../jobDecisions.js';
import { REPO_ROOT } from '../docker.js';

const JOB_ROW_KEYS = [
  'status', 'job_type', 'model_type', 'course_type', 'gym_name', 'reward_design_name',
  'experiment_design_name', 'demo_label', 'percent_complete', 'training_steps', 'num_iterations',
  'num_trials', 'location', 'started_at', 'ended_at', 'paused_at_step', 'proposal_id',
];
// What rl_agent/duck/worker.py writes in place of the car fields.
const DUCK_ROW_KEYS = [
  'status', 'job_type', 'name', 'task_id', 'gym_name', 'reward_design_name', 'experiment_design_name',
  'percent_complete', 'max_iterations', 'duck_iteration', 'openbeni_iteration',
  'mean_reward', 'mean_episode_length',
  'duck_checkpoint', 'openbeni_checkpoint', 'checkpoint', 'onnx_location',
  'progress_video', 'started_at', 'ended_at', 'paused_at_step',
];
const DUCK_EVAL_KEYS = ['episodes', 'falls', 'fall_rate', 'mean_return', 'mean_episode_length', 'num_envs', 'steps'];

// Trainer paths of training videos (rl_agent/media.py) and where they are on
// this host: each manifest's media_prefix maps to saved_models/<subdir>, as
// the dashboard's /media route serves them.
const SAVED_MODELS_HOST = path.join(REPO_ROOT, '..', 'saved_models');

function mediaRoots() {
  const roots = Object.values(currentRobotMeta())
    .filter((r) => r.media_prefix && r.saved_models_subdir && r.media_prefix !== '/saved_models/')
    .map((r) => [r.media_prefix, path.join(SAVED_MODELS_HOST, r.saved_models_subdir)]);
  return [...roots, ['/saved_models/', SAVED_MODELS_HOST]];
}

/** A trainer media path as a dashboard URL and the file on this host. */
function mediaFile(p, roots) {
  const root = typeof p === 'string' && roots.find(([prefix]) => p.startsWith(prefix));
  if (!root) return null;
  return {
    url: `${BASE_URL}/media?path=${encodeURIComponent(p)}`,
    host_path: path.join(root[1], ...p.slice(root[0].length).split('/')),
  };
}

/** Progression video, its GIF and the checkpoint clips (each with its GIF) of a training job, or null.
 * A car clip's iteration is the train step of the eval it recorded. */
export function jobMedia(j, roots = mediaRoots()) {
  const media = {};
  const video = mediaFile(j.progress_video, roots);
  const gif = mediaFile(j.progress_gif, roots);
  if (video) media.progress_video = video;
  if (gif) media.progress_gif = gif;
  const clips = (Array.isArray(j.videos) ? j.videos : [])
    .map((c) => {
      const clip = { iteration: c && c.iteration, ...mediaFile(c && c.path, roots) };
      const clipGif = mediaFile(c && c.gif, roots);
      if (clipGif) clip.gif = clipGif;
      return clip;
    })
    .filter((c) => c.url);
  if (clips.length) media.training_clips = clips;
  return Object.keys(media).length ? media : null;
}

export function jobRow(j, roots = mediaRoots()) {
  const duck = isDuck(j);
  const row = { _id: String(j._id), created_at: objectIdTime(j._id), robot: robotOf(j), ...compact(j, duck ? DUCK_ROW_KEYS : JOB_ROW_KEYS) };
  if (typeof row.percent_complete === 'number') row.percent_complete = Math.round(row.percent_complete * 10) / 10;
  if (duck && j.eval_results) row.eval_results = compact(j.eval_results, DUCK_EVAL_KEYS);
  const media = jobMedia(j, roots);
  if (media) row.media = { ...media, training_clips: media.training_clips && media.training_clips.length };
  if (j.eval_error) row.eval_error = truncate(j.eval_error, 300);
  if (j.curriculum_run_id) {
    row.curriculum = compact(j, ['curriculum_run_id', 'curriculum_name', 'curriculum_stage_id', 'curriculum_stage_name', 'curriculum_attempt', 'curriculum_role']);
  }
  return row;
}

/** Fold each curriculum run's jobs under one entry, placed where its newest job falls. */
function groupByCurriculum(rows) {
  const out = [];
  const runs = new Map();
  for (const row of rows) {
    const runId = row.curriculum && row.curriculum.curriculum_run_id;
    if (!runId) { out.push(row); continue; }
    let group = runs.get(runId);
    if (!group) {
      group = { curriculum_run_id: runId, curriculum_name: row.curriculum.curriculum_name, robot: row.robot, jobs: [] };
      runs.set(runId, group);
      out.push(group);
    }
    group.jobs.push(row);
  }
  return out;
}

const byNewest = (a, b) => String(b._id).localeCompare(String(a._id));

// Per-action eligibility, as the Runs page buttons apply it.
// The duck worker honours the same statuses (it pauses at its next checkpoint).
const STATUS_ACTIONS = {
  restart: { to: 'NOT_STARTED', from: null, why: 're-queue from the start' },
  pause: { to: 'PAUSE_REQUESTED', from: ['IN_PROGRESS'], why: 'the car trainer checkpoints within ~1 iteration, the duck worker at its last checkpoint, then PAUSED' },
  resume: { to: 'NOT_STARTED', from: ['PAUSED'], why: 'resumes from the checkpoint (car: skipping BC pretrain)' },
  mark_done: { to: 'DONE', from: null, why: 'retire without running; the workers skip it' },
  cancel: { to: 'CANCELLED', from: ['NOT_STARTED', 'IN_PROGRESS', 'PAUSE_REQUESTED'], why: 'the workers skip it; restart re-queues' },
};

const jobInput = {
  job_type: z.enum(ALL_JOB_TYPES).describe('roboracer: TRAIN, DEMO, EVAL, BC_TRAINING_ONLY. microduck: TRAIN, EVAL, EXPORT (checkpoint to ONNX), VIDEO (progression video of a TRAIN job\'s checkpoints).'),
  robot: robotArg.optional().describe('Default roboracer, or microduck when gym is a microduck gym.'),
  model_type: z.enum(MODEL_TYPES).optional().describe('Default SacAgent.'),
  robot_type: z.string().optional().describe('Default robotaxi.'),
  course_type: z.enum(COURSES).optional().describe("Omit for the trainer's default course (donut), or to take the gym's default."),
  status: z.enum(JOB_STATUSES).optional().describe('Default NOT_STARTED (queued).'),
  gym: z.string().optional().describe('Gym id, id suffix or name (list_gyms); for the microduck also a bare mjlab task id. '
    + 'roboracer: preselects the gym\'s default course and designs when those are omitted. microduck TRAIN: required (the task).'),
  reward_design: z.string().optional().describe('Reward design id or name (list_reward_designs), made for the job\'s robot.'),
  experiment_design: z.string().optional().describe('Experiment design id or name (list_experiment_designs), made for the job\'s robot.'),
  demo: z.string().optional().describe('TRAIN / BC_TRAINING_ONLY: demo id (list_demos). Replaces the course-default expert demos.'),
  demo_job_id: z.string().optional(),
  allow_no_demos: z.boolean().optional().describe('TRAIN: run even though the experiment design needs demos the course lacks (trains plain SAC).'),
  num_iterations: z.number().optional().describe('Omit for the trainer default (50000).'),
  training_steps: z.number().optional(),
  skip_first_eval: z.boolean().optional().describe('TRAIN only.'),
  corner_radius_val: z.number().optional(),
  curvature_difficulty_val: z.number().optional(),
  demo_step_budget: z.number().optional().describe('DEMO only.'),
  num_trials: z.number().optional().describe('EVAL only.'),
  num_eval_episodes: z.number().optional().describe('EVAL only: episodes per trial (trainer default 5).'),
  location: z.string().optional().describe('EVAL only: saved-model path, e.g. /saved_models/robotaxi/SacAgent/8.'),
  eval_all_stages: z.boolean().optional().describe("EVAL only: sweep the experiment design's curriculum stages."),
  eval_stage_start: z.number().optional(),
  eval_stage_end: z.number().optional(),
  // ---- microduck ----
  name: z.string().optional().describe('microduck: job name shown on the Runs page.'),
  init_from: z.string().optional().describe('microduck TRAIN: warm-start from this model (list_models robot: microduck); '
    + '"none" trains from scratch. Omitted: the gym\'s default_init_checkpoint, if any.'),
  model: z.string().optional().describe('microduck EVAL / EXPORT / VIDEO: the model (checkpoint) to use.'),
  num_envs: z.number().int().optional().describe('microduck TRAIN: robots simulated in parallel. Worker default 2048.'),
  max_iterations: z.number().int().optional().describe('microduck TRAIN: PPO iterations. Worker default 1000.'),
  save_interval: z.number().int().optional().describe('microduck TRAIN: iterations between checkpoints (default 50; also the most a pause loses).'),
  seed: z.number().int().optional().describe('microduck TRAIN.'),
  video: z.boolean().optional().describe('TRAIN (both robots) and roboracer DEMO: an MP4 + GIF clip of each checkpoint / periodic interval; training does not wait for it. '
    + 'microduck: rendered in mjlab beside training (mjlab and Unity tasks alike). roboracer: overhead follow-camera clips saved every clip_interval steps (TRAIN also saves on new-best evals), '
    + 'also linked from the best model it saves (gyms built before training clips send none). Default true.'),
  progress_video: z.boolean().optional().describe('TRAIN (both robots) and roboracer DEMO: progression video stitched from evenly spaced clips when the job finishes. Default true.'),
  clip_interval: z.number().int().min(0).optional().describe('roboracer TRAIN / DEMO: save a top-down overhead clip every N steps (TRAIN default 0 = best-eval clips only; DEMO default 1000).'),
  headless: z.boolean().optional().describe('roboracer, needs gym: run the Unity car clients without windows (-batchmode) for this job; they still render on the GPU, '
    + 'so camera courses and clips work. The clients are relaunched when the job starts, and again windowed by the next job without it. Default false.'),
  eval_num_envs: z.number().int().optional().describe('microduck EVAL: robots in parallel (default 512).'),
  eval_steps: z.number().int().optional().describe('microduck EVAL: control steps at 50 Hz (default 1000 = 20 s).'),
  start_mode: z.enum(['spawn', 'uniform', 'lap_fractions', 'goals']).optional()
    .describe('jetracer_mujoco TRAIN/EVAL: where on the track episodes reset (spawn, uniform, lap_fractions, goals).'),
  start_positions: z.array(z.number()).optional()
    .describe('jetracer_mujoco TRAIN/EVAL: lap fractions in [0, 1) or 1-based goal numbers (e.g. [1, 10, 25]).'),
};

// Per-call byte window of /api/v1 log reads.
const LOG_WINDOW_BYTES = 256 * 1024;

/**
 * The end of a log through the dashboard: its last 64 KB, or with grep the
 * last 256 KB so matches have more to search.
 */
async function tailLog(path, wide) {
  const tail = await get(path);
  if (!tail.available) return { text: '', note: tail.note || 'no log' };
  if (!wide || tail.start === 0) return { text: tail.text, note: tail.note };
  const more = await get(path, { offset: Math.max(0, tail.end - LOG_WINDOW_BYTES) });
  return { text: more.reset ? tail.text : more.text, note: tail.note };
}
export function register(server) {
  defineTool(server, 'list_jobs', {
    title: 'List jobs',
    description: 'Runs page: the job queue, newest first, as compact rows. Use get_job for the full document.',
    readOnly: true,
    input: {
      status: z.array(z.string()).optional().describe('e.g. ["IN_PROGRESS","NOT_STARTED"]. Statuses: NOT_STARTED, IN_PROGRESS, PAUSE_REQUESTED, PAUSED, DONE, FAILED, CANCELLED.'),
      robot: robotArg.optional().describe('Only this robot\'s jobs.'),
      job_type: z.enum(ALL_JOB_TYPES).optional(),
      course_type: z.string().optional().describe('roboracer course.'),
      task_id: z.string().optional().describe('microduck mjlab task id (substring match).'),
      curriculum_run: z.string().optional().describe('Only the jobs of this curriculum run (full id, see list_curriculum_runs).'),
      group_curricula: z.boolean().optional().describe('Fold each curriculum run\'s jobs into one entry with a jobs list, '
        + 'as the Runs page does. limit then counts entries.'),
      limit: z.number().int().min(1).max(500).optional().describe('Default 50.'),
    },
  }, async ({ status, robot, job_type, course_type, task_id, curriculum_run, group_curricula, limit = 50 }) => {
    const all = await list('/get_jobs');
    const rows = all
      .filter((j) => !robot || robotOf(j) === robot)
      .filter((j) => !status || status.includes(j.status))
      .filter((j) => !job_type || j.job_type === job_type)
      .filter((j) => !course_type || (!isDuck(j) && j.course_type === course_type))
      .filter((j) => !task_id || String(j.task_id || '').toLowerCase().includes(task_id.toLowerCase()))
      .filter((j) => !curriculum_run || String(j.curriculum_run_id || '') === curriculum_run)
      .sort(byNewest);
    const counts = {};
    const robots = {};
    for (const j of all) {
      counts[j.status] = (counts[j.status] || 0) + 1;
      robots[robotOf(j)] = (robots[robotOf(j)] || 0) + 1;
    }
    // The roots come from every robots/*/robot.yaml; read them once, not per job.
    const roots = mediaRoots();
    const mapped = rows.map((j) => jobRow(j, roots));
    const entries = group_curricula ? groupByCurriculum(mapped) : mapped;
    return { total_jobs: all.length, status_counts: counts, robot_counts: robots, matched: rows.length, jobs: entries.slice(0, limit) };
  });

  defineTool(server, 'get_job', {
    title: 'Get job',
    description: 'Full job document by id (or the last 8 characters of it). Training jobs with videos also get media: '
      + 'dashboard URLs and host file paths for the progression video, its GIF and the training clips '
      + '(a roboracer clip\'s iteration is the train step of the model it saved).',
    readOnly: true,
    input: { id: z.string() },
  }, async ({ id }) => {
    const job = resolveRow(await list('/get_jobs'), id, 'job');
    const media = jobMedia(job);
    return media ? { ...job, media } : job;
  });

  defineTool(server, 'create_job', {
    title: 'Create job',
    description: 'Runs page "New run", for either robot. roboracer (car, Unity + SAC): TRAIN, DEMO, EVAL or BC_TRAINING_ONLY; '
      + 'refuses a TRAIN job whose experiment design needs demos the course lacks, unless demo or allow_no_demos is given. '
      + 'microduck (mjlab + PPO): TRAIN on a gym (task), or EVAL / EXPORT / VIDEO of a model. Builds the same document as '
      + 'the dialog (blank fields omitted so the worker applies its defaults); arguments for the other robot are dropped '
      + 'with a note. Use dry_run to preview the document. '
      + 'TRAIN jobs (and BC_TRAINING_ONLY, for demos) are not queued while the expert demos, iterations, reward design or '
      + 'experiment design are left open: the reply is needs_decision with a question per open setting, each with options '
      + '(recommended first, with reasons from the leaderboard, recent jobs and gym defaults). Put those questions to the '
      + 'user, then call again with the chosen values, or name the setting in use_defaults when they chose its default. '
      + 'Demos are matched to the course and gym: the only set recorded on the job\'s gym is picked by itself, several '
      + 'or none are asked about, and a camera/flat mismatch is refused.',
    input: {
      ...jobInput,
      use_defaults: z.array(z.enum(DEFAULTABLE)).optional().describe('Settings the user chose to leave at their default '
        + '(gym, course or trainer default) rather than be asked about. Only list a setting the user chose this way.'),
      dry_run: z.boolean().optional().describe('Return the document, and any open questions, without queueing it.'),
    },
  }, async (args) => {
    const lists = pickLists();
    const plan = planJob(args, await loadPlanData(lists));
    const merged = { ...args, ...plan.resolved };
    const { payload, notes } = await buildJob(merged, lists);
    notes.unshift(...plan.notes);
    if (args.dry_run) return { dry_run: true, job: payload, notes, questions: plan.questions };
    if (plan.questions.length) {
      return {
        needs_decision: true,
        queued: false,
        ask_user: 'Nothing was queued. Ask the user each question below, showing its options with the recommended one '
          + 'first and its reason; don\'t answer them yourself unless the user already said so. Then call create_job '
          + 'again with the same arguments plus each choice: the option\'s value as that setting, or the setting '
          + 'added to use_defaults for an option marked use_default.',
        questions: plan.questions,
        notes,
      };
    }
    const id = await insertJob(payload);
    return { created: id, job: payload, notes };
  });

  defineTool(server, 'update_jobs', {
    title: 'Restart / pause / resume / mark done / cancel jobs',
    description: 'Runs page status buttons, for one or more jobs. Each action only touches eligible jobs, as the buttons do: '
      + 'pause = IN_PROGRESS only; resume = PAUSED only; cancel = NOT_STARTED, IN_PROGRESS or PAUSE_REQUESTED; '
      + 'restart and mark_done apply to any job. Ineligible jobs are reported as skipped.',
    input: {
      ids: z.array(z.string()).min(1).describe('Job ids or id suffixes.'),
      action: z.enum(Object.keys(STATUS_ACTIONS)),
    },
  }, async ({ ids, action }) => {
    const spec = STATUS_ACTIONS[action];
    const jobs = await list('/get_jobs');
    const updated = [];
    const skipped = [];
    for (const ref of ids) {
      let job;
      try { job = resolveRow(jobs, ref, 'job'); } catch (e) { skipped.push({ id: ref, reason: e.message }); continue; }
      if (spec.from && !spec.from.includes(job.status)) {
        skipped.push({ id: String(job._id), status: job.status, reason: `${action} applies to ${spec.from.join(' / ')} jobs` });
        continue;
      }
      await post('/update_job_status', { _id: String(job._id), status: spec.to });
      updated.push({ id: String(job._id), from: job.status, to: spec.to });
    }
    return { action, effect: spec.why, updated, skipped };
  });

  defineTool(server, 'delete_jobs', {
    title: 'Delete jobs',
    description: 'Runs page "Delete": remove job documents from MongoDB. Model checkpoints the jobs wrote are kept. Requires confirm: true.',
    destructive: true,
    input: { ids: z.array(z.string()).min(1), confirm: confirmArg },
  }, async ({ ids, confirm }) => {
    requireConfirm(confirm, `Deleting ${ids.length} job(s)`);
    const jobs = await list('/get_jobs');
    const deleted = [];
    const failed = [];
    for (const ref of ids) {
      try {
        const job = resolveRow(jobs, ref, 'job');
        await post('/delete_job', { _id: String(job._id) });
        deleted.push(jobRow(job));
      } catch (e) {
        failed.push({ id: ref, error: e.message });
      }
    }
    return { deleted, failed };
  });

  defineTool(server, 'get_queue_state', {
    title: 'Get queue state',
    description: 'Whether the job queue is paused, how many runs are running and queued, and which robots\' workers are online (heartbeat within 2 minutes).',
    readOnly: true,
  }, async () => {
    const q = await get('/api/v1/queue');
    return { paused: q.paused, running: q.running.length, queued: q.queued.length, workers: q.workers };
  });

  defineTool(server, 'set_queue_paused', {
    title: 'Pause or resume the queue',
    description: 'Runs page queue toggle. Pausing stops the trainer picking up new jobs and pause-requests running ones '
      + '(they checkpoint). Resuming re-queues only the jobs the queue pause stopped; jobs paused by hand stay paused.',
    input: { paused: z.boolean() },
  }, async ({ paused }) => {
    const q = await post('/api/v1/queue', { paused });
    return { paused: q.paused, changed: q.changed, running: q.running.length, queued: q.queued.length };
  });

  defineTool(server, 'tail_trainer_log', {
    title: 'Tail trainer log',
    description: 'Recent trainer output. With job (any robot): that run\'s own log. Without: the robot\'s running job\'s log, '
      + 'else its worker\'s shared output (roboracer: /tmp/trainer.log from the car trainer).',
    readOnly: true,
    input: {
      robot: robotArg.optional().describe('Default roboracer, or the job\'s robot when job is given.'),
      job: z.string().optional().describe('Job id or suffix whose log to read.'),
      lines: z.number().int().min(1).max(1000).optional().describe('Lines to return from the end. Default 100.'),
      grep: z.string().optional().describe('Only lines matching this regular expression (case-insensitive).'),
    },
  }, async ({ robot, job, lines = 100, grep }) => {
    const r = robot || 'roboracer';
    let target = null;
    if (job) {
      target = resolveRow(await list('/get_jobs'), job, 'job');
    } else if (isMjlab(r)) {
      target = (await list('/get_jobs')).filter((j) => robotOf(j) === r && j.status === 'IN_PROGRESS').sort(byNewest)[0] || null;
    }
    const path = target ? `/api/v1/runs/${target._id}/logs` : `/api/v1/system/logs/${r === 'roboracer' ? 'car' : r}`;
    const { text, note } = await tailLog(path, !!grep);
    const source = target ? `job ${target._id} (${robotOf(target)}, ${target.status})` : `the ${r} worker's shared output`;
    let out = text.split(/\r?\n/);
    if (out.length && out[out.length - 1] === '') out.pop();
    if (grep) {
      const re = new RegExp(grep, 'i');
      out = out.filter((l) => re.test(l));
    }
    const body = out.slice(-lines).join('\n') || '(no log lines)';
    return `[${source}${note ? `: ${note}` : ''}]\n${body}`;
  });
}
