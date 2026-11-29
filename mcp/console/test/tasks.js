// Offline checks for the author-task scaffolder. Needs no dashboard or Docker.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { modelFiles, taskFiles, taskValues, TASK_TEMPLATES } from '../src/taskScaffold.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-scaffold-'));
fs.mkdirSync(path.join(root, 'rl_agent', 'dog', 'tasks', 'assets', 'xml'), { recursive: true });
fs.writeFileSync(path.join(root, 'rl_agent', 'dog', 'tasks', 'assets', 'xml', 'dog.xml'), '<mujoco/>');

const DOG = {
  id: 'dog', display_name: 'Test Dog', task_name: 'Test-Dog', xml: 'xml/dog.xml', base_body: 'trunk',
  feet: { FR: 'FR_calf', FL: 'FL_calf', RR: 'RR_calf', RL: 'RL_calf' },
  thigh_bodies: ['FR_thigh', 'FL_thigh', 'RR_thigh', 'RL_thigh'],
  upper_joints: ['.*_hip_joint', '.*_thigh_joint'], lower_joints: ['.*_calf_joint'],
  effort_limit: { upper: 44.4, lower: 55.5 }, armature: { upper: 0.01, lower: 0.02 },
  default_pose: { '.*_thigh_joint': 0.8, '.*_calf_joint': -1.5 },
};

const { values, files } = taskFiles(DOG, { root });
assert.deepEqual(Object.keys(files).sort(), TASK_TEMPLATES.quadruped_velocity.map((f) => `rl_agent/dog/tasks/${f}`).sort());
for (const [name, text] of Object.entries(files)) assert.ok(!/\{\{\w+\}\}/.test(text), `${name} has an unfilled placeholder`);
assert.equal(values.register_module, 'dog.tasks');
assert.equal(values.task_pattern, '-Test-Dog$');
assert.ok(new RegExp(values.task_pattern).test(values.flat_task) && new RegExp(values.task_pattern).test(values.rough_task));
const init = files['rl_agent/dog/tasks/__init__.py'];
assert.match(init, /task_id="Mjlab-Velocity-Rough-Test-Dog"/);
assert.match(init, /task_id="Mjlab-Velocity-Flat-Test-Dog"/);
const consts = files['rl_agent/dog/tasks/constants.py'];
assert.match(consts, /^FEET = \{"FR": "FR_calf", "FL": "FL_calf", "RR": "RR_calf", "RL": "RL_calf"\}$/m);
assert.match(consts, /^THIGH_BODIES = \("FR_thigh", "FL_thigh", "RR_thigh", "RL_thigh"\)$/m);
assert.match(consts, /^LOWER_JOINTS = \("\.\*_calf_joint",\)$/m);
assert.match(consts, /^EFFORT_LIMIT = \{"upper": 44\.4, "lower": 55\.5\}$/m);
assert.match(consts, /^DEFAULT_POSE = \{"\.\*_thigh_joint": 0\.8, "\.\*_calf_joint": -1\.5\}$/m);
assert.match(consts, /"assets" \/ "xml\/dog\.xml"/);
assert.match(consts, /^NATURAL_HZ = 10$/m);
assert.match(taskFiles({ ...DOG, natural_hz: 14 }, { root }).files['rl_agent/dog/tasks/constants.py'], /^NATURAL_HZ = 14$/m);
assert.throws(() => taskValues({ ...DOG, natural_hz: 100 }, { root }), /natural_hz/);
assert.match(files['rl_agent/dog/tasks/rl_cfg.py'], /experiment_name="dog_velocity"/);

assert.throws(() => taskValues({ ...DOG, xml: 'xml/missing.xml' }, { root }), /fetch_robot_model/);
assert.throws(() => taskValues({ ...DOG, xml: '../../etc/x.xml' }, { root }), /inside rl_agent/);
assert.throws(() => taskValues({ ...DOG, task_name: 'test dog' }, { root }), /task_name/);
assert.throws(() => taskValues({ ...DOG, thigh_bodies: ['FR_thigh'] }, { root }), /one thigh body per foot/);
assert.throws(() => taskValues({ ...DOG, upper_joints: ['(bad'] }, { root }), /not a valid regex/);
assert.throws(() => taskValues({ ...DOG, effort_limit: { upper: 0, lower: 1 } }, { root }), /positive/);
assert.throws(() => taskValues({ ...DOG, template: 'biped' }, { root }), /template/);
assert.equal(values.default_task, 'Mjlab-Velocity-Flat-Test-Dog');
console.log('task scaffold: ok');

const noPlaceholders = (f) => {
  for (const [name, text] of Object.entries(f)) assert.ok(!/\{\{\w+\}\}/.test(text), `${name} has an unfilled placeholder`);
};

const GROUPS = [
  { joints: ['.*_hip_.*', 'waist'], effort_limit: 88, armature: 0.01 },
  { joints: ['.*_knee'], effort_limit: 139, armature: 0.02 },
];
const BOT = {
  id: 'dog', display_name: 'Test Bot', task_name: 'Test-Bot', template: 'humanoid_velocity', xml: 'xml/dog.xml',
  base_body: 'pelvis', torso_body: 'torso', feet: { left_foot: 'l_ankle', right_foot: 'r_ankle' },
  actuator_groups: GROUPS, default_pose: { '.*_knee': 0.3 }, pose_std_walking: { '.*_hip_.*': 0.3, '.*_knee': 0.35 },
};
const bot = taskFiles(BOT, { root });
noPlaceholders(bot.files);
assert.deepEqual(bot.values.tasks, ['Mjlab-Velocity-Rough-Test-Bot', 'Mjlab-Velocity-Flat-Test-Bot']);
const botConsts = bot.files['rl_agent/dog/tasks/constants.py'];
assert.match(botConsts, /^IMU_SITE = "imu"$/m);
assert.match(botConsts, /^FEET = \{"left_foot": "l_ankle", "right_foot": "r_ankle"\}$/m);
assert.match(botConsts, /\{"joints": \("\.\*_knee",\), "effort_limit": 139, "armature": 0\.02\},/);
assert.match(botConsts, /^BALANCE = "dynamic"$/m);
assert.throws(() => taskValues({ ...BOT, torso_body: undefined }, { root }), /torso_body/);
assert.throws(() => taskValues({ ...BOT, actuator_groups: [] }, { root }), /actuator_groups/);
assert.throws(() => taskValues({ ...BOT, actuator_groups: [{ joints: ['x'], effort_limit: 1, armature: 0 }] }, { root }), /armature/);
assert.throws(() => taskValues({ ...BOT, pose_std_walking: {} }, { root }), /pose_std_walking/);
console.log('humanoid scaffold: ok');

const ARM = {
  id: 'dog', display_name: 'Test Arm', task_name: 'Test-Arm', template: 'arm_reach', xml: 'xml/dog.xml',
  base_body: 'base', ee_site: 'tool', actuator_groups: GROUPS, default_pose: { joint2: 0.8 },
};
const arm = taskFiles(ARM, { root });
noPlaceholders(arm.files);
assert.deepEqual(arm.values.tasks, ['Mjlab-Reach-Test-Arm']);
assert.equal(arm.values.default_task, 'Mjlab-Reach-Test-Arm');
assert.match(arm.files['rl_agent/dog/tasks/__init__.py'], /task_id="Mjlab-Reach-Test-Arm"/);
const armConsts = arm.files['rl_agent/dog/tasks/constants.py'];
assert.match(armConsts, /^EE_BODY = None$/m);
assert.match(armConsts, /^REACH_HALF_EXTENT = \(0\.15, 0\.25, 0\.15\)$/m);
assert.match(taskFiles({ ...ARM, ee_body: 'link7', ee_offset: [0, 0, 0.05] }, { root }).files['rl_agent/dog/tasks/constants.py'],
  /^EE_BODY = "link7"\nEE_OFFSET = \(0, 0, 0\.05\)$/m);
assert.throws(() => taskValues({ ...ARM, ee_site: '' }, { root }), /ee_site/);
assert.throws(() => taskValues({ ...ARM, reach_half_extent: [0.1, 0.1] }, { root }), /reach_half_extent/);
fs.rmSync(root, { recursive: true, force: true });
console.log('arm scaffold: ok');

const tree = [
  { type: 'blob', path: 'data/dog/xml/dog.xml', size: 100 },
  { type: 'blob', path: 'data/dog/meshes/trunk.STL', size: 1000 },
  { type: 'blob', path: 'data/dog/urdf/dog.urdf', size: 100 },
  { type: 'blob', path: 'data/dog/dog.png', size: 2000000 },
  { type: 'blob', path: 'data/dog/meshes/skin.png', size: 10 },
  { type: 'tree', path: 'data/dog/meshes' },
  { type: 'blob', path: 'data/cat/cat.xml', size: 100 },
];
const picked = modelFiles(tree, 'data/dog/');
assert.deepEqual(picked.files.map((f) => f.rel), ['xml/dog.xml', 'meshes/trunk.STL', 'urdf/dog.urdf', 'meshes/skin.png']);
assert.equal(picked.total, 1210);
assert.throws(() => modelFiles(tree, 'data/bird'), /no model files/);
assert.throws(() => modelFiles(tree, 'data/dog', 500), /over the/);
console.log('model files: ok');
