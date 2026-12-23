const test = require('node:test');
const assert = require('node:assert');
const { ObjectId } = require('mongodb');
const { portable, localPathsIn, leftOut, GYMS_ROOT } = require('../tools/lab_snapshot');

const exe = 'robotaxi gym level 1.exe';
const mine = `C:\\Users\\someone\\LATEST\\UnityBinary\\wCourseJetRacer2026.09.28-v49\\${exe}`;

test('gym paths move under the per-user gyms folder and active gyms are shipped', () => {
  const ship = new Map();
  const id = new ObjectId();
  const gym = portable('gyms', { _id: id, name: 'v49', file_path: `"${mine}"`, robot: 'roboracer' }, ship);
  assert.strictEqual(gym.file_path, `${GYMS_ROOT}\\wCourseJetRacer2026.09.28-v49\\${exe}`);
  assert.strictEqual(gym._id, id);
  assert.deepStrictEqual(Array.from(ship.entries()), [
    ['wCourseJetRacer2026.09.28-v49', { source: 'C:\\Users\\someone\\LATEST\\UnityBinary\\wCourseJetRacer2026.09.28-v49', robot: 'roboracer' }],
  ]);
  assert.deepStrictEqual(localPathsIn('gyms', gym), []);
});

test('archived gyms and jobs are rewritten but not shipped; location_windows is dropped', () => {
  const ship = new Map();
  portable('gyms', { _id: 1, file_path: mine, archived: true }, ship);
  const job = portable('jobs', {
    _id: 2, gym_file_path: mine, gym_path: mine.replace(/\\/g, '/'), location_windows: 'C:/x/saved_models/robotaxi/1', when: new Date(0),
  }, ship);
  assert.strictEqual(ship.size, 0);
  assert.strictEqual(job.gym_file_path, `${GYMS_ROOT}\\wCourseJetRacer2026.09.28-v49\\${exe}`);
  assert.strictEqual(job.gym_path, job.gym_file_path);
  assert.ok(!('location_windows' in job));
  assert.ok(job.when instanceof Date);
});

test('two active gyms with different builds of one folder name are refused', () => {
  const ship = new Map();
  portable('gyms', { _id: 1, file_path: mine }, ship);
  assert.throws(() => portable('gyms', { _id: 2, file_path: `D:\\other\\wCourseJetRacer2026.09.28-v49\\${exe}` }, ship), /rename one folder/);
});

test('a left-out job takes its models and their leaderboard scores with it', () => {
  const job = new ObjectId();
  const model = new ObjectId();
  const skipJobs = new Set([String(job)]);
  const skipModels = new Set();
  assert.strictEqual(leftOut('jobs', { _id: job, name: 'import-robot smoke test' }, skipJobs, skipModels), true);
  assert.strictEqual(leftOut('models', { _id: model, job_id: String(job) }, skipJobs, skipModels), true);
  assert.deepStrictEqual(Array.from(skipModels), [String(model)]);
  assert.strictEqual(leftOut('leaderboard_scores', { _id: 1, model_id: model }, skipJobs, skipModels), true);
  assert.strictEqual(leftOut('leaderboard_scores', { _id: 2, model_id: new ObjectId() }, skipJobs, skipModels), false);
  assert.strictEqual(leftOut('models', { _id: new ObjectId(), job_id: String(new ObjectId()) }, skipJobs, skipModels), false);
});

test('smoke fixtures are left out by name, designs that only cite a smoke test are kept', () => {
  const none = () => [new Set(), new Set()];
  assert.strictEqual(leftOut('gyms', { _id: 1, name: 'mcp-smoke-gym' }, ...none()), true);
  assert.strictEqual(leftOut('reward_designs', { _id: 2, name: 'mcp-smoke-reward' }, ...none()), true);
  assert.strictEqual(leftOut('experiment_designs', { _id: 3, name: 'AWAC W-course teacher smoke' }, ...none()), true);
  assert.strictEqual(leftOut('demos', { _id: 4, description: 'mcp-smoke-demo' }, ...none()), true);
  assert.strictEqual(leftOut('reward_designs', {
    _id: 5, name: 'go1-clearer-gait', description: 'Evidence: smoke-test clips (job 6b04f588) show shuffling',
  }, ...none()), false);
  assert.strictEqual(leftOut('gyms', { _id: 6, name: 'smokeless-track' }, ...none()), false);
});

test('any other local path is reported, URLs are not', () => {
  const hits = localPathsIn('reward_designs', {
    _id: 3, notes: 'see C:\\Users\\someone\\notes.txt', url: 'http://localhost/x', unc: '\\\\host\\share\\f', ok: GYMS_ROOT,
  });
  assert.strictEqual(hits.length, 2);
});
