import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runTurn } from '../src/agent.js';
import { config } from '../src/config.js';

Object.assign(config, { anthropicKey: 'test-key', cursorKey: '', openaiKey: '', googleKey: '', xaiKey: '' });

/** An Anthropic stream for one reply: text, then tool calls. */
function reply({ text = '', calls = [], stop }) {
  const events = [['message_start', { message: { usage: { input_tokens: 1 } } }]];
  const blocks = [...(text ? [{ type: 'text', text: '' }] : []), ...calls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: {} }))];
  blocks.forEach((b, index) => {
    events.push(['content_block_start', { index, content_block: b }]);
    if (b.type === 'text') events.push(['content_block_delta', { index, delta: { type: 'text_delta', text } }]);
    else events.push(['content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: '{}' } }]);
    events.push(['content_block_stop', { index }]);
  });
  events.push(['message_delta', { delta: { stop_reason: stop ?? (calls.length ? 'tool_use' : 'end_turn') }, usage: { output_tokens: 1 } }]);
  const body = events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** Fakes the Messages API with `replies` in order (each may push to the inbox first); returns the request bodies. */
function fakeApi(replies) {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/v1/messages')) return new Response('{}', { status: 404 });
    const body = JSON.parse(init.body);
    requests.push(body);
    const next = replies[requests.length - 1];
    if (!next) throw new Error(`unexpected model call ${requests.length}`);
    next.before?.();
    return reply(next);
  };
  return requests;
}

const tools = (onCall) => ({
  listTools: async () => [{ name: 'get_job', description: 'One job', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }],
  callTool: async () => { onCall?.(); return { text: 'job is DONE' }; },
});
const userTexts = (message) => message.content.filter((b) => b.type === 'text').map((b) => b.text);

test('a message sent now joins the next model call after the running tool', async () => {
  const realFetch = globalThis.fetch;
  const inbox = [];
  const events = [];
  const requests = fakeApi([
    { text: 'Checking.', calls: [{ id: 't1', name: 'get_job' }] },
    { text: 'Done, and checked the other one too.' },
  ]);
  try {
    const session = { id: 's1', messages: [], usage: {}, todos: [] };
    await runTurn({
      session, text: 'how is job 1?', tools: tools(() => inbox.push({ text: 'also check job 2' })),
      emit: (e) => events.push(e), approve: async () => true, inbox,
    });
    assert.equal(requests.length, 2);
    const last = requests[1].messages.at(-1);
    assert.equal(last.role, 'user');
    assert.equal(last.content[0].type, 'tool_result');
    assert.deepEqual(userTexts(last), ['also check job 2']);
    assert.deepEqual(events.filter((e) => e.type === 'user').map((e) => e.text), ['also check job 2']);
    assert.equal(events.at(-1).type, 'done');
    assert.equal(inbox.length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a message sent now as the model finishes keeps the turn going', async () => {
  const realFetch = globalThis.fetch;
  const inbox = [];
  const requests = fakeApi([
    { text: 'All done.', before: () => inbox.push({ text: 'wait, and job 3?' }) },
    { text: 'Job 3 is fine.' },
  ]);
  try {
    const session = { id: 's2', messages: [], usage: {}, todos: [] };
    await runTurn({ session, text: 'how is job 1?', tools: tools(), emit: () => {}, approve: async () => true, inbox });
    assert.equal(requests.length, 2);
    assert.deepEqual(userTexts(requests[1].messages.at(-1)), ['wait, and job 3?']);
    assert.deepEqual(session.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a reply cut off mid tool call drops the call and keeps the output-limit note', async () => {
  const realFetch = globalThis.fetch;
  let called = false;
  const events = [];
  fakeApi([{ text: 'Pulling the joint names.', calls: [{ id: 't1', name: 'get_job' }], stop: 'max_tokens' }]);
  try {
    const session = { id: 's3', messages: [], usage: {}, todos: [] };
    await runTurn({ session, text: 'propose arm terms', tools: tools(() => { called = true; }), emit: (e) => events.push(e), approve: async () => true, inbox: [] });
    assert.equal(called, false);
    const last = session.messages.at(-1);
    assert.equal(last.role, 'assistant');
    assert.ok(last.content.every((b) => b.type !== 'tool_use'));
    assert.match(userTexts(last).join(''), /hit the output limit/);
    assert.match(events.at(-1).note, /hit the output limit/);
  } finally {
    globalThis.fetch = realFetch;
  }
});
