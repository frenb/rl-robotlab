// Offline check: the server starts and registers its tools. Needs no dashboard.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(here, '..', 'src', 'index.js')],
  env: { ...process.env },
});
const client = new Client({ name: 'tools-check', version: '0.0.0' });
await client.connect(transport);
const { tools } = await client.listTools();
await client.close();

const names = new Set(tools.map((t) => t.name));
const required = ['list_jobs', 'create_job', 'get_weakness_map', 'get_difficult_sections',
  'suggest_start_gates', 'list_models', 'lint_reward_design', 'list_proposals', 'get_unity_clients', 'set_unity_clients', 'set_unity_headless', 'rebuild_gym_inplace', 'get_gym', 'get_reward_term_catalog',
  'list_reward_specs', 'write_task_reward_spec', 'get_task_reward_spec_write',
  'scaffold_robot', 'check_robot', 'start_robot_smoke', 'start_robot_worker', 'run_robot_tests',
  'list_services', 'tail_service_log', 'restart_services', 'run_car_tests', 'build_dashboard', 'set_lab_auth'];
const missing = required.filter((n) => !names.has(n));
const undocumented = tools.filter((t) => !t.description).map((t) => t.name);

console.log(`${tools.length} tools registered`);
if (missing.length || undocumented.length) {
  if (missing.length) console.error(`missing: ${missing.join(', ')}`);
  if (undocumented.length) console.error(`no description: ${undocumented.join(', ')}`);
  process.exit(1);
}

{
  const { spreadPick, frameTimes } = await import('../src/tools/media.js');
  const assert = (await import('node:assert/strict')).default;
  assert.deepEqual(spreadPick([0, 100, 200, 300, 400], 3), [0, 200, 400]);
  assert.deepEqual(spreadPick([0, 100], 4), [0, 100]);
  assert.deepEqual(frameTimes(10, 4), [1.25, 3.75, 6.25, 8.75]);
  assert.deepEqual(frameTimes(0, 4), [0]);
  console.log('media helpers: ok');
}

{
  const { agentRestartCommand, restartBlocks, serviceRobots, stackCompose, carTestTarget } = await import('../src/tools/services.js');
  const assert = (await import('node:assert/strict')).default;
  const jobs = [{ _id: 'j1', robot: 'qmini', status: 'IN_PROGRESS' }, { _id: 'j2', status: 'IN_PROGRESS' }, { _id: 'j3', robot: 'go1', status: 'DONE' }];
  const map = { 'qmini-trainer': 'qmini', 'go1-trainer': 'go1' };
  const blocks = restartBlocks(['curriculum-runner', 'mongo', 'qmini-trainer', 'go1-trainer', 'ros-server-1'], jobs, map);
  assert.deepEqual(Object.keys(blocks).sort(), ['mongo', 'qmini-trainer', 'ros-server-1']);
  assert.match(blocks['qmini-trainer'], /job j1/);
  assert.match(blocks['ros-server-1'], /job j2 \(roboracer\)/);
  assert.equal(agentRestartCommand('rl-roboracer'), 'docker compose -p rl-roboracer restart agent');
  assert.equal(agentRestartCommand(''), 'docker compose -p rl-robotlab restart agent');
  assert.ok(restartBlocks(['agent'], [], {}).agent.endsWith(`${agentRestartCommand()}.`));
  assert.deepEqual(serviceRobots({ services: {
    'duck-trainer': { environment: { ROBOT_TYPE: 'microduck', DATABASE_NAME: 'robotaxi' } },
    'qmini-trainer': { environment: ['ROBOT_TYPE=qmini'] },
    'curriculum-runner': { environment: { DATABASE_NAME: 'robotaxi' } },
  } }), { 'duck-trainer': 'microduck', 'qmini-trainer': 'qmini' });
  const compose = stackCompose();
  assert.deepEqual(compose.slice(0, 3), ['compose', '-f', 'docker-compose.yml']);
  assert.ok(compose.includes('compose/scale.yml'));
  assert.equal(carTestTarget('test_car_clips.py'), '/python_ws/src/test_car_clips.py');
  assert.equal(carTestTarget('rl_agent/test_car_clips.py'), '/python_ws/src/test_car_clips.py');
  assert.equal(carTestTarget('test_*.py'), '/python_ws/src/test_*.py');
  assert.throws(() => carTestTarget('../etc/passwd'), /unsafe/);
  console.log('services helpers: ok');
}

{
  const assert = (await import('node:assert/strict')).default;
  const { readDashboardAuthEnabled, writeEnvAssignment } = await import('../src/tools/auth.js');
  const written = writeEnvAssignment('AUTH_ENABLED=1\n', 'DASHBOARD_AUTH_ENABLED', '1');
  assert.match(written, /^AUTH_ENABLED=1$/m);
  assert.equal(readDashboardAuthEnabled(written), true);
  assert.equal(readDashboardAuthEnabled(writeEnvAssignment(written, 'DASHBOARD_AUTH_ENABLED', '0')), false);
  console.log('dashboard auth flag: ok');
}
