// node --test, against the compiled build/ (npm test builds first).
const test = require('node:test');
const assert = require('node:assert');
const { cappedOutput, hashToken, isOnline, KINDS, OFFLINE_AFTER_MS } = require('../build/api/runners');
const { authorize, isRunnerPath } = require('../build/auth');

test('a runner is online until it misses its heartbeats', () => {
  const now = Date.now();
  assert.equal(isOnline({ last_seen: new Date(now - 1000) }, now), true);
  assert.equal(isOnline({ last_seen: new Date(now - OFFLINE_AFTER_MS - 1) }, now), false);
  assert.equal(isOnline({}, now), false);
});

test('tokens are stored as hashes and outputs are capped', () => {
  assert.equal(hashToken('abc'), hashToken('abc'));
  assert.notEqual(hashToken('abc'), 'abc');
  assert.deepEqual(cappedOutput({ clients: [1, 2] }), { clients: [1, 2] });
  assert.equal(cappedOutput({ big: 'x'.repeat(300 * 1024) }).truncated, true);
  assert.equal(cappedOutput(undefined), null);
});

test('every task kind names a capability and a timeout', () => {
  for (const [kind, spec] of Object.entries(KINDS)) {
    assert.ok(spec.capability, kind);
    assert.ok(spec.timeout_s > 0, kind);
  }
});

test('the runner has code for every task kind the dashboard queues', async () => {
  const { TASKS } = await import('../../scripts/runner/tasks.mjs');
  for (const kind of [...Object.keys(KINDS), 'mcp.relay']) assert.equal(typeof TASKS[kind], 'function', kind);
});

test('relay sockets: a client names a server, a runner names a session', () => {
  const { CLIENT_PATH, RUNNER_PATH, reason } = require('../build/api/relay').__test;
  assert.equal(CLIENT_PATH.exec('/api/v1/relay/blender')[1], 'blender');
  assert.equal(CLIENT_PATH.exec('/api/v1/relay/../runners'), null);
  assert.equal(RUNNER_PATH.exec(`/api/v1/runners/relay/${'a1'.repeat(12)}`)[1], 'a1'.repeat(12));
  assert.equal(RUNNER_PATH.exec('/api/v1/runners/relay/blender'), null);
  assert.ok(Buffer.byteLength(reason('x'.repeat(500))) <= 123);
});

test('runner calls skip sign-in; queueing a runner task needs god', () => {
  const cfg = { enabled: true, secret: 's', serviceToken: '', godEmails: [] };
  assert.equal(isRunnerPath('/api/v1/runners/claim'), true);
  assert.equal(isRunnerPath('/api/v1/runners/tasks/abc/result'), true);
  assert.equal(isRunnerPath('/api/v1/runners/tokens'), false);
  assert.equal(authorize('POST', '/api/v1/runners/heartbeat', {}, cfg).status, 200);
  assert.equal(authorize('POST', '/api/v1/runners/tasks/abc/result', {}, cfg).status, 200);
  assert.equal(authorize('POST', '/api/v1/runner-tasks', {}, cfg).status, 401);
  assert.equal(authorize('POST', '/api/v1/runners/tokens', {}, cfg).status, 401);
});
