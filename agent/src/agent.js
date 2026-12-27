import fs from 'node:fs';
import path from 'node:path';
import { config, REPO_DIR } from './config.js';
import { cursorComplete, dropAgent, runCursorTurn, transcript } from './cursor.js';
import { streamMessage } from './llm.js';
import { cursorSelection, modelInfo, requestParams, resolveModel } from './models.js';
import { streamChat } from './openai.js';
import { loadSettings } from './settings.js';
import { EDIT_TOOLS, fileForViewer, previewChange } from './workspace.js';
import { jobUpdates, noteContext, noteJobs, updatesBlock, watchedJobs } from './jobs.js';
import { GOD_TOOLS, PRODUCTION_TOOLS, roleNote, toolsForRole } from './role.js';
import { holdReview, noteAction, noteFile, noteReport, REPORT_TOOL, REVIEW_TAG, takeReviewNote } from './review.js';

const MAX_RESULT_CHARS = 24_000;
const UI_RESULT_CHARS = 6_000;
const ATTACH_CHARS = 60_000;
const COMPACT_AT = 0.8;
/** What the context meter assumes when a provider doesn't say how big a model's context is. */
const DEFAULT_CONTEXT = 200_000;
export const CONTEXT_TAG = 'page_context';
export const FILE_TAG = 'attached_file';
export const SUMMARY_TAG = 'conversation_summary';
export const COMPACT_ACK = 'Understood. I have the summary of our earlier conversation and will continue from it.';
/** Hidden assistant note so a chat that now ends on the fork point still starts a fresh turn. */
export const FORK_ACK = 'Understood. Messages after this point were archived; I will continue from here.';
export const MODES = ['agent', 'ask', 'plan'];
const HIDDEN_USER_TEXT = new RegExp(`^<(${CONTEXT_TAG}|${FILE_TAG}|${SUMMARY_TAG}|${REVIEW_TAG})[\\s>]`);

const MODE_NOTES = {
  agent: 'Mode: Agent. Use any tool. Console tools that change things but are not destructive run without asking. Destructive ones, and code edits (edit_file, write_file, delete_file), wait for approval unless the user turned on auto-run. Host shell (run_command) and pull requests always wait for approval. With auto-run on, finish a change that edited files with report_changes so the user can accept or reject it as a whole.',
  ask: "Mode: Ask. Only read-only tools are available. Answer and explain; don't propose to run or change anything unless asked how.",
  plan: 'Mode: Plan. Only read-only tools are available. Investigate first, then reply with a concrete, numbered plan: what to change or run, in what order, which files, jobs or designs it touches, and how to check it worked. Track the steps with todo_write. Don\'t carry the plan out; the user switches to Agent mode for that.',
};

const TODO_TOOL = {
  name: 'todo_write',
  description: 'Keep a short to-do list for multi-step work, shown pinned in the chat. Send the whole list each time, with each item pending, in_progress or completed. Use it for tasks with 3 or more steps; skip it for quick questions. Before your final reply, send it once more with every finished item completed (and any you dropped removed): the list stays pinned until all items are completed.',
  inputSchema: {
    type: 'object',
    properties: {
      todos: {
        type: 'array',
        items: {
          type: 'object',
          properties: { content: { type: 'string' }, status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] } },
          required: ['content', 'status'],
        },
      },
    },
    required: ['todos'],
  },
  annotations: { readOnlyHint: true },
};

const WEB_TOOLS = [
  { type: 'web_search_20250305', name: 'web_search', max_uses: 5 },
  { type: 'web_fetch_20250910', name: 'web_fetch', max_uses: 5 },
];

const CURSOR_NOTE = "You're running inside the Robot Lab chat panel, reached through Cursor. Your tools are this panel's tools, called through the MCP tool on the custom-user-tools server; there is no file editing or shell here beyond what those tools do. The user sees your replies rendered as Markdown in the panel.";

const COMPACT_PROMPT = 'Summarize our conversation so far so it can continue in a fresh context. Include what I asked for, what you found (exact ids, file paths with line numbers, scores and other numbers), what was decided or done (including every tool action that changed something), and what is still open. Write it as working notes to yourself, with no preamble.';

/** MCP tool listings in the Anthropic tool format, with the last one marked for prompt caching. */
export function toModelTools(mcpTools) {
  const tools = mcpTools.map((t) => {
    const { $schema, ...schema } = t.inputSchema || { type: 'object', properties: {} };
    return {
      name: t.name,
      description: [t.title, t.description].filter(Boolean).join(': ').slice(0, 4000),
      input_schema: { type: 'object', properties: {}, ...schema },
    };
  });
  if (tools.length) tools[tools.length - 1].cache_control = { type: 'ephemeral' };
  return tools;
}

/** MCP result parts (text and images, in order) as Anthropic tool_result content blocks. */
export function toModelContent(parts) {
  let budget = MAX_RESULT_CHARS;
  return parts.map((p) => {
    if (p.type === 'image') return { type: 'image', source: { type: 'base64', media_type: p.mimeType, data: p.data } };
    const text = clip(p.text, Math.max(200, budget)) || ' ';
    budget -= text.length;
    return { type: 'text', text };
  });
}

/** Read-only tools run straight away; everything else waits for the user. */
export function needsApproval(tool) {
  return !tool?.annotations?.readOnlyHint;
}

/**
 * Whether a call waits for the user. In Agent mode a tool that declares it isn't destructive
 * (the undoable console tools) runs without asking, auto-run approves the rest, and alwaysAsk
 * tools (shell, PRs) always ask. Missing annotations count as destructive, as in MCP.
 */
export function asksFirst(tool, session) {
  if (!needsApproval(tool)) return false;
  if (tool?.alwaysAsk || session.mode !== 'agent') return true;
  return !(session.autoRun || tool?.annotations?.destructiveHint === false);
}

/** The tools a mode offers: everything in Agent mode, read-only ones in Ask and Plan. */
export function toolsForMode(tools, mode) {
  return mode === 'agent' ? tools : tools.filter((t) => !needsApproval(t));
}

/** One line per robots/<dir>/robot.yaml, from its top-level id, display_name, engine and description. */
function robotLines() {
  const dir = path.join(REPO_DIR, 'robots');
  if (!fs.existsSync(dir)) return [];
  const lines = [];
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name, 'robot.yaml');
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    const key = (k) => text.match(new RegExp(`^${k}:\\s*"?(.*?)"?\\s*$`, 'm'))?.[1];
    lines.push(`- **${key('id') ?? name}** (${key('display_name') ?? name}, engine ${key('engine') ?? '?'}, manifest robots/${name}/robot.yaml): ${key('description') ?? ''}`);
  }
  return lines;
}

/** One line per skills/<name>/SKILL.md, from its front matter's name and description. */
export function skillLines(dir = path.join(REPO_DIR, 'skills')) {
  if (!fs.existsSync(dir)) return [];
  const lines = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const file = path.join(dir, name, 'SKILL.md');
    if (!fs.existsSync(file)) continue;
    const front = fs.readFileSync(file, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
    const key = (k) => front.match(new RegExp(`^${k}:\\s*(.*?)\\s*$`, 'm'))?.[1];
    lines.push(`- **${key('name') ?? name}** (skills/${name}/SKILL.md): ${key('description') ?? ''}`);
  }
  return lines;
}

function webNote(on, supported) {
  if (on && supported) return 'Web search and fetch are on for this chat.';
  if (!supported) return "Web search isn't available on this model. If the user needs the web, tell them to pick a Claude or Cursor model in the model picker and turn on web search with the globe button or /web.";
  return 'Web search is off for this chat. If the user asks for something on the web, tell them to turn it on with the globe button under the message box or by typing /web, then ask again.';
}

function systemPrompt(tools, mode, web) {
  const base = fs.existsSync(config.promptFile) ? fs.readFileSync(config.promptFile, 'utf8') : '';
  const today = new Date().toISOString().slice(0, 10);
  const gated = tools.filter((t) => asksFirst(t, { mode: 'agent' })).map((t) => t.name).join(', ');
  const robots = robotLines();
  const skills = skillLines();
  const { instructions } = loadSettings();
  const stable = [
    base,
    robots.length ? `## Robots registered now\n${robots.join('\n')}` : '',
    skills.length
      ? `## Skills\nWritten procedures for recurring jobs. When a request matches one, read its SKILL.md with read_file before starting and follow it.\n${skills.join('\n')}`
      : '',
    instructions ? `## The user's standing instructions\n${instructions}` : '',
    `Today is ${today}.${gated ? ` Tools that wait for the user's approval in Agent mode when auto-run is off: ${gated}.` : ''}`,
  ].filter(Boolean).join('\n\n');
  return [
    { type: 'text', text: stable, cache_control: { type: 'ephemeral' } },
    { type: 'text', text: `${MODE_NOTES[mode]}\n\n${web}` },
  ];
}

function contextBlock(context) {
  if (!context || typeof context !== 'object') return null;
  const lines = Object.entries(context)
    .filter(([, v]) => v != null && v !== '')
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
  return lines.length ? { type: 'text', text: `<${CONTEXT_TAG}>\n${lines.join('\n')}\n</${CONTEXT_TAG}>` } : null;
}

/** @-mentioned repo files as text blocks; a file that can't be read becomes a note saying why. */
export function attachmentBlocks(paths) {
  return [...new Set(paths)].slice(0, 20).map((p) => {
    try {
      const f = fileForViewer(p);
      return { type: 'text', text: `<${FILE_TAG} path="${f.path}">\n${clip(f.text, ATTACH_CHARS)}\n</${FILE_TAG}>` };
    } catch (e) {
      return { type: 'text', text: `<${FILE_TAG} path="${p}" error="true">\nCould not attach: ${e.code === 'ENOENT' ? 'no such file' : e.message}\n</${FILE_TAG}>` };
    }
  });
}

/**
 * Make the history valid to send again after an interrupted turn: tool calls
 * without results get a "cancelled" result, and the next user content joins
 * a trailing user message instead of following it.
 */
export function appendUserContent(messages, content) {
  const last = messages[messages.length - 1];
  if (last?.role === 'assistant') {
    const open = last.content.filter((b) => b.type === 'tool_use');
    if (open.length) {
      messages.push({
        role: 'user',
        content: open.map((b) => ({ type: 'tool_result', tool_use_id: b.id, content: 'Cancelled by the user.', is_error: true })),
      });
    }
  }
  const tail = messages[messages.length - 1];
  if (tail?.role === 'user') tail.content.push(...content);
  else messages.push({ role: 'user', content });
}

/** Index of the message holding each thing the user typed, in order (page context, files and summaries aren't turns). */
export function turnStarts(messages) {
  const out = [];
  messages.forEach((m, i) => {
    if (m.role !== 'user') return;
    for (const b of m.content) if (b.type === 'text' && !HIDDEN_USER_TEXT.test(b.text)) out.push(i);
  });
  return out;
}

/** Drop user turn `turn` and everything after it, so the chat can go on from an edited message. */
export function rewind(session, turn) {
  const starts = turnStarts(session.messages);
  if (!Number.isInteger(turn) || turn < 0 || turn >= starts.length) {
    throw Object.assign(new Error(`no message ${turn} to go back to`), { status: 400 });
  }
  session.messages = session.messages.slice(0, starts[turn]);
  session.todos = [];
  dropAgent(session.id);
}

/** Blocks that close the previous assistant turn, so a fork keeps them with that turn. */
const PRIOR_RESULT = new Set(['tool_result', 'web_search_tool_result', 'web_fetch_tool_result']);

/**
 * Split `messages` at user turn `turn` (the same index rewind uses).
 * `above` keeps that message and everything before it; `below` keeps it and everything after.
 * Tool results that share the message stay on the earlier side, so a call is never split from its result.
 * The message's own text stays on the kept side either way. Returns deep copies; the cut is what to archive.
 */
export function forkMessages(messages, turn, keep) {
  if (keep !== 'above' && keep !== 'below') {
    throw Object.assign(new Error('keep must be above or below'), { status: 400 });
  }
  const starts = turnStarts(messages);
  if (!Number.isInteger(turn) || turn < 0 || turn >= starts.length) {
    throw Object.assign(new Error(`no message ${turn} to fork at`), { status: 400 });
  }
  const at = starts[turn];
  const msg = messages[at];
  const prior = [];
  const point = [];
  for (const block of msg.content) (PRIOR_RESULT.has(block.type) ? prior : point).push(block);
  if (!point.length) throw Object.assign(new Error('nothing to keep at this message'), { status: 400 });
  const head = messages.slice(0, at);
  const tail = messages.slice(at + 1);
  let kept;
  let cut;
  if (keep === 'above') {
    kept = [...head, msg];
    cut = tail;
  } else {
    const earlier = head.slice();
    if (prior.length) {
      const last = earlier[earlier.length - 1];
      if (last?.role === 'user') earlier[earlier.length - 1] = { ...last, content: [...last.content, ...prior] };
      else earlier.push({ role: 'user', content: prior });
    }
    kept = [{ ...msg, content: point }, ...tail];
    cut = earlier;
  }
  if (!cut.length) {
    throw Object.assign(new Error(
      keep === 'above' ? 'nothing below this message to archive' : 'nothing above this message to archive',
    ), { status: 400 });
  }
  const clone = (v) => JSON.parse(JSON.stringify(v));
  return { kept: clone(kept), cut: clone(cut) };
}

/**
 * Keep one side of `session` and move the other into `archive` (a new session that already has an id).
 * The fork-point message stays in `session`. Keeping the earlier side adds a short assistant note so the
 * next message starts a new turn instead of joining the one that was forked.
 */
/**
 * Fork at stored message `at`. A user turn keeps the existing turn rules.
 * Any other message stays on the kept side; tool results that belong to a
 * call on that message stay with the earlier side.
 */
export function forkAtMessage(messages, at, keep) {
  if (keep !== 'above' && keep !== 'below') {
    throw Object.assign(new Error('keep must be above or below'), { status: 400 });
  }
  if (!Number.isInteger(at) || at < 0 || at >= messages.length) {
    throw Object.assign(new Error(`no message ${at} to fork at`), { status: 400 });
  }
  const turn = turnStarts(messages).indexOf(at);
  if (turn >= 0) return forkMessages(messages, turn, keep);

  const clone = (v) => JSON.parse(JSON.stringify(v));
  let kept;
  let cut;
  if (keep === 'above') {
    kept = messages.slice(0, at + 1);
    const next = messages[at + 1];
    if (next && next.role === 'user') {
      const prior = [];
      const rest = [];
      for (const block of next.content) (PRIOR_RESULT.has(block.type) ? prior : rest).push(block);
      if (prior.length) kept = [...kept, { role: 'user', content: prior }];
      cut = rest.length ? [{ ...next, content: rest }, ...messages.slice(at + 2)] : messages.slice(at + 2);
    } else {
      cut = messages.slice(at + 1);
    }
  } else {
    kept = messages.slice(at);
    cut = messages.slice(0, at);
  }
  if (!kept.length) throw Object.assign(new Error('nothing to keep at this message'), { status: 400 });
  if (!cut.length) {
    throw Object.assign(new Error(
      keep === 'above' ? 'nothing below this message to archive' : 'nothing above this message to archive',
    ), { status: 400 });
  }
  return { kept: clone(kept), cut: clone(cut) };
}

export function applyFork(session, archive, { turn, at, keep }) {
  const { kept, cut } = Number.isInteger(at)
    ? forkAtMessage(session.messages, at, keep)
    : forkMessages(session.messages, turn, keep);
  const holds = keep === 'above' ? 'below' : 'above';
  const sourceTitle = (session.title || 'Untitled').trim() || 'Untitled';
  archive.title = `${holds === 'above' ? 'Earlier' : 'Later'}: ${sourceTitle}`.slice(0, 120);
  archive.archived = true;
  archive.forkedFrom = session.id;
  archive.sourceTitle = sourceTitle;
  archive.holds = holds;
  archive.messages = cut;
  archive.usage = {};
  for (const key of ['model', 'mode', 'web', 'autoRun']) {
    if (session[key] !== undefined) archive[key] = session[key];
  }
  if (session.params) archive.params = JSON.parse(JSON.stringify(session.params));
  if (session.jobs) archive.jobs = JSON.parse(JSON.stringify(session.jobs));
  session.messages = kept;
  if (keep === 'above') {
    session.messages.push({ role: 'assistant', content: [{ type: 'text', text: FORK_ACK }] });
    session.todos = [];
  }
  delete session.context;
  session.forks = [...(session.forks || []), { id: archive.id, title: archive.title, holds }];
  dropAgent(session.id);
}

/** The history with a cache breakpoint on its last block, without touching the stored copy. */
function withCacheBreakpoint(messages) {
  const out = messages.slice();
  const last = out[out.length - 1];
  if (!last || last.role !== 'user') return out;
  const content = last.content.slice();
  content[content.length - 1] = { ...content[content.length - 1], cache_control: { type: 'ephemeral' } };
  out[out.length - 1] = { ...last, content };
  return out;
}

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max)}\n… [${text.length - max} more characters cut]` : text;
}

function addUsage(session, usage) {
  for (const [k, v] of Object.entries(usage)) if (typeof v === 'number') session.usage[k] = (session.usage[k] || 0) + v;
}

/** What a web_search or web_fetch result block shows in the panel. */
export function serverResultText(block) {
  const c = block.content;
  if (!Array.isArray(c) && c?.type?.endsWith('_error')) return { ok: false, text: `Failed: ${c.error_code}` };
  if (block.type === 'web_search_tool_result') {
    return { ok: true, text: (c || []).map((r) => `${r.title}\n${r.url}`).join('\n\n') || 'No results.' };
  }
  if (block.type === 'web_fetch_tool_result') {
    const doc = c?.content;
    return { ok: true, text: [doc?.title, c?.url].filter(Boolean).join('\n') || 'Fetched.' };
  }
  return { ok: true, text: '' };
}

/** Session choices for this turn: model, mode, model options, web and auto-run, each kept on the session for next time. */
export function applyOptions(session, options = {}) {
  if (typeof options.model === 'string' && options.model) session.model = options.model;
  if (MODES.includes(options.mode)) session.mode = options.mode;
  if (options.params && typeof options.params === 'object') {
    session.params = Object.fromEntries(Object.entries(options.params).filter(([k, v]) => typeof k === 'string' && typeof v === 'string'));
  }
  if (typeof options.effort === 'string') session.params = { ...session.params, effort: options.effort };
  if (typeof options.web === 'boolean') session.web = options.web;
  if (typeof options.autoRun === 'boolean') session.autoRun = options.autoRun;
  session.mode ||= 'agent';
}

async function prepare(session, tools) {
  session.model = await resolveModel(session.model);
  const info = await modelInfo(session.model);
  const params = requestParams(info, session.params?.effort ?? session.effort);
  const cursor = info.engine === 'cursor' ? cursorSelection(info, session.params) : null;
  const listed = toolsForRole(toolsForMode(await tools.listTools(), session.mode), session.role, session.godMode);
  const own = session.mode === 'agent' ? [TODO_TOOL, REPORT_TOOL] : [TODO_TOOL];
  const byName = new Map([...listed, ...own].map((t) => [t.name, t]));
  const modelTools = [...toModelTools([...listed, ...own]), ...(session.web && info.web ? WEB_TOOLS : [])];
  const web = `${webNote(session.web, info.web)}\n\n${roleNote(session.role)}`;
  return { info, params, cursor, listed, own, byName, modelTools, system: systemPrompt(listed, session.mode, web) };
}

/** Replace the history with a model-written summary, keeping usage and to-dos. */
async function compactWith(session, { info, params, cursor, modelTools, system }, signal) {
  if (!session.messages.length) return false;
  let summary;
  if (cursor) {
    const prompt = `<conversation>\n${transcript(session.messages)}\n</conversation>\n\n${COMPACT_PROMPT}`;
    summary = (await cursorComplete({ selection: cursor.selection, prompt })).trim();
    dropAgent(session.id);
  } else if (info.engine === 'openai') {
    const messages = session.messages.map((m) => ({ ...m, content: m.content.slice() }));
    appendUserContent(messages, [{ type: 'text', text: COMPACT_PROMPT }]);
    const reply = await streamChat({ api: info.api, model: info.id, system: system.map((b) => b.text).join('\n\n'), messages, callMeta: session.callMeta, signal });
    addUsage(session, reply.usage);
    summary = reply.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
  } else {
    const messages = session.messages.map((m) => ({ ...m, content: m.content.slice() }));
    appendUserContent(messages, [{ type: 'text', text: COMPACT_PROMPT }]);
    const reply = await streamMessage({
      apiKey: config.anthropicKey,
      model: session.model,
      maxTokens: Math.min(info.maxOutput, 16_000),
      system,
      tools: modelTools,
      toolChoice: { type: 'none' },
      outputConfig: params.outputConfig,
      messages,
      signal,
    });
    addUsage(session, reply.usage);
    summary = reply.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
  }
  if (!summary) throw new Error('the model returned an empty summary');
  session.messages = [
    { role: 'user', content: [{ type: 'text', text: `<${SUMMARY_TAG}>\n${summary}\n</${SUMMARY_TAG}>` }] },
    { role: 'assistant', content: [{ type: 'text', text: COMPACT_ACK }] },
  ];
  session.context = { used: 0, limit: cursor?.context ?? info.context ?? DEFAULT_CONTEXT };
  session.callMeta = {};
  return true;
}

/** The effort to send a directly-run OpenAI, Google or xAI model: the chosen one if it offers it, else its default. */
export function directEffort(info, params = {}) {
  const option = info.options?.find((o) => o.id === 'effort');
  if (!option) return undefined;
  return option.values.some((v) => v.value === params.effort) ? params.effort : option.default;
}

/** A to-do list from the model or the page: items with text, each pending, in_progress or completed. */
export function cleanTodos(todos) {
  return (Array.isArray(todos) ? todos : [])
    .filter((t) => t && typeof t.content === 'string')
    .map((t) => ({ content: t.content, status: ['in_progress', 'completed'].includes(t.status) ? t.status : 'pending' }));
}

/** A tool call that gives way to Stop: MCP servers keep working on it, but the turn doesn't wait for them. */
function untilStopped(work, signal) {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('stopped'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('stopped'));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** Run one tool call the model asked for: approval when needed, the to-do list, or the tool itself. */
async function runTool(call, { session, byName, tools, emit, approve, signal }) {
  const tool = byName.get(call.name);
  // Edits always get a preview: it carries the diff to the panel and fails an edit that can't apply.
  // A tool's own check (run_command's why_no_tool) fails a call the same way, before anyone is asked.
  const edit = Boolean(tool) && EDIT_TOOLS.has(call.name);
  const preview = tool?.alwaysAsk || edit ? previewChange(call.name, call.input) : null;
  const problem = preview?.error ?? tool?.check?.(call.input) ?? null;
  const gated = asksFirst(tool, session) && !problem;
  // Work auto-run does (not what the user approved call by call) goes on the review card.
  const reviewed = session.mode === 'agent' && Boolean(session.autoRun) && !gated && needsApproval(tool);
  emit({ type: 'tool_call', id: call.id, name: call.name, input: call.input, approval: gated ? 'pending' : 'auto', ...(preview && !preview.error ? { preview } : {}) });
  let out;
  if (GOD_TOOLS.has(call.name) && !session.godMode) {
    out = { text: 'set_lab_auth is only available in god mode.', isError: true };
  } else if (session.role === 'user' && PRODUCTION_TOOLS.has(call.name)) {
    out = { text: `${call.name} is not available for a user. Open a pull request with create_pull_request instead.`, isError: true };
  } else if (!tool) {
    out = { text: `${call.name} isn't available${session.mode === 'agent' ? '' : ` in ${session.mode} mode; the user can switch to Agent mode for it`}.`, isError: true };
  } else if (problem) {
    out = { text: problem, isError: true };
  } else if (call.name === TODO_TOOL.name) {
    session.todos = cleanTodos(call.input?.todos);
    emit({ type: 'todos', todos: session.todos });
    out = { text: 'To-do list updated.' };
  } else if (call.name === REPORT_TOOL.name) {
    if (session.review || session.autoRun) noteReport(session, call.input);
    out = { text: session.autoRun ? 'Noted; the user sees it on the review card when this answer ends.' : 'Auto-run is off, so there is no review card; the user approved each change as it happened.' };
  } else if (gated && !(await approve(call))) {
    out = { text: 'The user declined this tool call. Ask what they would like instead.', isError: true };
  } else {
    try {
      if (reviewed && edit) noteFile(session, call.input.path);
      const args = GOD_TOOLS.has(call.name) ? { ...call.input, lab_token: session.labToken || '' } : call.input;
      out = await untilStopped(tools.callTool(call.name, args), signal);
    } catch (e) {
      out = { text: `Tool failed: ${e.message}`, isError: true };
    }
    if (reviewed && !edit && !out.isError) noteAction(session, call.name, call.input);
  }
  if (signal?.aborted) throw signal.reason ?? new Error('stopped');
  if (!out.isError && out.text && noteJobs(session, call.name, out.text)) emit({ type: 'jobs', jobs: watchedJobs(session) });
  const pics = out.images || [];
  emit({
    type: 'tool_result', id: call.id, ok: !out.isError, text: clip(out.text, UI_RESULT_CHARS),
    ...(pics.length ? { images: pics.map((p) => `data:${p.mimeType};base64,${p.data}`) } : {}),
  });
  return { ...out, modelContent: pics.length ? toModelContent(out.parts) : (clip(out.text, MAX_RESULT_CHARS) || '(no output)') };
}

export async function compactSession({ session, tools, signal }) {
  applyOptions(session);
  return compactWith(session, await prepare(session, tools), signal);
}

/**
 * Run one user turn to completion: stream the model, run the tools it asks
 * for (asking `approve` first where needed), and loop until it stops.
 * `emit` receives the UI events; `session` is mutated and should be saved after.
 * Messages pushed onto `inbox` while it runs (send now) join the next model
 * call, after the current step's tool results; one arriving as the model
 * finishes keeps the turn going.
 */
export async function runTurn({ session, text, context, options, attachments = [], images = [], tools, emit, approve, signal, inbox = [] }) {
  applyOptions(session, options);
  if (options?.rewind != null) rewind(session, options.rewind);
  const prep = await prepare(session, tools);
  const { info, params, cursor, listed, own, byName, modelTools, system } = prep;
  holdReview(session);
  const web = Boolean(session.web && info.web);
  const effort = info.engine === 'openai' ? directEffort(info, session.params) : params.effort;
  emit({ type: 'settings', model: session.model, engine: info.engine, mode: session.mode, params: cursor?.selection.params ?? (effort ? [{ id: 'effort', value: effort }] : []), web });

  const limit = cursor?.context ?? info.context ?? DEFAULT_CONTEXT;
  if (session.context?.used > COMPACT_AT * limit) {
    emit({ type: 'status', text: 'Compacting the conversation to make room…' });
    if (await compactWith(session, prep, signal)) emit({ type: 'compacted' });
  }

  const ctx = contextBlock(context);
  noteContext(session, context);
  let updates = null;
  try {
    updates = updatesBlock(await jobUpdates(session));
  } catch (e) {
    console.warn(`job updates for chat ${session.id} failed: ${e.message}`);
  }
  emit({ type: 'jobs', jobs: watchedJobs(session) });
  const files = attachmentBlocks(attachments);
  const imageBlocks = (list) => list.map((img) => ({ type: 'image', source: { type: 'base64', media_type: img.media_type, data: img.data } }));
  const pictures = imageBlocks(images);
  const takeInbox = () => inbox.splice(0).flatMap((m) => {
    emit({ type: 'user', text: m.text, ...(m.attachments?.length ? { files: m.attachments } : {}),
      ...(m.images?.length ? { images: m.images.map((i) => `data:${i.media_type};base64,${i.data}`) } : {}) });
    return [...attachmentBlocks(m.attachments || []), ...imageBlocks(m.images || []), { type: 'text', text: m.text }];
  });
  const decision = takeReviewNote(session);
  const before = session.messages.length;
  appendUserContent(session.messages, [...(ctx ? [ctx] : []), ...(updates ? [updates] : []), ...(decision ? [decision] : []), ...files, ...pictures, { type: 'text', text }]);
  if (!session.title) session.title = text.replace(/\s+/g, ' ').trim().slice(0, 80);
  const toolEnv = { session, byName, tools, emit, approve, signal };

  if (cursor) {
    await runCursorTurn({
      session,
      before,
      selection: cursor.selection,
      contextLimit: cursor.context,
      preamble: [...system.map((b) => b.text), CURSOR_NOTE].join('\n\n'),
      userText: [ctx?.text, updates?.text, decision?.text, ...files.map((f) => f.text), text].filter(Boolean).join('\n\n'),
      images,
      toolDefs: [...listed, ...own],
      web,
      runTool: (call) => runTool(call, toolEnv),
      emit,
      signal,
    });
    emit({ type: 'done', stop_reason: 'end_turn' });
    return;
  }

  const serverCalls = new Map();
  const onText = (delta) => emit({ type: 'text', text: delta });
  const onThinking = (delta) => emit({ type: 'thinking', text: delta });
  for (let step = 0; step < config.maxSteps; step++) {
    const reply = info.engine === 'openai'
      ? await streamChat({
        api: info.api,
        model: info.id,
        system: system.map((b) => b.text).join('\n\n'),
        messages: session.messages,
        tools: [...listed, ...own],
        effort: directEffort(info, session.params),
        callMeta: session.callMeta,
        signal,
        onText,
        onThinking,
      })
      : await streamMessage({
        apiKey: config.anthropicKey,
        model: session.model,
        maxTokens: params.maxTokens,
        thinking: params.thinking,
        outputConfig: params.outputConfig,
        system,
        tools: modelTools,
        messages: withCacheBreakpoint(session.messages),
        signal,
        onText,
        onThinking,
        onBlock: (b) => {
          if (b.type === 'server_tool_use') {
            serverCalls.set(b.id, b);
            emit({ type: 'tool_call', id: b.id, name: b.name, input: b.input, approval: 'auto' });
          } else if (b.tool_use_id && serverCalls.has(b.tool_use_id)) {
            emit({ type: 'tool_result', id: b.tool_use_id, ...serverResultText(b) });
          }
        },
      });
    if (reply.callMeta && Object.keys(reply.callMeta).length) session.callMeta = { ...session.callMeta, ...reply.callMeta };
    const ended = reply.stop_reason !== 'tool_use' && reply.stop_reason !== 'pause_turn';
    // A reply that stopped mid tool call (output limit, refusal) never runs it, so its half-written call isn't kept.
    const content = ended ? reply.content.filter((b) => b.type !== 'tool_use') : reply.content;
    if (content.length) session.messages.push({ role: 'assistant', content });
    addUsage(session, reply.usage);
    const u = reply.usage;
    session.context = { used: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0), limit };
    emit({ type: 'usage', usage: session.usage, context: session.context });

    if (reply.stop_reason === 'pause_turn') continue;
    const calls = reply.content.filter((b) => b.type === 'tool_use');
    if (ended || !calls.length) {
      const steered = takeInbox();
      if (steered.length) {
        appendUserContent(session.messages, steered);
        continue;
      }
      const note = reply.stop_reason === 'max_tokens' ? 'The reply hit the output limit; say "continue" to carry on, or raise the effort.' : undefined;
      if (note) saveNote(session, note);
      emit({ type: 'done', stop_reason: reply.stop_reason, ...(note ? { note } : {}) });
      return;
    }

    const results = [];
    for (const call of calls) {
      const out = await runTool(call, toolEnv);
      results.push({ type: 'tool_result', tool_use_id: call.id, content: out.modelContent, ...(out.isError ? { is_error: true } : {}) });
    }
    session.messages.push({ role: 'user', content: [...results, ...takeInbox()] });
  }
  const note = `Stopped after ${config.maxSteps} steps; say "continue" to carry on.`;
  saveNote(session, note);
  emit({ type: 'done', stop_reason: 'max_steps', note });
}

/** A note on why the answer ended, kept in the chat so it's still there after a reload. */
function saveNote(session, note) {
  const block = { type: 'text', text: `\n\n${note}` };
  const last = session.messages[session.messages.length - 1];
  if (last?.role === 'assistant') last.content.push(block);
  else session.messages.push({ role: 'assistant', content: [block] });
}
