import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  appendUserContent, applyFork, applyOptions, attachmentBlocks, FORK_ACK, forkAtMessage, forkMessages, rewind, serverResultText, toolsForMode, turnStarts,
} from '../src/agent.js';
import { toolUseId, transcript } from '../src/cursor.js';
import { cursorSelection, describe, fromAnthropic, fromCursor, providerOf, requestParams } from '../src/models.js';
import { searchFiles } from '../src/workspace.js';

const text = (t) => ({ type: 'text', text: t });

test('turns are what the user typed, not page context, files or summaries', () => {
  const messages = [
    { role: 'user', content: [text('<conversation_summary>\nearlier\n</conversation_summary>')] },
    { role: 'assistant', content: [text('ok')] },
    { role: 'user', content: [text('<page_context>\npage: /app\n</page_context>'), text('<attached_file path="a.py">\nx\n</attached_file>'), text('first')] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'grep', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'r' }] },
    { role: 'assistant', content: [text('answer')] },
    { role: 'user', content: [text('second')] },
  ];
  assert.deepEqual(turnStarts(messages), [2, 6]);
  const session = { messages: messages.slice(), todos: [{ content: 'x', status: 'pending' }] };
  rewind(session, 1);
  assert.equal(session.messages.length, 6);
  assert.deepEqual(session.todos, []);
  rewind(session, 0);
  assert.equal(session.messages.length, 2);
  assert.throws(() => rewind(session, 0), /no message 0/);
});

const toolUse = { type: 'tool_use', id: 't', name: 'grep', input: {} };
const toolResult = { type: 'tool_result', tool_use_id: 't', content: 'r' };

/** summary, first, a tool call whose result shares the next user message, then third. */
function thread() {
  return [
    { role: 'user', content: [text('<conversation_summary>\nearlier\n</conversation_summary>')] },
    { role: 'assistant', content: [text('ok')] },
    { role: 'user', content: [text('<page_context>\npage: /app\n</page_context>'), text('first')] },
    { role: 'assistant', content: [toolUse] },
    { role: 'user', content: [toolResult, text('second')] },
    { role: 'assistant', content: [text('answer')] },
    { role: 'user', content: [text('third')] },
  ];
}

test('fork keeps the chosen side, including the message, and returns the other side to archive', () => {
  const messages = thread();
  const above = forkMessages(messages, 1, 'above');
  assert.equal(above.kept.length, 5);
  assert.equal(above.kept[4].content.at(-1).text, 'second');
  assert.equal(above.kept[4].content[0].type, 'tool_result');
  assert.deepEqual(above.cut.map((m) => m.content.at(-1).text), ['answer', 'third']);

  const below = forkMessages(messages, 1, 'below');
  assert.equal(below.cut.at(-1).content.length, 1);
  assert.equal(below.cut.at(-1).content[0].type, 'tool_result');
  assert.equal(below.cut.at(-2).content[0].type, 'tool_use');
  assert.deepEqual(below.kept[0].content, [text('second')]);
  assert.equal(below.kept.at(-1).content[0].text, 'third');
  assert.equal(JSON.stringify(messages), JSON.stringify(thread()));
});

test('fork at an assistant message keeps that reply and the chosen side', () => {
  const messages = thread();
  const above = forkAtMessage(messages, 5, 'above');
  assert.equal(above.kept.at(-1).content[0].text, 'answer');
  assert.deepEqual(above.cut.map((m) => m.content.at(-1).text), ['third']);

  const below = forkAtMessage(messages, 5, 'below');
  assert.equal(below.kept[0].content[0].text, 'answer');
  assert.equal(below.kept.at(-1).content[0].text, 'third');
  assert.equal(below.cut.at(-1).content.at(-1).text, 'second');
});

test('fork at an assistant tool call keeps its result with the earlier side', () => {
  const messages = thread();
  const above = forkAtMessage(messages, 3, 'above');
  assert.equal(above.kept.at(-2).content[0].type, 'tool_use');
  assert.equal(above.kept.at(-1).content[0].type, 'tool_result');
  assert.equal(above.cut[0].content.at(-1).text, 'second');
});

test('fork refuses an empty side and a missing message', () => {
  const only = [{ role: 'user', content: [text('only')] }];
  assert.throws(() => forkMessages(only, 0, 'above'), /nothing below/);
  assert.throws(() => forkMessages(only, 0, 'below'), /nothing above/);
  assert.throws(() => forkMessages(thread(), 5, 'above'), /no message 5/);
  assert.throws(() => forkMessages(thread(), 1, 'sideways'), /keep must be above or below/);
});

test('a web result that shares the forked message stays with the earlier side', () => {
  const messages = [
    { role: 'user', content: [text('first')] },
    { role: 'assistant', content: [{ type: 'server_tool_use', id: 'w', name: 'web_search', input: {} }] },
    { role: 'user', content: [{ type: 'web_search_tool_result', tool_use_id: 'w', content: [] }, text('second')] },
    { role: 'assistant', content: [text('done')] },
  ];
  const { kept, cut } = forkMessages(messages, 1, 'below');
  assert.equal(cut.at(-1).content[0].type, 'web_search_tool_result');
  assert.deepEqual(kept[0].content, [text('second')]);
});

test('applyFork archives the cut, and keeping the earlier side still starts a new turn', () => {
  const session = {
    id: '2026-12-06-abcd1234',
    title: 'Long chat',
    messages: thread(),
    todos: [{ content: 'x', status: 'pending' }],
    context: { used: 10, limit: 100 },
    model: 'm',
    mode: 'ask',
    web: false,
    params: { effort: 'low' },
    jobs: { a: { name: 'n', status: 'IN_PROGRESS' } },
  };
  const archive = { id: '2026-12-06-eeeeffff', title: '', messages: [], usage: { input_tokens: 9 } };
  applyFork(session, archive, { turn: 1, keep: 'below' });
  assert.equal(archive.archived, true);
  assert.equal(archive.holds, 'above');
  assert.equal(archive.forkedFrom, session.id);
  assert.equal(archive.sourceTitle, 'Long chat');
  assert.equal(archive.title, 'Earlier: Long chat');
  assert.equal(archive.model, 'm');
  assert.equal(archive.mode, 'ask');
  assert.equal(archive.usage.input_tokens, undefined);
  assert.equal(session.messages[0].content[0].text, 'second');
  assert.equal(session.todos.length, 1);
  assert.equal(session.context, undefined);
  assert.deepEqual(session.forks, [{ id: archive.id, title: archive.title, holds: 'above' }]);
  archive.jobs.a.name = 'changed';
  archive.params.effort = 'high';
  assert.equal(session.jobs.a.name, 'n');
  assert.equal(session.params.effort, 'low');

  const early = {
    id: '2026-12-06-abcd1234',
    title: 'Long chat',
    messages: thread(),
    todos: [{ content: 'x', status: 'pending' }],
    context: { used: 1, limit: 2 },
  };
  const later = { id: '2026-12-06-ffffeeee', title: '', messages: [] };
  applyFork(early, later, { turn: 1, keep: 'above' });
  assert.equal(later.holds, 'below');
  assert.equal(later.title, 'Later: Long chat');
  assert.equal(later.messages.at(-1).content[0].text, 'third');
  assert.equal(early.messages.at(-1).content[0].text, FORK_ACK);
  assert.equal(early.messages.at(-2).content.at(-1).text, 'second');
  assert.deepEqual(early.todos, []);
  appendUserContent(early.messages, [text('next')]);
  assert.equal(early.messages.at(-1).role, 'user');
  assert.deepEqual(early.messages.at(-1).content, [text('next')]);
});

test('Ask and Plan modes only offer read-only tools', () => {
  const tools = [{ name: 'get_job', annotations: { readOnlyHint: true } }, { name: 'delete_jobs', annotations: {} }];
  assert.deepEqual(toolsForMode(tools, 'agent').map((t) => t.name), ['get_job', 'delete_jobs']);
  assert.deepEqual(toolsForMode(tools, 'ask').map((t) => t.name), ['get_job']);
  assert.deepEqual(toolsForMode(tools, 'plan').map((t) => t.name), ['get_job']);
});

test('chat options stick to the session and ignore junk', () => {
  const s = {};
  applyOptions(s, { model: 'gpt-5.6-sol', mode: 'plan', params: { reasoning: 'high', fast: 'true', bad: 3 }, web: true, autoRun: false });
  assert.deepEqual(s, { model: 'gpt-5.6-sol', mode: 'plan', params: { reasoning: 'high', fast: 'true' }, web: true, autoRun: false });
  applyOptions(s, { mode: 'yolo', model: '' });
  assert.equal(s.mode, 'plan');
  assert.equal(s.model, 'gpt-5.6-sol');
  applyOptions(s, { effort: 'low' });
  assert.equal(s.params.effort, 'low');
});

const sol = fromCursor({
  id: 'gpt-5.6-sol',
  displayName: 'GPT-5.6 Sol',
  parameters: [
    { id: 'context', displayName: 'Context', values: [{ value: '272k', displayName: '272K' }, { value: '1m', displayName: '1M' }] },
    { id: 'reasoning', displayName: 'Reasoning', values: [{ value: 'low', displayName: 'Low' }, { value: 'high', displayName: 'High' }] },
    { id: 'fast', displayName: 'Fast', values: [{ value: 'false' }, { value: 'true', displayName: 'Fast' }] },
  ],
  variants: [
    { params: [{ id: 'context', value: '272k' }, { id: 'reasoning', value: 'low' }, { id: 'fast', value: 'false' }], displayName: 'GPT-5.6 Sol' },
    { params: [{ id: 'context', value: '272k' }, { id: 'reasoning', value: 'high' }, { id: 'fast', value: 'false' }], displayName: 'GPT-5.6 Sol' },
    { params: [{ id: 'context', value: '1m' }, { id: 'reasoning', value: 'high' }, { id: 'fast', value: 'false' }], displayName: 'GPT-5.6 Sol', isMaxMode: true, isDefault: true },
    { params: [{ id: 'context', value: '1m' }, { id: 'reasoning', value: 'low' }, { id: 'fast', value: 'false' }], displayName: 'GPT-5.6 Sol', isMaxMode: true },
  ],
});

test("Cursor catalog entries become grouped picker models with each parameter's options", () => {
  assert.equal(sol.engine, 'cursor');
  assert.equal(sol.provider, 'OpenAI');
  assert.equal(sol.context, 272_000);
  assert.deepEqual(sol.options.map((o) => [o.id, o.kind, o.default]), [['context', 'select', '272k'], ['reasoning', 'select', 'high'], ['fast', 'toggle', 'false']]);
  assert.deepEqual(sol.options[0].values, [{ value: '272k', label: '272K' }, { value: '1m', label: '1M', max: true }]);
  assert.equal(fromCursor({ id: 'default', displayName: 'Auto', variants: [{ params: [], displayName: 'Auto' }] }).provider, 'Auto');
  assert.equal(providerOf('composer-2.5'), 'Cursor');
  assert.equal(fromAnthropic(opus).options[0].default, 'medium');
});

test('the chosen options become an SDK model selection, unknown values falling back to defaults', () => {
  assert.deepEqual(cursorSelection(sol, { context: '1m', reasoning: 'nonsense' }), {
    selection: { id: 'gpt-5.6-sol', params: [{ id: 'context', value: '1m' }, { id: 'reasoning', value: 'high' }, { id: 'fast', value: 'false' }] },
    context: 1_000_000,
  });
  assert.deepEqual(cursorSelection(fromCursor({ id: 'default', displayName: 'Auto' })), { selection: { id: 'default' }, context: 200_000 });
});

test('a Cursor agent joining mid-chat gets the history as a transcript', () => {
  const t = transcript([
    { role: 'user', content: [text('how many jobs?'), { type: 'image', source: {} }] },
    { role: 'assistant', content: [text('Checking.'), { type: 'tool_use', id: 'a', name: 'list_jobs', input: { robot: 'car' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: [{ type: 'text', text: '3 jobs' }] }] },
    { role: 'assistant', content: [text('Three.')] },
  ]);
  assert.match(toolUseId('call-03e5\nfc_95f9/x'), /^cur_call-03e5_fc_95f9_x_[a-z0-9]+$/);
  assert.notEqual(toolUseId('same'), toolUseId('same'));
  assert.equal(t, 'User: how many jobs?\n\n[User attached an image]\n\nAssistant: Checking.\n\n[Assistant called list_jobs {"robot":"car"}]\n\n[Tool result: 3 jobs]\n\nAssistant: Three.');
});

const opus = describe({
  id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', max_input_tokens: 1_000_000, max_tokens: 128_000,
  capabilities: {
    effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true }, xhigh: { supported: true }, max: { supported: true } },
    thinking: { supported: true, types: { adaptive: { supported: true }, enabled: { supported: false } } },
    server_tools: { web_search: { supported: true } },
    image_input: { supported: true },
  },
});

test('model capabilities become picker options and request parameters', () => {
  assert.deepEqual(opus, {
    id: 'claude-opus-5-5', name: 'Claude Opus 5.5', context: 1_000_000, maxOutput: 128_000,
    thinking: 'adaptive', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], web: true, images: true,
  });
  const high = requestParams(opus, 'high');
  assert.deepEqual(high.thinking, { type: 'adaptive', display: 'summarized' });
  assert.deepEqual(high.outputConfig, { effort: 'high' });
  assert.equal(high.maxTokens, 32_000);
  assert.equal(requestParams(opus, 'nonsense').effort, 'medium');
  const old = requestParams({ ...opus, thinking: 'enabled', efforts: [], maxOutput: 64_000 }, 'high');
  assert.equal(old.thinking.type, 'enabled');
  assert.equal(old.outputConfig, undefined);
});

test('@-mentioned files are attached; bad ones say why', () => {
  const [ok, secret, missing] = attachmentBlocks(['agent/package.json', '.env', 'nope/missing.txt']);
  assert.match(ok.text, /^<attached_file path="agent\/package\.json">\n\{/);
  assert.match(secret.text, /error="true"[\s\S]*can't be read/);
  assert.match(missing.text, /no such file/);
});

test('web search and fetch results read as short summaries', () => {
  assert.deepEqual(serverResultText({ type: 'web_search_tool_result', content: [{ title: 'Node', url: 'https://nodejs.org' }] }), { ok: true, text: 'Node\nhttps://nodejs.org' });
  assert.deepEqual(serverResultText({ type: 'web_fetch_tool_result', content: { type: 'web_fetch_tool_result_error', error_code: 'url_not_allowed' } }), { ok: false, text: 'Failed: url_not_allowed' });
  assert.equal(serverResultText({ type: 'web_fetch_tool_result', content: { url: 'https://example.com', content: { title: 'Example' } } }).text, 'Example\nhttps://example.com');
});

test('file search ranks name matches first', async () => {
  const hits = await searchFiles('toolbox');
  assert.equal(hits[0], 'agent/src/toolbox.js');
  assert.ok((await searchFiles('agsrcwork')).includes('agent/src/workspace.js'));
  assert.ok(!(await searchFiles('.env')).includes('.env'));
});
