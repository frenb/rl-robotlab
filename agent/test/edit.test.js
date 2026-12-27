import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { runTurn } from '../src/agent.js';
import { config, REPO_DIR } from '../src/config.js';
import { decideReview, reviewView, settleReview, takeReviewNote } from '../src/review.js';
import { previewChange, unifiedDiff, workspace } from '../src/workspace.js';

Object.assign(config, { anthropicKey: 'test-key', cursorKey: '', openaiKey: '', googleKey: '', xaiKey: '' });

const DIR = 'agent/test/.edit-scratch';
const abs = (rel) => path.join(REPO_DIR, rel);
const call = (name, args) => workspace.callTool(name, args);
const scratch = (name, text) => {
  fs.mkdirSync(abs(DIR), { recursive: true });
  fs.writeFileSync(abs(`${DIR}/${name}`), text);
  return `${DIR}/${name}`;
};
after(() => fs.rmSync(abs(DIR), { recursive: true, force: true }));

test('a unified diff keeps context and numbers its hunks', () => {
  const { diff, added, removed } = unifiedDiff('x.txt', 'a\nb\nc\nd\ne\n', 'a\nb\nC\nd\ne\nf\n');
  assert.equal(diff, '--- a/x.txt\n+++ b/x.txt\n@@ -1,5 +1,6 @@\n a\n b\n-c\n+C\n d\n e\n+f');
  assert.deepEqual([added, removed], [2, 1]);
  assert.match(unifiedDiff('n.txt', null, 'hi\n').diff, /^--- \/dev\/null\n\+\+\+ b\/n\.txt\n@@ -0,0 \+1,1 @@\n\+hi$/);
});

test('edit_file replaces exact, unique text and reports the diff', async () => {
  const p = scratch('edit.txt', 'one\ntwo\nthree\ntwo\n');
  assert.match((await call('edit_file', { path: p, old_string: 'two', new_string: '2' })).text, /occurs 2 times/);
  assert.match((await call('edit_file', { path: p, old_string: 'four', new_string: '4' })).text, /isn't in/);
  const out = await call('edit_file', { path: p, old_string: 'one\ntwo', new_string: 'one\nTWO' });
  assert.equal(out.isError, false);
  assert.match(out.text, /^Edited agent\/test\/\.edit-scratch\/edit\.txt \(\+1 -1\)\n--- a\//);
  assert.equal(fs.readFileSync(abs(p), 'utf8'), 'one\nTWO\nthree\ntwo\n');
  await call('edit_file', { path: p, old_string: 'two', new_string: '2', replace_all: true });
  assert.equal(fs.readFileSync(abs(p), 'utf8'), 'one\nTWO\nthree\n2\n');
});

test('edit_file keeps Windows line endings', async () => {
  const p = scratch('crlf.txt', 'a\r\nb\r\nc\r\n');
  assert.equal((await call('edit_file', { path: p, old_string: 'a\nb', new_string: 'a\nB' })).isError, false);
  assert.equal(fs.readFileSync(abs(p), 'utf8'), 'a\r\nB\r\nc\r\n');
});

test('write_file creates and rewrites; delete_file removes', async () => {
  const p = `${DIR}/new/made.txt`;
  assert.equal(previewChange('write_file', { path: p, content: 'x\n' }).kind, 'create');
  assert.match((await call('write_file', { path: p, content: 'x\n' })).text, /^Created /);
  assert.equal(previewChange('write_file', { path: p, content: 'y\n' }).kind, 'overwrite');
  assert.match((await call('delete_file', { path: p })).text, /^Deleted .*\(\+0 -1\)/);
  assert.equal(fs.existsSync(abs(p)), false);
  assert.match((await call('delete_file', { path: p })).text, /doesn't exist/);
});

test('edits stay inside the repo and away from secrets', async () => {
  for (const p of ['.env', '../outside.txt', '.git/config', 'dashboard/node_modules/x.js']) {
    assert.equal((await call('write_file', { path: p, content: 'x' })).isError, true, p);
  }
});

/** One Anthropic reply calling `name` with `input`, then a plain closing reply. */
function fakeApi(name, input) {
  let n = 0;
  globalThis.fetch = async (url) => {
    if (!String(url).endsWith('/v1/messages')) return new Response('{}', { status: 404 });
    n++;
    const block = n === 1 ? { type: 'tool_use', id: 't1', name, input: {} } : { type: 'text', text: '' };
    const delta = n === 1 ? { type: 'input_json_delta', partial_json: JSON.stringify(input) } : { type: 'text_delta', text: 'ok' };
    const events = [
      ['message_start', { message: { usage: { input_tokens: 1 } } }],
      ['content_block_start', { index: 0, content_block: block }],
      ['content_block_delta', { index: 0, delta }],
      ['content_block_stop', { index: 0 }],
      ['message_delta', { delta: { stop_reason: n === 1 ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } }],
    ];
    return new Response(events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
}

async function turn(name, input, approve, prefs = { autoRun: true }, session = { id: 'e1', messages: [], usage: {}, todos: [] }) {
  const realFetch = globalThis.fetch;
  const events = [];
  let asked = 0;
  fakeApi(name, input);
  Object.assign(session, { mode: 'agent', ...prefs });
  try {
    await runTurn({ session, text: 'change it', tools: workspace, emit: (e) => events.push(e), approve: async () => (asked++, approve) });
  } finally {
    globalThis.fetch = realFetch;
  }
  return { asked, session, call: events.find((e) => e.type === 'tool_call'), result: events.find((e) => e.type === 'tool_result') };
}

test('with auto-run off, an edit waits for approval with its diff; declining leaves the file alone', async () => {
  const p = scratch('gate.txt', 'keep\n');
  const { asked, call: c, result } = await turn('edit_file', { path: p, old_string: 'keep', new_string: 'changed' }, false, { autoRun: false });
  assert.equal(asked, 1);
  assert.equal(c.approval, 'pending');
  assert.deepEqual([c.preview.path, c.preview.kind, c.preview.added, c.preview.removed], [p, 'edit', 1, 1]);
  assert.match(c.preview.diff, /^-keep\n\+changed$/m);
  assert.equal(result.ok, false);
  assert.equal(fs.readFileSync(abs(p), 'utf8'), 'keep\n');
});

test('with auto-run on, an edit applies without asking and still carries its diff', async () => {
  const p = scratch('auto.txt', 'keep\n');
  const { asked, call: c, result } = await turn('edit_file', { path: p, old_string: 'keep', new_string: 'changed' }, false, { autoRun: true });
  assert.equal(asked, 0);
  assert.equal(c.approval, 'auto');
  assert.match(c.preview.diff, /^-keep\n\+changed$/m);
  assert.equal(result.ok, true);
  assert.equal(fs.readFileSync(abs(p), 'utf8'), 'changed\n');
});

test('auto-run only applies edits in Agent mode', async () => {
  const p = scratch('plan.txt', 'keep\n');
  const { asked, call: c } = await turn('edit_file', { path: p, old_string: 'keep', new_string: 'changed' }, false, { autoRun: true, mode: 'plan' });
  assert.equal(asked, 0);
  assert.notEqual(c?.approval, 'auto');
  assert.equal(fs.readFileSync(abs(p), 'utf8'), 'keep\n');
});

test('an edit that cannot apply fails without asking', async () => {
  const p = scratch('doomed.txt', 'keep\n');
  const { asked, call: c, result } = await turn('edit_file', { path: p, old_string: 'missing', new_string: 'x' }, true);
  assert.equal(asked, 0);
  assert.equal(c.approval, 'auto');
  assert.match(result.text, /isn't in/);
});

test('auto-run edits go on one review card at the end; rejecting puts the files back', async () => {
  const p = scratch('review.txt', 'v1\n');
  const made = `${DIR}/review-new.txt`;
  const { session } = await turn('edit_file', { path: p, old_string: 'v1', new_string: 'v2' }, false);
  assert.equal(reviewView(session), null, 'hidden until the turn settles');
  await turn('write_file', { path: made, content: 'fresh\n' }, false, { autoRun: true }, session);
  await turn('edit_file', { path: p, old_string: 'v2', new_string: 'v3' }, false, { autoRun: true }, session);
  await turn('report_changes', { title: 'Bump the version', purpose: 'Testing the card', changes: [{ path: p, what: 'v1 to v3' }] }, false, { autoRun: true }, session);
  settleReview(session, 'end_turn');

  const card = reviewView(session);
  assert.deepEqual(card.reports.map((r) => r.title), ['Bump the version']);
  assert.deepEqual(card.files.map((f) => [f.path, f.kind, f.what]), [[p, 'edit', 'v1 to v3'], [made, 'create', undefined]]);
  assert.match(card.files[0].diff, /^-v1\n\+v3$/m, 'one diff from the original, however many edits');

  const out = decideReview(session, false);
  assert.deepEqual(out.restored.sort(), [made, p].sort());
  assert.equal(fs.readFileSync(abs(p), 'utf8'), 'v1\n');
  assert.equal(fs.existsSync(abs(made)), false);
  assert.equal(session.review, undefined);
  assert.match(takeReviewNote(session).text, /^<review_decision>\nThe user rejected/);
  assert.equal(takeReviewNote(session), null);
});

test('accepting keeps the changes; edits approved one by one get no card', async () => {
  const p = scratch('keep.txt', 'a\n');
  const { session } = await turn('edit_file', { path: p, old_string: 'a', new_string: 'b' }, false);
  settleReview(session, 'end_turn');
  assert.equal(decideReview(session, true).accepted, true);
  assert.equal(fs.readFileSync(abs(p), 'utf8'), 'b\n');

  const q = scratch('manual.txt', 'a\n');
  const manual = await turn('edit_file', { path: q, old_string: 'a', new_string: 'b' }, true, { autoRun: false });
  settleReview(manual.session, 'end_turn');
  assert.equal(manual.session.review, undefined);
});

test('a turn that stops at its step limit keeps the card for the next one', async () => {
  const p = scratch('steps.txt', 'a\n');
  const { session } = await turn('edit_file', { path: p, old_string: 'a', new_string: 'b' }, false);
  settleReview(session, 'max_steps');
  assert.equal(reviewView(session), null);
  settleReview(session, 'end_turn');
  assert.equal(reviewView(session).files.length, 1);
});
