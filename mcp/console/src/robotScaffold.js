// Renders the import-robot skill's templates (skills/import-robot/templates/)
// into a robot's manifest, worker plugin and compose overlay. Pure apart from
// writeScaffold, so the rendering is testable without the stack.

import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './docker.js';

export const TEMPLATE_DIR = path.join(REPO_ROOT, 'skills', 'import-robot', 'templates', 'mjlab');
export const PLUGIN_FILES = [
  '__init__.py', 'worker.py', 'launch.py', 'gyms.py', 'list_tasks.py', 'reward_design.py', 'experiment_design.py',
  'cfg_hook.py', 'evaluate.py', 'render_progress.py', 'lint_design.py', 'check_experiment_design.py', 'test_plugin.py',
];
const ID_RE = /^[a-z][a-z0-9_]{1,30}$/;
const MODULE_RE = /^[A-Za-z_][\w.]*$/;
const DEFAULT_LIBRARY = ['mjlab.envs.mdp.rewards'];

const pyTuple = (items) => (items.length ? `(${items.map((s) => JSON.stringify(s)).join(', ')}${items.length === 1 ? ',' : ''})` : '()');

/** Every value the templates use, from a scaffold_robot spec. Throws on a bad spec. */
export function templateValues(spec) {
  const id = String(spec.id || '');
  if (!ID_RE.test(id)) throw new Error(`id must be a lowercase Python identifier (2-31 characters), got "${id}"`);
  for (const k of ['display_name', 'morphology', 'task_pattern', 'default_task']) {
    if (!spec[k] || typeof spec[k] !== 'string') throw new Error(`${k} is required`);
  }
  let pattern;
  try {
    pattern = new RegExp(spec.task_pattern);
  } catch (e) {
    throw new Error(`task_pattern is not a valid regular expression: ${e.message}`);
  }
  if (/["\\]/.test(spec.task_pattern)) throw new Error('task_pattern can\'t contain quotes or backslashes (the manifest parser keeps it as plain text)');
  if (!pattern.test(spec.default_task)) throw new Error(`default_task "${spec.default_task}" doesn't match task_pattern ${spec.task_pattern}`);
  const register = (spec.register_modules || []).map(String);
  const library = [...new Set([...DEFAULT_LIBRARY, ...(spec.library_modules || []).map(String)])];
  for (const m of [...register, ...library]) if (!MODULE_RE.test(m)) throw new Error(`"${m}" is not a Python module name`);
  if (!spec.image && !spec.build) throw new Error('give image (an existing trainer image, e.g. beni_trainer) or build ({context, dockerfile})');
  const workdir = spec.workdir || `/${id}_rl`;
  if (!/^\/[\w/-]+$/.test(workdir)) throw new Error(`workdir must be an absolute container path, got "${workdir}"`);
  const shape = spec.deploy_shape;
  if (shape && !(Array.isArray(shape) && shape.length === 2 && shape.every((n) => Number.isInteger(n) && n > 0))) {
    throw new Error('deploy_shape must be [observations, actions]');
  }
  const camera = spec.camera || { distance: 2.5, elevation: -20 };
  const clean = (s) => String(s).replace(/["\r\n]/g, ' ').trim();
  return {
    id,
    ID: id.toUpperCase(),
    display_name: clean(spec.display_name),
    morphology: clean(spec.morphology),
    description: clean(spec.description || `${spec.display_name} (mjlab + rsl_rl PPO -> ONNX)`),
    badge_color: spec.badge_color || 'violet',
    task_pattern: spec.task_pattern,
    default_task: spec.default_task,
    recurrent: spec.recurrent ? 'true' : 'false',
    workdir,
    service: `${id.replace(/_/g, '-')}-trainer`,
    image: spec.image || `${id}_trainer`,
    build_block: spec.build
      ? `    build:\n      context: ${spec.build.context}\n      dockerfile: ${spec.build.dockerfile}\n`
      : '',
    register_csv: register.join(','),
    register_tuple: pyTuple(register),
    library_tuple: pyTuple(library),
    camera: `{"distance": ${Number(camera.distance)}, "elevation": ${Number(camera.elevation)}}`,
    deploy_shapes_block: shape ? `deploy_shapes:\n  "${spec.default_task}": [${shape[0]}, ${shape[1]}]\n` : '',
    deploy_shapes_py: shape ? `{${JSON.stringify(spec.default_task)}: (${shape[0]}, ${shape[1]})}` : '{}',
  };
}

export function render(text, values) {
  const out = text.replace(/\{\{(\w+)\}\}/g, (m, key) => {
    if (!(key in values)) throw new Error(`template placeholder {{${key}}} has no value`);
    return values[key];
  });
  return out;
}

/** Repo-relative path -> contents for every file the import writes. */
export function scaffoldFiles(spec, templateDir = TEMPLATE_DIR) {
  const values = templateValues(spec);
  const read = (...p) => fs.readFileSync(path.join(templateDir, ...p), 'utf8');
  const files = {
    [`robots/${values.id}/robot.yaml`]: render(read('robot.yaml'), values),
    [`compose/${values.id}.yml`]: render(read('compose.yml'), values),
  };
  for (const name of PLUGIN_FILES) files[`rl_agent/${values.id}/${name}`] = render(read('plugin', name), values);
  return files;
}

/** Write the files; refuses to replace existing ones unless overwrite. */
export function writeScaffold(files, { overwrite = false, root = REPO_ROOT } = {}) {
  const existing = Object.keys(files).filter((p) => fs.existsSync(path.join(root, p)));
  if (existing.length && !overwrite) {
    throw new Error(`these files already exist: ${existing.join(', ')}. Pass overwrite: true to replace them.`);
  }
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return { written: Object.keys(files), replaced: existing };
}
