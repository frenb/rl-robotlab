// Offline checks for the import-robot scaffolder and smoke-test checks. Needs no dashboard.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PLUGIN_FILES, scaffoldFiles, templateValues, writeScaffold } from '../src/robotScaffold.js';
import { pytestSummary, robotService, smokeChecks } from '../src/tools/robots.js';

const GO1 = {
  id: 'go1_test', display_name: 'Unitree Go1', morphology: 'quadruped',
  task_pattern: '-Unitree-Go1$', default_task: 'Mjlab-Velocity-Flat-Unitree-Go1',
  image: 'beni_trainer', library_modules: ['mjlab.tasks.velocity.mdp.rewards'],
};

const files = scaffoldFiles(GO1);
assert.deepEqual(Object.keys(files).sort(), [
  'compose/go1_test.yml', 'robots/go1_test/robot.yaml', ...PLUGIN_FILES.map((f) => `rl_agent/go1_test/${f}`),
].sort());
for (const [name, text] of Object.entries(files)) assert.ok(!/\{\{\w+\}\}/.test(text), `${name} has an unfilled placeholder`);
assert.match(files['robots/go1_test/robot.yaml'], /^id: go1_test$/m);
assert.match(files['robots/go1_test/robot.yaml'], /^default_task: Mjlab-Velocity-Flat-Unitree-Go1$/m);
assert.doesNotMatch(files['robots/go1_test/robot.yaml'], /deploy_shapes/);
assert.match(files['compose/go1_test.yml'], /^ {2}go1-test-trainer:$/m);
assert.match(files['compose/go1_test.yml'], /image: \$\{IMAGE_PREFIX:-\}beni_trainer:latest/);
assert.match(files['compose/go1_test.yml'], /source: \.\.\/saved_models\/go1_test\n {8}target: \/go1_test_rl\/logs/);
assert.match(files['rl_agent/go1_test/reward_design.py'], /LIBRARY_MODULES = \("mjlab\.envs\.mdp\.rewards", "mjlab\.tasks\.velocity\.mdp\.rewards"\)/);
assert.match(files['rl_agent/go1_test/worker.py'], /register_modules=\(\),/);
assert.match(files['rl_agent/go1_test/worker.py'], /DEPLOY_SHAPE = \{\}/);

const shaped = scaffoldFiles({ ...GO1, deploy_shape: [48, 12], register_modules: ['go1_rl'], build: { context: './third_party/go1', dockerfile: 'Dockerfile' } });
assert.match(shaped['robots/go1_test/robot.yaml'], /deploy_shapes:\n {2}"Mjlab-Velocity-Flat-Unitree-Go1": \[48, 12\]/);
assert.match(shaped['rl_agent/go1_test/worker.py'], /register_modules=\("go1_rl",\),/);
assert.match(shaped['compose/go1_test.yml'], /build:\n {6}context: \.\/third_party\/go1/);

assert.throws(() => templateValues({ ...GO1, id: 'Go1' }), /lowercase/);
assert.throws(() => templateValues({ ...GO1, default_task: 'Mjlab-Velocity-Flat-Unitree-G1' }), /doesn't match/);
assert.throws(() => templateValues({ ...GO1, image: undefined }), /image/);
assert.throws(() => templateValues({ ...GO1, register_modules: ['bad module'] }), /module/);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scaffold-'));
assert.equal(writeScaffold(files, { root }).written.length, Object.keys(files).length);
assert.throws(() => writeScaffold(files, { root }), /already exist/);
assert.equal(writeScaffold(files, { root, overwrite: true }).replaced.length, Object.keys(files).length);
fs.rmSync(root, { recursive: true, force: true });
console.log('scaffold: ok');

const done = { _id: 'j1', status: 'DONE', onnx_location: '/go1_rl/logs/x/policy_29.onnx', videos: [] };
const results = smokeChecks(done, { obs_dim: 48, act_dim: 12 });
assert.deepEqual(results.map((c) => [c.name, c.ok]), [
  ['smoke: training finished', true], ['smoke: ONNX exported', true],
  ['smoke: export validated', true], ['smoke: clips recorded', false],
]);
assert.equal(smokeChecks({ ...done, status: 'FAILED', error: 'boom' }, null)[0].detail, 'job j1 is FAILED: boom');
console.log('smoke checks: ok');

assert.deepEqual(robotService('go1'), {
  overlay: path.join('compose', 'go1.yml'), service: 'go1-trainer',
  compose: ['compose', '-f', 'docker-compose.yml', '-f', 'compose/scale.yml', '-f', path.join('compose', 'go1.yml')],
});
assert.throws(() => robotService('no_such_robot'), /scaffold the robot first/);
assert.deepEqual(pytestSummary('....\n8 passed in 3.21s\n'), { summary: '8 passed in 3.21s', passed: true });
assert.deepEqual(pytestSummary('..F\n=== 1 failed, 2 passed in 1.0s ===\n'), { summary: '1 failed, 2 passed in 1.0s', passed: false });
assert.equal(pytestSummary('no tests ran in 0.01s').passed, false);
console.log('worker and test helpers: ok');
