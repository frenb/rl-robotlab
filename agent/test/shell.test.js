import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { config } from '../src/config.js';
import { checkCommand, runHostCommand, shell } from '../src/shell.js';
import { previewChange } from '../src/workspace.js';

const backlog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-')), 'tool-backlog.md');
config.toolBacklog = backlog;
after(() => fs.rmSync(path.dirname(backlog), { recursive: true, force: true }));

const WHY = 'list_services and tail_service_log do not show this; no console tool runs it';

test('run_command is listed as destructive, always asks, and checks its reason first', async () => {
  const tools = await shell.listTools();
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'run_command');
  assert.equal(tools[0].annotations.readOnlyHint, false);
  assert.equal(tools[0].annotations.destructiveHint, true);
  assert.equal(tools[0].alwaysAsk, true);
  assert.deepEqual(tools[0].inputSchema.required, ['command', 'why_no_tool']);
  assert.equal(tools[0].check, checkCommand);
  assert.equal(previewChange('run_command', { command: 'echo hi' }), null);
});

test('a command without a reason is refused before it runs', async () => {
  assert.match(checkCommand({ command: 'docker ps' }), /last resort/);
  assert.match(checkCommand({ command: 'docker ps', why_no_tool: 'none' }), /why_no_tool/);
  assert.equal(checkCommand({ command: 'docker ps', why_no_tool: WHY }), null);
  const out = await shell.callTool('run_command', { command: 'echo x' });
  assert.equal(out.isError, true);
  assert.match(out.text, /last resort/);
});

test('runHostCommand runs in the repo and returns stdout', async () => {
  const isWin = process.platform === 'win32';
  const r = await runHostCommand({
    command: isWin ? 'Write-Output "shell-ok"' : 'echo shell-ok',
    timeout_ms: 15_000,
  });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /shell-ok/);
  assert.equal(r.timedOut, false);
});

test('run_command rejects cwd outside the repo and empty commands', async () => {
  assert.equal((await shell.callTool('run_command', { command: '', why_no_tool: WHY })).isError, true);
  assert.match((await shell.callTool('run_command', { command: 'echo x', why_no_tool: WHY, working_directory: '..' })).text, /outside the repo/);
});

test('run_command reports non-zero exit as isError', async () => {
  const out = await shell.callTool('run_command', { command: 'exit 7', why_no_tool: WHY, timeout_ms: 15_000 });
  assert.equal(out.isError, true);
  assert.match(out.text, /exit 7/);
});

test('every command that ran is logged to the backlog with its reason', async () => {
  fs.rmSync(backlog, { force: true });
  await shell.callTool('run_command', { command: 'echo `logged`', why_no_tool: WHY, timeout_ms: 15_000 });
  await shell.callTool('run_command', { command: 'echo skipped' });
  const text = fs.readFileSync(backlog, 'utf8');
  assert.match(text, /^# Tool backlog\n/);
  assert.equal(text.match(/^## /gm).length, 1);
  assert.match(text, /## .* UTC · exit 0 · (powershell|sh) · cwd \.\n\n```(powershell|sh)\necho `logged`\n```\n\nWhy no tool: list_services/);
  assert.doesNotMatch(text, /skipped/);
});
