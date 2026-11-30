import { config, REPO_DIR } from './config.js';

const TTL_MS = 10 * 60_000;
const TRANSCRIPT_CHARS = 120_000;
const RESULT_CHARS = 1_500;

let sdk = null;
let catalog = null;
let fetchedAt = 0;
let loadError = null;

/** sessionId -> { agent, signature, synced } for chats running on a Cursor model. */
const agents = new Map();

/** The optional @cursor/sdk, or null when CURSOR_API_KEY is unset or the package isn't installed. */
export async function loadSdk() {
  if (!config.cursorKey) return null;
  sdk ??= import('@cursor/sdk').catch((e) => {
    loadError = `@cursor/sdk could not be loaded (${e.code || e.message}); run npm install in agent/ on Node 22.13 or newer`;
    console.warn(loadError);
    return null;
  });
  return sdk;
}

export const cursorProblem = () => loadError;

/** Cursor's model catalog for this account, cached for ten minutes; empty when Cursor isn't set up. */
export async function cursorCatalog() {
  if (catalog && Date.now() - fetchedAt < TTL_MS) return catalog;
  const mod = await loadSdk();
  if (!mod) return [];
  try {
    catalog = await mod.Cursor.models.list({ apiKey: config.cursorKey });
    fetchedAt = Date.now();
    loadError = null;
  } catch (e) {
    loadError = `Cursor model list failed: ${e.message}`;
    if (!catalog) return [];
  }
  return catalog;
}

/** Forget a chat's Cursor agent, so its next turn starts a fresh one from the stored history. */
export function dropAgent(sessionId) {
  const entry = agents.get(sessionId);
  agents.delete(sessionId);
  entry?.agent[Symbol.asyncDispose]?.().catch(() => {});
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max)} … [${text.length - max} more characters]` : text);

/** The stored (Anthropic-format) history as plain text, for a Cursor agent that didn't see it. */
export function transcript(messages) {
  const lines = [];
  for (const m of messages) {
    for (const b of m.content) {
      if (b.type === 'text' && b.text.trim()) lines.push(`${m.role === 'user' ? 'User' : 'Assistant'}: ${b.text}`);
      else if (b.type === 'tool_use') lines.push(`[Assistant called ${b.name} ${clip(JSON.stringify(b.input ?? {}), 500)}]`);
      else if (b.type === 'tool_result') {
        const text = typeof b.content === 'string' ? b.content : b.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
        lines.push(`[${b.is_error ? 'Tool error' : 'Tool result'}: ${clip(text, RESULT_CHARS)}]`);
      } else if (b.type === 'image' && m.role === 'user') lines.push('[User attached an image]');
    }
  }
  const text = lines.join('\n\n');
  return text.length > TRANSCRIPT_CHARS ? `… [earlier part cut]\n${text.slice(-TRANSCRIPT_CHARS)}` : text;
}

let calls = 0;
/** Cursor's call id in the form the Anthropic API accepts for tool_use ids, so either engine can continue the chat. */
export const toolUseId = (raw) => `cur_${String(raw || '').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(-60)}_${(calls++).toString(36)}`;

const toolResult = (out) => ({
  content: (out.parts?.length ? out.parts : [{ type: 'text', text: out.text || '(no output)' }])
    .map((p) => (p.type === 'image' ? { type: 'image', data: p.data, mimeType: p.mimeType } : { type: 'text', text: p.text || ' ' })),
  ...(out.isError ? { isError: true } : {}),
});

/** Cursor's built-in web tools, shown in the panel under the names the Anthropic path uses. */
const WEB_NAMES = { webSearch: 'web_search', webFetch: 'web_fetch', web_search: 'web_search', web_fetch: 'web_fetch' };

function webResultText(result) {
  if (result == null) return '';
  if (typeof result === 'string') return result.slice(0, 2_000);
  return JSON.stringify(result).slice(0, 2_000);
}

/**
 * One user turn on a Cursor model. `runTool(call)` runs one of our tools (with
 * approval) and returns its output; the model's text, tool calls and results
 * are appended to `session.messages` in the same shape as the Anthropic path,
 * so the chat can switch models between turns.
 */
export async function runCursorTurn({ session, before, selection, contextLimit, preamble, userText, images, toolDefs, web, runTool, emit, signal }) {
  const mod = await loadSdk();
  if (!mod) throw new Error(loadError || 'CURSOR_API_KEY is not set in .env');

  const signature = JSON.stringify([toolDefs.map((t) => t.name), web]);
  let entry = agents.get(session.id);
  if (entry && (entry.signature !== signature || entry.synced !== before)) {
    dropAgent(session.id);
    entry = null;
  }
  let text = userText;
  if (!entry) {
    const history = transcript(session.messages.slice(0, before));
    text = [
      `<robot_lab_instructions>\n${preamble}\n</robot_lab_instructions>`,
      history ? `<earlier_conversation>\n${history}\n</earlier_conversation>` : '',
      userText,
    ].filter(Boolean).join('\n\n');
  }

  let pending = '';
  const flushText = () => {
    if (!pending.trim()) return (pending = '');
    pushAssistant(session.messages, [{ type: 'text', text: pending }]);
    pending = '';
  };
  const customTools = Object.fromEntries(toolDefs.map((t) => [t.name, {
    description: [t.title, t.description].filter(Boolean).join(': ').slice(0, 4000),
    inputSchema: (({ $schema, ...s }) => ({ type: 'object', properties: {}, ...s }))(t.inputSchema || {}),
    ...(t.annotations ? { annotations: t.annotations } : {}),
    execute: async (args, ctx) => {
      const id = toolUseId(ctx.toolCallId);
      const out = await runTool({ id, name: t.name, input: args ?? {} });
      if (signal?.aborted) return toolResult(out);
      flushText();
      pushAssistant(session.messages, [{ type: 'tool_use', id, name: t.name, input: args ?? {} }]);
      session.messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: out.modelContent, ...(out.isError ? { is_error: true } : {}) }] });
      return toolResult(out);
    },
  }]));

  if (!entry) {
    const agent = await mod.Agent.create({
      apiKey: config.cursorKey,
      model: selection,
      name: session.title || 'Robot Lab chat',
      tools: ['mcp', ...(web ? ['webSearch', 'webFetch'] : [])],
      local: { cwd: REPO_DIR, settingSources: [], customTools },
    });
    entry = { agent, signature, synced: 0 };
    agents.set(session.id, entry);
  }

  const run = await entry.agent.send(
    images.length ? { text, images: images.map((i) => ({ data: i.data, mimeType: i.media_type })) } : text,
    { model: selection, local: { customTools } },
  );
  // run.cancel() doesn't always end the SDK's stream, so a stop ends the turn by itself.
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => {
      run.cancel().catch(() => {});
      reject(signal.reason ?? new Error('stopped'));
    };
  });
  aborted.catch(() => {});
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  let failure = null;
  const webCalls = new Set();
  try {
    const stream = run.stream()[Symbol.asyncIterator]();
    for (;;) {
      const { value: m, done } = await Promise.race([stream.next(), aborted]);
      if (done) break;
      if (m.type === 'assistant') {
        for (const b of m.message.content) {
          if (b.type !== 'text' || !b.text) continue;
          pending += b.text;
          emit({ type: 'text', text: b.text });
        }
      } else if (m.type === 'thinking' && m.text) {
        emit({ type: 'thinking', text: m.text });
      } else if (m.type === 'tool_call' && WEB_NAMES[m.name]) {
        if (!webCalls.has(m.call_id)) {
          webCalls.add(m.call_id);
          emit({ type: 'tool_call', id: m.call_id, name: WEB_NAMES[m.name], input: m.args ?? {}, approval: 'auto' });
        }
        if (m.status !== 'running') emit({ type: 'tool_result', id: m.call_id, ok: m.status === 'completed', text: webResultText(m.result) });
      } else if (m.type === 'usage') {
        const u = m.usage;
        const usage = { input_tokens: u.inputTokens || 0, output_tokens: u.outputTokens || 0, cache_read_input_tokens: u.cacheReadTokens || 0, cache_creation_input_tokens: u.cacheWriteTokens || 0 };
        for (const [k, v] of Object.entries(usage)) session.usage[k] = (session.usage[k] || 0) + v;
        session.context = { used: (u.inputTokens || 0) + (u.outputTokens || 0), limit: contextLimit };
        emit({ type: 'usage', usage: session.usage, context: session.context });
      } else if (m.type === 'summary' && m.status === 'completed') {
        emit({ type: 'status', text: 'Cursor summarised earlier messages to make room.' });
      } else if (m.type === 'status' && (m.status === 'ERROR' || m.status === 'EXPIRED')) {
        failure = m.message || `the Cursor run ended with ${m.status}`;
      }
    }
    const result = await Promise.race([run.wait(), aborted]);
    if (signal?.aborted) throw signal.reason ?? new Error('stopped');
    if (result.status === 'error' || failure) throw new Error(failure || 'the Cursor run failed');
  } catch (e) {
    dropAgent(session.id);
    throw e;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    flushText();
  }
  entry.synced = session.messages.length;
}

/** One tool-free reply from a Cursor model, for compaction. */
export async function cursorComplete({ selection, prompt }) {
  const mod = await loadSdk();
  if (!mod) throw new Error(loadError || 'CURSOR_API_KEY is not set in .env');
  const agent = await mod.Agent.create({ apiKey: config.cursorKey, model: selection, tools: [], local: { cwd: REPO_DIR, settingSources: [] } });
  try {
    const run = await agent.send(prompt);
    let failure = null;
    for await (const m of run.stream()) if (m.type === 'status' && m.status === 'ERROR') failure = m.message;
    const result = await run.wait();
    if (result.status === 'error' || failure) throw new Error(failure || 'the Cursor run failed');
    return result.result || '';
  } finally {
    await agent[Symbol.asyncDispose]().catch(() => {});
  }
}

/** Append assistant blocks, joining a trailing assistant message that has no tool call yet. */
function pushAssistant(messages, blocks) {
  const last = messages[messages.length - 1];
  if (last?.role === 'assistant' && !last.content.some((b) => b.type === 'tool_use')) last.content.push(...blocks);
  else messages.push({ role: 'assistant', content: blocks });
}
