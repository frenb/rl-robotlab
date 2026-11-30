import assert from 'node:assert/strict';
import { test } from 'node:test';
import { directEffort } from '../src/agent.js';
import { config } from '../src/config.js';
import { cleanSchema, streamChat, toChatMessages, toChatTools } from '../src/openai.js';

const png = { type: 'base64', media_type: 'image/png', data: 'AAAA' };

test('the stored history becomes chat-completions messages', () => {
  const out = toChatMessages('sys', [
    { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image', source: png }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 'c1', name: 'get_job', input: { id: 'j' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'text', text: 'done' }, { type: 'image', source: png }] }] },
    { role: 'assistant', content: [{ type: 'text', text: 'All good.' }] },
    { role: 'user', content: [{ type: 'text', text: 'thanks' }] },
  ], { c1: { google: { thought_signature: 'sig' } } });
  assert.deepEqual(out, [
    { role: 'system', content: 'sys' },
    { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
    { role: 'assistant', content: 'Checking.', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_job', arguments: '{"id":"j"}' }, extra_content: { google: { thought_signature: 'sig' } } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'done' },
    { role: 'user', content: [{ type: 'text', text: 'Images returned by the tool calls above:' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
    { role: 'assistant', content: 'All good.' },
    { role: 'user', content: 'thanks' },
  ]);
});

test("tools become function tools; Gemini's get schemas without keywords it rejects", () => {
  const tool = { name: 'list_jobs', title: 'List jobs', description: 'Recent jobs', inputSchema: { $schema: 'x', type: 'object', additionalProperties: false, properties: { limit: { type: 'number', default: 10 } } } };
  const [oa] = toChatTools([tool], 'openai');
  assert.equal(oa.function.description, 'List jobs: Recent jobs');
  assert.equal(oa.function.parameters.additionalProperties, false);
  const [g] = toChatTools([tool], 'google');
  assert.deepEqual(g.function.parameters, { type: 'object', properties: { limit: { type: 'number' } } });
  assert.deepEqual(cleanSchema({ items: [{ title: 't', type: 'string' }] }), { items: [{ type: 'string' }] });
});

test('effort is sent only for models that offer it, falling back to their default', () => {
  const info = { options: [{ id: 'effort', values: [{ value: 'low' }, { value: 'high' }], default: 'high' }] };
  assert.equal(directEffort(info, { effort: 'low' }), 'low');
  assert.equal(directEffort(info, { effort: 'max' }), 'high');
  assert.equal(directEffort({ options: [] }, { effort: 'low' }), undefined);
});

function sse(events) {
  return new Response(events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join(''), { status: 200 });
}

test('a streamed reply comes back as Anthropic blocks, retrying without reasoning_effort when refused', async () => {
  const realFetch = globalThis.fetch;
  const bodies = [];
  config.googleKey ||= 'test-key';
  globalThis.fetch = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    if (bodies.length === 1) return new Response(JSON.stringify([{ error: { message: 'reasoning_effort is not supported' } }]), { status: 400 });
    return sse([
      { choices: [{ delta: { content: 'Let me ' } }] },
      { choices: [{ delta: { content: 'check.', tool_calls: [{ index: 0, id: 'fc/1', function: { name: 'get_queue_state', arguments: '{"rob' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ot":"car"}' }, extra_content: { google: { thought_signature: 's' } } }] }, finish_reason: 'stop' }] },
      { usage: { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 20 } } },
      '[DONE]',
    ]);
  };
  try {
    const texts = [];
    const reply = await streamChat({ api: 'google', model: 'gemini-x', system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }], tools: [], effort: 'high', onText: (t) => texts.push(t) });
    assert.equal(bodies[0].reasoning_effort, 'high');
    assert.equal(bodies[1].reasoning_effort, undefined);
    assert.deepEqual(texts, ['Let me ', 'check.']);
    assert.equal(reply.stop_reason, 'tool_use');
    const [text, call] = reply.content;
    assert.deepEqual(text, { type: 'text', text: 'Let me check.' });
    assert.match(call.id, /^call_fc_1_/);
    assert.deepEqual([call.name, call.input], ['get_queue_state', { robot: 'car' }]);
    assert.deepEqual(reply.callMeta[call.id], { google: { thought_signature: 's' } });
    assert.deepEqual(reply.usage, { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 20, cache_creation_input_tokens: 0 });
  } finally {
    globalThis.fetch = realFetch;
  }
});
