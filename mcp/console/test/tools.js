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
  'suggest_start_gates', 'list_models', 'lint_reward_design', 'list_proposals', 'get_unity_clients', 'set_unity_clients', 'get_gym', 'get_reward_term_catalog',
  'list_reward_specs', 'write_task_reward_spec', 'get_task_reward_spec_write',
  'scaffold_robot', 'check_robot', 'start_robot_smoke', 'start_robot_worker', 'run_robot_tests'];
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
