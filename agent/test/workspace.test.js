import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { REPO_DIR } from '../src/config.js';
import { loadMcpServers } from '../src/mcp.js';
import { Toolbox } from '../src/toolbox.js';
import { fileForViewer, globToRegex, repoPath, workspace } from '../src/workspace.js';

const call = (name, args) => workspace.callTool(name, args);

test('paths stay inside the repo and away from secrets', () => {
  assert.equal(repoPath('agent/src/agent.js').rel, 'agent/src/agent.js');
  assert.equal(repoPath('agent\\src\\agent.js').rel, 'agent/src/agent.js');
  assert.throws(() => repoPath('../outside.txt'), /outside the repo/);
  for (const p of ['.env', 'secrets/key.txt', '.git/config', 'dashboard/node_modules/x/index.js', 'certs/server.pem']) {
    assert.throws(() => repoPath(p), /can't be read/, p);
  }
  assert.equal(repoPath('.env.example').rel, '.env.example');
});

test('globs: ** crosses folders, * and ? do not, braces alternate', () => {
  assert.ok(globToRegex('**/*.py').test('rl_agent/experiments/engine.py'));
  assert.ok(globToRegex('**/*.py').test('setup.py'));
  assert.ok(!globToRegex('*.py').test('rl_agent/engine.py'));
  assert.ok(globToRegex('*.{ts,tsx}').test('RunPage.tsx'));
  assert.ok(!globToRegex('a,b').test('a|b'));
  assert.ok(globToRegex('a,b').test('a,b'));
});

test('read_file numbers lines and pages', async () => {
  const first = await call('read_file', { path: 'agent/package.json', limit: 3 });
  assert.equal(first.isError, false);
  assert.match(first.text, /^agent\/package\.json \(lines 1-3 of \d+\)\n1\|\{\n2\|  "name"/);
  assert.match(first.text, /continue with offset 4\.$/);
  const last = await call('read_file', { path: 'agent/package.json', offset: -1 });
  assert.match(last.text, /\|\}$/);
  assert.equal((await call('read_file', { path: 'agent' })).isError, true);
  assert.match((await call('read_file', { path: 'nope/missing.txt' })).text, /doesn't exist/);
});

test('list_files browses folders and finds files by pattern', async () => {
  const dir = await call('list_files', { path: 'agent' });
  assert.match(dir.text, /^agent: \d+ folder\(s\), \d+ file\(s\)/);
  assert.match(dir.text, /^src\/ {2}\(\d+ files\)$/m);
  assert.match(dir.text, /^package\.json$/m);
  const found = await call('list_files', { pattern: 'workspace.test.js' });
  assert.match(found.text, /^agent\/test\/workspace\.test\.js$/m);
});

test('grep finds code with Perl regexes and respects globs', async () => {
  const hit = await call('grep', { pattern: 'export class\\s+Toolbox', path: 'agent/src' });
  assert.match(hit.text, /^1 match\(es\) in 1 file\(s\):\nagent\/src\/toolbox\.js:\d+:export class Toolbox/);
  const none = await call('grep', { pattern: 'export class\\s+Toolbox', path: 'agent', glob: '*.md' });
  assert.match(none.text, /^No matches/);
  const files = await call('grep', { pattern: 'Toolbox', path: 'agent', files_only: true });
  assert.match(files.text, /agent\/src\/server\.js/);
});

test('git is read-only', async () => {
  assert.equal((await call('git', { args: ['log', '--oneline', '-3'] })).isError, false);
  assert.match((await call('git', { args: ['commit', '-m', 'x'] })).text, /isn't allowed/);
  assert.match((await call('git', { args: ['diff', '--output=x.txt'] })).text, /isn't allowed/);
  assert.match((await call('git', { args: ['diff', '--no-index', 'a', 'b'] })).text, /isn't allowed/);
  assert.match((await call('git', { args: ['show', 'HEAD:.env'] })).text, /isn't allowed/);
  assert.match((await call('git', { args: ['branch', 'new-branch'] })).text, /only list/);
});

test('only the edit tools change things; they follow auto-run rather than always asking', async () => {
  const edits = ['edit_file', 'write_file', 'delete_file'];
  for (const t of await workspace.listTools()) {
    assert.equal(t.annotations.readOnlyHint, !edits.includes(t.name), t.name);
    assert.equal(Boolean(t.alwaysAsk), false, t.name);
  }
});

test('the toolbox routes each call to the provider that serves it', async () => {
  const other = {
    listTools: async () => [{ name: 'get_job' }, { name: 'read_file' }],
    callTool: async (name) => ({ text: `other ${name}`, images: [], parts: [], isError: false }),
  };
  const box = new Toolbox([workspace, other]);
  const names = (await box.listTools()).map((t) => t.name);
  assert.equal(names.filter((n) => n === 'read_file').length, 1);
  assert.equal((await box.callTool('get_job', {})).text, 'other get_job');
  assert.match((await box.callTool('read_file', { path: 'agent/package.json', limit: 1 })).text, /^agent\/package\.json/);
  assert.equal((await box.callTool('nope', {})).isError, true);
});

test('a provider that fails to start is left out and reported, and the rest keep working', async () => {
  const broken = { name: 'blender', listTools: async () => { throw new Error('spawn uvx ENOENT'); } };
  const box = new Toolbox([workspace, broken]);
  const names = (await box.listTools()).map((t) => t.name);
  assert.ok(names.includes('read_file'));
  assert.deepEqual(box.problems, { blender: 'spawn uvx ENOENT' });
});

test('extra MCP servers come from a Cursor-style mcp.json', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-'));
  const file = path.join(dir, 'mcp.json');
  fs.writeFileSync(file, JSON.stringify({ mcpServers: {
    blender: { command: 'uvx', args: ['mcp-for-blender', '${workspaceFolder}/x'], env: { A: 'b' }, readOnlyTools: ['look'] },
    'roboracer-console': { command: 'node' },
    off: { command: 'x', disabled: true },
    remote: { url: 'http://example.com/mcp' },
  } }));
  const servers = loadMcpServers(file);
  assert.deepEqual(servers.map((s) => s.name), ['blender']);
  assert.deepEqual(servers[0].args, ['mcp-for-blender', `${REPO_DIR}/x`]);
  assert.deepEqual(servers[0].env, { A: 'b' });
  assert.deepEqual(servers[0].readOnlyTools, ['look']);
  assert.deepEqual(loadMcpServers(path.join(dir, 'missing.json')), []);
});

test('a viaRunner server runs itself on Windows and through the runner relay elsewhere', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-'));
  const file = path.join(dir, 'mcp.json');
  fs.writeFileSync(file, JSON.stringify({ mcpServers: {
    blender: { command: 'C:\\uvx.exe', args: ['mcp-for-blender'], viaRunner: true, readOnlyTools: ['look'] },
  } }));
  const [onWindows] = loadMcpServers(file, 'win32');
  assert.equal(onWindows.command, 'C:\\uvx.exe');
  const [inContainer] = loadMcpServers(file, 'linux');
  assert.equal(inContainer.command, process.execPath);
  assert.deepEqual(inContainer.args, [path.join(REPO_DIR, 'scripts', 'runner', 'relay-stdio.mjs'), 'blender']);
  assert.ok(inContainer.env.ROBORACER_DASHBOARD_URL);
  assert.deepEqual(inContainer.readOnlyTools, ['look']);
});

test('the viewer gets whole text files only', () => {
  assert.match(fileForViewer('agent/package.json').text, /"name": "robot-lab-agent"/);
  assert.throws(() => fileForViewer('.env'), /can't be read/);
});
