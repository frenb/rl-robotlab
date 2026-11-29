// Renders the author-task skill's templates (skills/author-task/templates/)
// into a robot's mjlab task package, rl_agent/<id>/tasks/. Pure apart from the
// asset check, so the rendering is testable without the stack.

import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './docker.js';
import { render } from './robotScaffold.js';

export const TASK_TEMPLATE_DIR = path.join(REPO_ROOT, 'skills', 'author-task', 'templates');
const PACKAGE = ['__init__.py', 'constants.py', 'env_cfgs.py', 'rl_cfg.py'];
export const TASK_TEMPLATES = { quadruped_velocity: PACKAGE, humanoid_velocity: PACKAGE, arm_reach: PACKAGE };
const ID_RE = /^[a-z][a-z0-9_]{1,30}$/;
const TASK_NAME_RE = /^[A-Z][A-Za-z0-9]*(-[A-Za-z0-9]+)*$/;
const NAME_RE = /^[A-Za-z_][\w.-]*$/;

const pyStr = (s) => JSON.stringify(String(s));
const pyTuple = (items) => `(${items.map(pyStr).join(', ')}${items.length === 1 ? ',' : ''})`;
const pyDict = (obj, val) => `{${Object.entries(obj).map(([k, v]) => `${pyStr(k)}: ${val(v)}`).join(', ')}}`;

export const assetsDir = (id, root = REPO_ROOT) => path.join(root, 'rl_agent', id, 'tasks', 'assets');

function regexList(name, list) {
  if (!Array.isArray(list) || !list.length) throw new Error(`${name} needs at least one joint-name regex`);
  for (const r of list) {
    try { new RegExp(r); } catch (e) { throw new Error(`${name}: "${r}" is not a valid regex: ${e.message}`); }
  }
  return list.map(String);
}

function positive(name, v) {
  if (!(typeof v === 'number' && v > 0)) throw new Error(`${name} must be a positive number`);
  return v;
}

/** Every value the templates use, from a scaffold_task spec. Throws on a bad spec. */
export function taskValues(spec, { root = REPO_ROOT, checkAssets = true } = {}) {
  const id = String(spec.id || '');
  if (!ID_RE.test(id)) throw new Error(`id must be a lowercase Python identifier (2-31 characters), got "${id}"`);
  const template = spec.template || 'quadruped_velocity';
  if (!TASK_TEMPLATES[template]) throw new Error(`template must be one of ${Object.keys(TASK_TEMPLATES).join(', ')}`);
  if (!TASK_NAME_RE.test(spec.task_name || '')) {
    throw new Error(`task_name must be dash-separated words starting with a capital, e.g. "Unitree-Aliengo"; got "${spec.task_name}"`);
  }
  if (!spec.display_name) throw new Error('display_name is required');
  const xml = String(spec.xml || '').replace(/\\/g, '/');
  if (!/\.(xml|urdf)$/i.test(xml) || xml.startsWith('/') || xml.includes('..')) {
    throw new Error('xml must be the model file\'s path inside rl_agent/<id>/tasks/assets, e.g. "xml/aliengo.xml" or "Qmini.urdf"');
  }
  if (checkAssets && !fs.existsSync(path.join(assetsDir(id, root), xml))) {
    throw new Error(`rl_agent/${id}/tasks/assets/${xml} doesn't exist; fetch the model first (fetch_robot_model)`);
  }
  if (!NAME_RE.test(spec.base_body || '')) throw new Error('base_body must be a body name');
  const pose = spec.default_pose || {};
  if (!Object.keys(pose).length || !Object.values(pose).every((v) => typeof v === 'number')) {
    throw new Error('default_pose must map joint-name regexes to angles in radians');
  }
  const hz = spec.natural_hz ?? 10;
  if (!(typeof hz === 'number' && hz >= 5 && hz <= 30)) throw new Error('natural_hz must be between 5 and 30');
  const name = String(spec.task_name);
  const common = {
    id,
    template,
    display_name: String(spec.display_name).replace(/["\r\n]/g, ' ').trim(),
    xml,
    base_body: spec.base_body,
    natural_hz: String(hz),
    // JS String(0) is "0"; Python needs 0.0 so torch doesn't build Long joint_pos.
    default_pose: pyDict(pose, (v) => Number.isInteger(v) ? `${v}.0` : String(v)),
    task_pattern: `-${name}$`,
    register_module: `${id}.tasks`,
  };
  const values = { ...common, ...TEMPLATE_VALUES[template](spec, name) };
  values.tasks = values.reach_task ? [values.reach_task] : [values.rough_task, values.flat_task];
  values.default_task = values.reach_task || values.flat_task;
  return values;
}

function feetOf(spec, minFeet, what) {
  const feet = spec.feet || {};
  if (Object.keys(feet).length < minFeet) throw new Error(`feet must map each foot name to ${what}`);
  for (const [foot, body] of Object.entries(feet)) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(foot) || !NAME_RE.test(body)) throw new Error(`bad foot entry ${foot}: ${body}`);
  }
  return feet;
}

/** [{joints, effort_limit, armature}] -> a Python list of dicts. */
function actuatorGroups(groups) {
  if (!Array.isArray(groups) || !groups.length) {
    throw new Error('actuator_groups must list motor groups: [{joints: [regex, ...], effort_limit, armature}, ...]');
  }
  return `[\n${groups.map((g, i) => {
    const joints = pyTuple(regexList(`actuator_groups[${i}].joints`, g.joints));
    const effort = positive(`actuator_groups[${i}].effort_limit`, g.effort_limit);
    const armature = positive(`actuator_groups[${i}].armature`, g.armature);
    return `    {"joints": ${joints}, "effort_limit": ${effort}, "armature": ${armature}},`;
  }).join('\n')}\n]`;
}

function stdMap(name, obj) {
  if (!obj || !Object.keys(obj).length) throw new Error(`${name} must map joint-name regexes to tolerances in radians`);
  regexList(name, Object.keys(obj));
  for (const [k, v] of Object.entries(obj)) positive(`${name}["${k}"]`, v);
  return pyDict(obj, String);
}

const velocityTasks = (name) => ({
  rough_task: `Mjlab-Velocity-Rough-${name}`,
  flat_task: `Mjlab-Velocity-Flat-${name}`,
});

const TEMPLATE_VALUES = {
  quadruped_velocity(spec, name) {
    const feet = feetOf(spec, 2, 'the body holding its contact sphere, e.g. {"FR": "FR_calf", ...}');
    const thighs = (spec.thigh_bodies || []).map(String);
    if (thighs.length !== Object.keys(feet).length || !thighs.every((b) => NAME_RE.test(b))) {
      throw new Error('thigh_bodies must name one thigh body per foot');
    }
    const effort = spec.effort_limit || {};
    const armature = spec.armature || {};
    return {
      feet: pyDict(feet, pyStr),
      thigh_bodies: pyTuple(thighs),
      upper_joints: pyTuple(regexList('upper_joints', spec.upper_joints)),
      lower_joints: pyTuple(regexList('lower_joints', spec.lower_joints)),
      upper_effort: positive('effort_limit.upper', effort.upper),
      lower_effort: positive('effort_limit.lower', effort.lower),
      upper_armature: positive('armature.upper', armature.upper),
      lower_armature: positive('armature.lower', armature.lower),
      ...velocityTasks(name),
    };
  },
  humanoid_velocity(spec, name) {
    const feet = feetOf(spec, 2, 'its foot body, e.g. {"left_foot": "left_ankle_roll_link", "right_foot": ...}');
    if (!NAME_RE.test(spec.torso_body || '')) throw new Error('torso_body must be a body name (the upper body kept upright)');
    const imu = spec.imu_site || 'imu';
    if (!NAME_RE.test(imu)) throw new Error('imu_site must be a site name');
    return {
      feet: pyDict(feet, pyStr),
      torso_body: spec.torso_body,
      imu_site: imu,
      actuator_groups: actuatorGroups(spec.actuator_groups),
      pose_std_walking: stdMap('pose_std_walking', spec.pose_std_walking),
      ...velocityTasks(name),
    };
  },
  arm_reach(spec, name) {
    if (!NAME_RE.test(spec.ee_site || '')) throw new Error('ee_site must name the end-effector site (added to ee_body if missing)');
    if (spec.ee_body != null && !NAME_RE.test(spec.ee_body)) throw new Error('ee_body must be a body name');
    const offset = spec.ee_offset ?? [0, 0, 0];
    const half = spec.reach_half_extent ?? [0.15, 0.25, 0.15];
    const triple = (k, v, check) => {
      if (!Array.isArray(v) || v.length !== 3 || !v.every(check)) throw new Error(`${k} must be three numbers`);
      return `(${v.join(', ')})`;
    };
    return {
      ee_site: spec.ee_site,
      ee_body: spec.ee_body ? pyStr(spec.ee_body) : 'None',
      ee_offset: triple('ee_offset', offset, (x) => typeof x === 'number'),
      reach_half_extent: triple('reach_half_extent', half, (x) => typeof x === 'number' && x >= 0 && x <= 1),
      actuator_groups: actuatorGroups(spec.actuator_groups),
      reach_task: `Mjlab-Reach-${name}`,
    };
  },
};

/** Repo-relative path -> contents for the task package. */
export function taskFiles(spec, opts = {}) {
  const values = taskValues(spec, opts);
  const dir = path.join(opts.templateDir || TASK_TEMPLATE_DIR, values.template);
  const files = {};
  for (const name of TASK_TEMPLATES[values.template]) {
    files[`rl_agent/${values.id}/tasks/${name}`] = render(fs.readFileSync(path.join(dir, name), 'utf8'), values);
  }
  return { values, files };
}

const MODEL_EXT = /\.(xml|urdf|stl|obj|msh|png|jpg|jpeg)$/i;
const IMAGE_EXT = /\.(png|jpg|jpeg)$/i;

/** Which files of a GitHub tree listing make up the model under folder (meshes, textures, XML), and where each goes. */
export function modelFiles(tree, folder, maxBytes = 60 * 1024 * 1024) {
  const prefix = folder.replace(/\/+$/, '') + '/';
  const picked = tree.filter((t) => t.type === 'blob' && t.path.startsWith(prefix) && MODEL_EXT.test(t.path))
    .map((t) => ({ path: t.path, size: t.size || 0, rel: t.path.slice(prefix.length) }))
    // Images beside the XML are previews (Menagerie's robot.png); textures sit in subfolders.
    .filter((f) => f.rel.includes('/') || !IMAGE_EXT.test(f.rel));
  const total = picked.reduce((n, f) => n + f.size, 0);
  if (!picked.length) {
    const xmlDirs = [...new Set(tree.filter((t) => t.type === 'blob' && /\.xml$/i.test(t.path))
      .map((t) => t.path.split('/').slice(0, -1).join('/') || '.'))].slice(0, 15);
    throw new Error(`no model files (.xml/.urdf, meshes, textures) under ${folder}`
      + (xmlDirs.length ? `; folders with XML files in this repository: ${xmlDirs.join(', ')}` : '; the repository has no XML files'));
  }
  if (total > maxBytes) throw new Error(`the model files under ${folder} total ${(total / 1e6).toFixed(1)} MB, over the ${maxBytes / 1e6} MB limit`);
  return { files: picked, total };
}
