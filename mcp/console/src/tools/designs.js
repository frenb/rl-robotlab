import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { get, list, post } from '../api.js';
import { REPO_ROOT, run } from '../docker.js';
import { pickTrainerContainer, runTaskCheck } from './tasks.js';
import { defineTool, resolveRow, compact, defined, truncate, robotArg, robotOf, ROBOTS, isMjlab } from '../util.js';

const META_KEYS = new Set(['_id', 'name', 'description', 'author', 'archived', 'version', 'created_at', 'updated_at', 'robot']);
const archivedFilter = (include) => (r) => include || !r.archived;
const robotFilter = (robot) => (r) => !robot || robotOf(r) === robot;
const fieldsArg = z.record(z.string(), z.any())
  .describe('Field overrides by name (see get_experiment_design_schema for the design\'s robot). A field left out uses the default.');
const taskArg = z.string().optional()
  .describe('microduck: mjlab task id to check the design against (its default reward terms). Without it only the library is checked.');

async function schemaFields(robot = 'roboracer') {
  const { fields, source } = await get('/get_experiment_design_schema', { robot });
  return { fields: fields.filter((f) => f.kind === 'field'), all: fields, source };
}

// Car designs define reward_standard / reward_success / reward_failure; duck
// designs edit the task's reward terms through a top-level TERMS dict.
const lintDesign = (code, robot, task) => post('/lint_reward_design', defined({ code, robot, task_id: task }));

/** Where an mjlab robot's design module lives (rl_agent/<dir>/reward_design.py), the
 * modules that register its tasks (read from its list_tasks.py) and its trainer image. */
export function designPlugin(robot, root = REPO_ROOT) {
  const dir = robot === 'microduck' ? 'duck' : robot;
  const listing = path.join(root, 'rl_agent', dir, 'list_tasks.py');
  if (!fs.existsSync(path.join(root, 'rl_agent', dir, 'reward_design.py')) || !fs.existsSync(listing)) {
    throw new Error(`rl_agent/${dir} has no reward_design.py and list_tasks.py; is ${robot} an imported mjlab robot?`);
  }
  const text = fs.readFileSync(listing, 'utf8');
  const tuple = text.match(/^REGISTER_MODULES\s*=\s*\(([^)]*)\)/m);
  const register = tuple
    ? [...tuple[1].matchAll(/["']([\w.]+)["']/g)].map((m) => m[1])
    : [...text.matchAll(/^import ([\w.]+)\s+# noqa: F401 - registers/gm)].map((m) => m[1]);
  return { dir, register, image: robot === 'microduck' ? 'duck_trainer' : 'beni_trainer' };
}

export function register(server) {
  // ---- reward designs ------------------------------------------------

  defineTool(server, 'list_reward_designs', {
    title: 'List reward designs',
    description: 'Reward Designs tab: designs without their code (get_reward_design has it). Each belongs to one robot: '
      + 'roboracer designs are Python reward functions, microduck designs edit the task\'s reward terms (TERMS dict).',
    readOnly: true,
    input: { robot: robotArg.optional().describe('Only this robot\'s designs.'), include_archived: z.boolean().optional() },
  }, async ({ robot, include_archived }) => (await list('/get_reward_designs'))
    .filter(archivedFilter(include_archived))
    .filter(robotFilter(robot))
    .map((r) => ({ _id: String(r._id), robot: robotOf(r), ...compact(r, ['name', 'version', 'archived', 'author', 'updated_at', 'spec_status']), description: truncate(r.description, 200) })));

  defineTool(server, 'get_reward_design', {
    title: 'Get reward design',
    description: 'One reward design including its Python code.',
    readOnly: true,
    input: { id: z.string().describe('Id or name.') },
  }, async ({ id }) => resolveRow(await list('/get_reward_designs'), id, 'reward design'));

  defineTool(server, 'lint_reward_design', {
    title: 'Lint reward design code',
    description: 'Reward Designs tab "Lint". roboracer: checks the code defines reward_standard / reward_success / '
      + 'reward_failure and avoids restricted imports; a pass does not guarantee it loads, the trainer compiles it at job '
      + 'start. microduck: runs the duck worker\'s own check of the TERMS dict and term_<name>() functions against the '
      + 'reward-function library and, with task, the task\'s default terms. Code with a top-level TERMS is linted as microduck.',
    readOnly: true,
    input: { code: z.string(), robot: robotArg.optional(), task: taskArg },
  }, async ({ code, robot, task }) => lintDesign(code, robot, task));

  defineTool(server, 'create_reward_design', {
    title: 'Create reward design',
    description: 'Reward Designs tab "New": save a reward design for one robot (microduck when robot is set so or the code has '
      + 'a top-level TERMS dict). Lints first and refuses code that fails, unless skip_lint.',
    input: {
      name: z.string(),
      code: z.string(),
      robot: robotArg.optional(),
      task: taskArg,
      description: z.string().optional(),
      author: z.string().optional(),
      skip_lint: z.boolean().optional(),
    },
  }, async ({ name, code, robot, task, description, author, skip_lint }) => {
    if (!skip_lint) {
      const lint = await lintDesign(code, robot, task);
      if (!lint.ok) throw new Error(`lint failed: ${lint.error}`);
    }
    const res = await post('/add_reward_design', defined({ name, code, description, author, robot }));
    return { created: String(res.insertedId), name };
  });

  defineTool(server, 'update_reward_design', {
    title: 'Update reward design',
    description: 'Reward Designs tab edit: change name, description or code (bumps version). Models keep the code they trained '
      + 'with. New code is linted first unless skip_lint.',
    input: {
      id: z.string(),
      name: z.string().optional(),
      description: z.string().optional(),
      code: z.string().optional(),
      task: taskArg,
      skip_lint: z.boolean().optional(),
    },
  }, async ({ id, name, description, code, task, skip_lint }) => {
    const row = resolveRow(await list('/get_reward_designs'), id, 'reward design');
    if (code !== undefined && !skip_lint) {
      const lint = await lintDesign(code, robotOf(row), task);
      if (!lint.ok) throw new Error(`lint failed: ${lint.error}`);
    }
    const res = await post('/update_reward_design', defined({ _id: String(row._id), name, description, code }));
    return { updated: String(row._id), matched: res.matchedCount, version: (row.version || 0) + 1 };
  });

  defineTool(server, 'check_reward_design', {
    title: 'Check a reward design in simulation',
    description: 'Step 5 of the design-reward skill: applies an mjlab robot\'s reward design (saved, by id or name, or '
      + 'unsaved code) to a task the way its worker does at job start, in a running trainer container (never '
      + 'OpenBeni\'s worker), and checks: the design applies (with its plan: the terms it drops, overrides and adds; '
      + 'edits: each touched term\'s weight before -> after and changed params; and the terms the task ends up with); '
      + 'zero and random actions keep observations, rewards and every reward term finite (each term\'s mean weighted '
      + 'per-step value under random actions is returned); custom term_ functions never raise; and with '
      + 'train_iterations, a short PPO run on the design keeps the mean reward finite (its trend is reported, not '
      + 'judged: run TERMS = {} the same way to compare). Uses the shared GPU briefly. ok is true when all pass.',
    readOnly: true,
    input: {
      robot: robotArg.refine((r) => isMjlab(r), { message: 'design checks are for mjlab robots' }),
      task: z.string().describe('mjlab task id, e.g. Beni-Jump-Flat (list_gyms has each robot\'s tasks).'),
      design: z.string().optional().describe('Saved design id or name.'),
      code: z.string().optional().describe('Unsaved design code (a TERMS dict); instead of design.'),
      train_iterations: z.number().int().min(0).max(300).optional().describe('Short PPO run length; 0 (default) skips it. 60 is enough to see the reward rise.'),
      train_envs: z.number().int().min(64).max(4096).optional().describe('Environments for the short run; default 1024.'),
    },
  }, async ({ robot, task, design, code, train_iterations = 0, train_envs = 1024 }) => {
    if (!design === !code) throw new Error('give exactly one of design (a saved id or name) or code');
    let doc = { name: 'unsaved', code };
    if (design) {
      const row = resolveRow(await list('/get_reward_designs'), design, 'reward design');
      if (robotOf(row) !== robot) throw new Error(`${row.name} is a ${robotOf(row)} design, not ${robot}`);
      doc = { name: row.name, code: row.code, version: row.version };
    }
    const { dir, register, image } = designPlugin(robot);
    const container = await pickTrainerContainer(robot === 'microduck' ? dir : robot, image);
    const local = path.join(os.tmpdir(), `reward_design_${Date.now()}.json`);
    const remote = `/tmp/${path.basename(local)}`;
    fs.writeFileSync(local, JSON.stringify(doc));
    try {
      await run('docker', ['cp', local, `${container}:${remote}`], { timeoutMs: 60000 });
    } finally {
      fs.rmSync(local, { force: true });
    }
    const result = await runTaskCheck(container, ['--register', ...register, '--task', task,
      '--reward-design', remote, '--design-plugin', `/python_ws/src/${dir}`,
      '--train-iterations', String(train_iterations), '--train-envs', String(train_envs)]);
    return { robot, design: doc.name, version: doc.version, container, ...result };
  });

  defineTool(server, 'set_reward_design_archived', {
    title: 'Archive / unarchive reward design',
    description: 'Archived designs are hidden from the New Job picker; models that used them still resolve them.',
    input: { id: z.string(), archived: z.boolean() },
  }, async ({ id, archived }) => {
    const row = resolveRow(await list('/get_reward_designs'), id, 'reward design');
    await post(archived ? '/archive_reward_design' : '/update_reward_design', { _id: String(row._id), archived });
    return { id: String(row._id), name: row.name, archived };
  });

  defineTool(server, 'get_reward_term_catalog', {
    title: 'mjlab reward-term library',
    description: 'The reward functions an mjlab robot\'s design can add as a term ("func": name), with their parameters, '
      + 'as its worker last published them. A task\'s default terms (what TERMS edits) are on its gym: get_gym.',
    readOnly: true,
    input: {
      robot: robotArg.refine((r) => isMjlab(r), { message: 'the library is for mjlab robots' }).optional().describe('Default microduck.'),
      brief: z.boolean().optional().describe('Names and parameters only, docs cut to 120 characters.'),
    },
  }, async ({ robot = 'microduck', brief }) => {
    const doc = await get('/get_reward_term_catalog', { robot });
    const fns = doc.functions || [];
    return { robot, count: fns.length, functions: brief ? fns.map((f) => ({ ...f, doc: truncate(f.doc, 120) })) : fns };
  });

  // ---- reward specs ----------------------------------------------------

  defineTool(server, 'list_reward_specs', {
    title: 'List reward specs',
    description: 'Reward Specs tab: each spec with its robots, compile status per robot (fresh / stale / missing), the '
      + 'latest compile\'s state and reward-test result, and what it was written from (source_task "robot:TASK" for a '
      + 'task\'s built-in reward, source_design for a converted hand-written design). Published specs appear as reward '
      + 'designs with ids "spec:<spec id>:<robot>".',
    readOnly: true,
    input: { robot: robotArg.optional().describe('Only specs for this robot.'), include_archived: z.boolean().optional() },
  }, async ({ robot, include_archived }) => (await get('/get_design_specs', { brief: 1 })).specs
    .filter(archivedFilter(include_archived))
    .filter((s) => !robot || s.robots.includes(robot)));

  defineTool(server, 'write_task_reward_spec', {
    title: 'Write reward spec for a task\'s reward',
    description: 'SMART-E writes a reward spec describing an mjlab task\'s built-in reward (microduck, openbeni), compiles '
      + 'it with the robot\'s template into a design listing every task term (EXACT = True), runs the 100-step reward test '
      + 'against the task\'s own reward, and publishes it when the test passes (publish=false leaves it pending on the '
      + 'Reward Specs tab). Takes 2-5 minutes and a few LLM calls; returns a write_id at once, then poll '
      + 'get_task_reward_spec_write. Task ids are on the robot\'s gyms (list_gyms). A task that already has a spec reuses '
      + 'it unless redo.',
    input: {
      robot: robotArg.refine((r) => isMjlab(r), { message: 'specs are for mjlab robots' }),
      task: z.string().describe('mjlab task id, e.g. Mjlab-StandUp-Flat-MicroDuck or Beni-Jump-Flat.'),
      redo: z.boolean().optional().describe('Rewrite and recompile an existing spec for this task.'),
      publish: z.boolean().optional().describe('Default true: publish when the reward test passes.'),
    },
  }, async ({ robot, task, redo, publish }) => post('/write_task_reward_spec', defined({ robot, task_id: task, redo, publish })));

  defineTool(server, 'get_task_reward_spec_write', {
    title: 'Spec write progress',
    description: 'Progress of write_task_reward_spec: status (queued / running / done / error), its log, and when done '
      + 'the spec id, whether it was published, the static term comparison and the reward test result. Without id, the '
      + 'most recent writes.',
    readOnly: true,
    input: { id: z.string().optional().describe('write_id from write_task_reward_spec.') },
  }, async ({ id }) => (id ? get('/get_spec_writes', { id }) : (await get('/get_spec_writes', { limit: 10 })).writes
    .map((w) => ({ _id: String(w._id), ...compact(w, ['robot', 'task_id', 'status', 'spec_id', 'error', 'created_at', 'finished_at']),
      published: w.result ? w.result.published : null }))));

  // ---- experiment designs ----------------------------------------------

  defineTool(server, 'get_experiment_design_schema', {
    title: 'Experiment design schema',
    description: 'Every experiment-design field for a robot, with type, default, range and meaning. roboracer: SAC, demos, '
      + 'curriculum and network settings; source is "trainer" when the running trainer published it, "fallback" for the '
      + 'dashboard\'s built-in copy. microduck: PPO, network and environment settings the duck worker publishes.',
    readOnly: true,
    input: {
      robot: robotArg.optional().describe('Default roboracer.'),
      brief: z.boolean().optional().describe('Truncate each field\'s doc to 160 characters.'),
    },
  }, async ({ robot = 'roboracer', brief }) => {
    const { all, source } = await schemaFields(robot);
    return {
      robot,
      source,
      fields: all.map((f) => (f.kind === 'section'
        ? { section: f.label }
        : { ...compact(f, ['name', 'type', 'default', 'min', 'max', 'paper_ref']), doc: brief ? truncate(f.doc, 160) : f.doc })),
    };
  });

  defineTool(server, 'list_experiment_designs', {
    title: 'List experiment designs',
    description: 'Experiment Designs tab: each design with the fields it sets (everything else is the trainer\'s or, for the '
      + 'microduck, the task\'s default). Each design belongs to one robot.',
    readOnly: true,
    input: { robot: robotArg.optional().describe('Only this robot\'s designs.'), include_archived: z.boolean().optional() },
  }, async ({ robot, include_archived }) => (await list('/get_experiment_designs'))
    .filter(archivedFilter(include_archived))
    .filter(robotFilter(robot))
    .map((r) => ({
      _id: String(r._id),
      robot: robotOf(r),
      ...compact(r, ['name', 'version', 'archived', 'author']),
      description: truncate(r.description, 200),
      fields: Object.fromEntries(Object.entries(r).filter(([k, v]) => !META_KEYS.has(k) && v !== null)),
    })));

  defineTool(server, 'get_experiment_design', {
    title: 'Get experiment design',
    description: 'One experiment design document.',
    readOnly: true,
    input: { id: z.string().describe('Id or name.') },
  }, async ({ id }) => resolveRow(await list('/get_experiment_designs'), id, 'experiment design'));

  defineTool(server, 'create_experiment_design', {
    title: 'Create experiment design',
    description: 'Experiment Designs tab "New", for one robot (fields come from get_experiment_design_schema for that robot). '
      + 'Unknown field names are rejected rather than silently dropped.',
    input: {
      name: z.string(),
      robot: robotArg.optional().describe('Default roboracer.'),
      description: z.string().optional(),
      author: z.string().optional(),
      fields: fieldsArg.optional(),
    },
  }, async ({ name, robot, description, author, fields }) => {
    const res = await post('/add_experiment_design', defined({ name, robot, description, author, fields: fields || {} }));
    return { created: String(res.insertedId), name };
  });

  defineTool(server, 'update_experiment_design', {
    title: 'Update experiment design',
    description: 'Experiment Designs tab edit: rename, redescribe, or set fields (bumps version), checked against the design\'s '
      + 'own robot\'s schema. Set a field to null to return it to the default.',
    input: { id: z.string(), name: z.string().optional(), description: z.string().optional(), fields: fieldsArg.optional() },
  }, async ({ id, name, description, fields }) => {
    const row = resolveRow(await list('/get_experiment_designs'), id, 'experiment design');
    const res = await post('/update_experiment_design', defined({ _id: String(row._id), name, description, fields }));
    return { updated: String(row._id), matched: res.matchedCount, version: (row.version || 0) + 1 };
  });

  defineTool(server, 'set_experiment_design_archived', {
    title: 'Archive / unarchive experiment design',
    description: 'Archived designs are hidden from the New Job picker; models that used them still resolve them.',
    input: { id: z.string(), archived: z.boolean() },
  }, async ({ id, archived }) => {
    const row = resolveRow(await list('/get_experiment_designs'), id, 'experiment design');
    await post(archived ? '/archive_experiment_design' : '/update_experiment_design', { _id: String(row._id), archived });
    return { id: String(row._id), name: row.name, archived };
  });
}
