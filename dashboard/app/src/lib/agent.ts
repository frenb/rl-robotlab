import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RunStatus } from './api';
import { live } from './live';

/** The agent bridge runs on this machine (agent/, `npm start`), not in the dashboard container. */
export const AGENT_URL = localStorage.getItem('agentUrl') || 'http://127.0.0.1:8790';
const SESSION_KEY = 'agentSession';
const HIDDEN_USER = /^<(page_context|job_updates|attached_file|conversation_summary|review_decision)[\s>]/;
const SUMMARY_PREFIX = '<conversation_summary>';
const COMPACT_ACK = 'Understood. I have the summary of our earlier conversation and will continue from it.';
/** Keep in sync with FORK_ACK in agent/src/agent.js. Hidden; the panel shows a banner instead. */
const FORK_ACK = 'Understood. Messages after this point were archived; I will continue from here.';

export interface AgentStatus {
  ok: boolean;
  model: string;
  key: boolean;
  anthropic: boolean;
  /** `ok`, `off` (no CURSOR_API_KEY) or why Cursor's models can't be listed. */
  cursor: string;
  /** Per direct provider: `ok`, `off`, or why that provider's models can't be listed. */
  providers?: Record<string, string>;
  tools: number;
  mcp: 'ok' | 'error';
  error?: string;
  /** `docker compose -p <project> restart agent` for the stack this bridge runs in. */
  restart?: string;
}

const RESTART_KEY = 'agentRestart';

/** How to restart SMART-E: the command the bridge last reported (it knows its compose project), else the default install's. */
export function agentRestartCommand(status?: AgentStatus): string {
  if (status?.restart) {
    if (localStorage.getItem(RESTART_KEY) !== status.restart) localStorage.setItem(RESTART_KEY, status.restart);
    return status.restart;
  }
  return localStorage.getItem(RESTART_KEY) || 'docker compose -p rl-robotlab restart agent';
}

/** One setting a model offers (effort, context, fast...), from Cursor's catalog or the Anthropic API. */
export interface ModelOption {
  id: string;
  label: string;
  kind: 'select' | 'toggle';
  /** `max`: only available in Max Mode. */
  values: { value: string; label: string; max?: boolean }[];
  default?: string;
}

export interface AgentModel {
  id: string;
  name: string;
  description?: string;
  /** Who makes it, for grouping in the picker; `Auto` for Cursor's automatic choice. */
  provider: string;
  /** What runs it: the Anthropic API, an OpenAI-style API (OpenAI, Google, xAI), or Cursor through @cursor/sdk. */
  engine: 'anthropic' | 'openai' | 'cursor';
  /** For the `openai` engine: which provider's API. */
  api?: 'openai' | 'google' | 'xai';
  /** Null when Cursor's catalog doesn't say. */
  context: number | null;
  thinking: 'adaptive' | 'enabled' | null;
  web: boolean;
  images: boolean;
  options: ModelOption[];
}

export type Mode = 'agent' | 'ask' | 'plan';

/** The composer's choices, sent with every message and kept on the chat. */
export interface ChatPrefs {
  model: string;
  mode: Mode;
  /** Chosen value per model option id; options a model doesn't have are ignored. */
  params: Record<string, string>;
  web: boolean;
  /** Agent mode: tools that change things run without asking, code edits included (not shell or PRs). */
  autoRun: boolean;
}

export interface AgentSessionSummary {
  id: string;
  title: string;
  created: string;
  updated: string;
  /** Set on a chat that holds the side cut off another chat. */
  archived?: boolean;
}

/** One archived side of a chat, linked from the chat that kept the fork point. */
export interface ChatFork {
  id: string;
  title: string;
  /** Which side this archive holds. The fork-point message stayed in the other chat. */
  holds: 'above' | 'below';
}

export type Approval = 'auto' | 'pending' | 'approved' | 'declined';
/** What a code edit (edit_file, write_file, delete_file) would change, shown on its approval card. */
export interface EditPreview { path: string; kind: 'edit' | 'create' | 'overwrite' | 'delete'; diff: string; added: number; removed: number }
export interface Todo { content: string; status: 'pending' | 'in_progress' | 'completed' }
/** What auto-run changed since the user last accepted or rejected, shown as one card when an answer ends. */
export interface ChatReview {
  reports: { title: string; purpose: string; changes: { path: string; what: string }[] }[];
  files: (Omit<EditPreview, 'kind'> & { kind: 'edit' | 'create' | 'delete'; restorable: boolean; what?: string })[];
  actions: { name: string; input: string }[];
}
export interface ContextUse { used: number; limit: number }
export interface ImageAttachment { media_type: string; data: string }

export type ChatItem =
  | { kind: 'user'; text: string; turn: number; at?: number; images?: string[]; files?: string[] }
  | { kind: 'text'; text: string; at?: number }
  | { kind: 'thinking'; text: string; at?: number }
  | { kind: 'tool'; id: string; name: string; input: unknown; approval: Approval; preview?: EditPreview; result?: { ok: boolean; text: string; images?: string[] }; at?: number }
  | { kind: 'summary'; text: string; at?: number }
  | { kind: 'status'; text: string }
  /** A job this chat follows changed status while the chat was open (shown only, not sent to the model). */
  | { kind: 'job'; id: string; name: string | null; status: RunStatus | null; percent: number | null }
  | { kind: 'error'; text: string };

/** A queue job the chat follows (the bridge's ledger): ones it created, looked at, or had open on the page. */
export interface WatchedJob { id: string; name: string | null; status: RunStatus | null }

export interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

type Block =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string }
  | { type: 'image'; source: { media_type: string; data: string } }
  | { type: 'tool_use' | 'server_tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: string | ResultPart[]; is_error?: boolean }
  | { type: 'web_search_tool_result' | 'web_fetch_tool_result'; tool_use_id: string; content: unknown }
  | { type: string };

type ResultPart = { type: string; text?: string; source?: { media_type: string; data: string } };

interface StoredSession extends Partial<ChatPrefs> {
  id: string;
  effort?: string;
  title: string;
  usage: Usage;
  context?: ContextUse;
  todos?: Todo[];
  review?: ChatReview;
  running?: boolean;
  jobs?: Record<string, { name: string | null; status: RunStatus | null }>;
  messages: { role: 'user' | 'assistant'; content: Block[] }[];
  archived?: boolean;
  forkedFrom?: string;
  sourceTitle?: string;
  holds?: 'above' | 'below';
  forks?: ChatFork[];
  lastError?: string;
  lastErrorModel?: string | null;
}

/** Credit, quota and rejected-key failures, named for the model that hit them. */
export function creditMessage(text: string, model = ''): string {
  const raw = text.trim();
  if (/is out of credits\.|API key was rejected\./.test(raw)) return raw;
  const hay = `${model} ${raw}`.toLowerCase();
  const who = /claude|opus|sonnet|haiku|anthropic/.test(hay) ? 'Claude'
    : /\bgpt-|openai|\bo[1-9]\b/.test(hay) ? 'OpenAI'
    : /gemini|gemma|google/.test(hay) ? 'Google'
    : /grok|xai/.test(hay) ? 'xAI'
    : /cursor|composer/.test(hay) ? 'Cursor'
    : model || 'This model';
  if (/usage limit for|usage limits will reset/i.test(raw)) return raw;
  if (/out of credits?|credit balance|insufficient[_ ]quota|spending limit|quota exceeded|exceeded your current quota|resource_exhausted|billing|payment required|\b402\b|used all available credits/i.test(raw)) {
    return `${who} is out of credits. Switch to another model, or add credits, then send again.`;
  }
  if (/api key has expired|invalid api key|incorrect api key|api key not valid|unauthorized|authentication/i.test(raw)) {
    return `${who}'s API key was rejected. Update the key in .env, then restart SMART-E.`;
  }
  return raw;
}

let labToken = '';
/** Signed role token from /api/v1/session. The bridge trusts this, not a role the page invents. */
export function setLabToken(token: string) {
  labToken = token;
}

function labHeaders(extra?: HeadersInit): HeadersInit {
  return { 'content-type': 'application/json', ...(labToken ? { 'x-lab-token': labToken } : {}), ...extra };
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(AGENT_URL + path, { ...init, headers: labHeaders(init?.headers) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `${res.status} ${res.statusText}`);
  return body as T;
}

/** A repo text file through the bridge (same secret and size limits as its read_file tool). */
export function fetchRepoFile(path: string) {
  return call<{ path: string; abs: string; text: string }>(`/files?path=${encodeURIComponent(path)}`);
}

export function searchRepoFiles(q: string) {
  return call<string[]>(`/files/search?q=${encodeURIComponent(q)}`);
}

export function useAgentStatus(enabled: boolean) {
  return useQuery({
    queryKey: ['agent', 'status'],
    queryFn: () => call<AgentStatus>('/status'),
    enabled,
    retry: false,
    refetchInterval: (q) => (q.state.status === 'error' ? 5_000 : 30_000),
  });
}

export function useAgentModels(enabled: boolean) {
  return useQuery({
    queryKey: ['agent', 'models'],
    queryFn: () => call<{ default: string; source: 'cursor' | 'direct'; models: AgentModel[] }>('/models'),
    enabled,
    retry: false,
    staleTime: 10 * 60_000,
  });
}

export function useAgentSettings(enabled: boolean) {
  return useQuery({ queryKey: ['agent', 'settings'], queryFn: () => call<{ instructions: string }>('/settings'), enabled, retry: false });
}

export function saveAgentSettings(settings: { instructions: string }) {
  return call<{ instructions: string }>('/settings', { method: 'PUT', body: JSON.stringify(settings) });
}

export function useAgentSessions(enabled: boolean) {
  return useQuery({ queryKey: ['agent', 'sessions'], queryFn: () => call<AgentSessionSummary[]>('/sessions'), enabled, retry: false });
}

const DECLINED = 'The user declined';
const resultText = (c: string | ResultPart[]) =>
  typeof c === 'string' ? c : c.filter((p) => p.type === 'text').map((p) => p.text ?? '').join('\n');
const resultImages = (c: string | ResultPart[]) =>
  typeof c === 'string' ? [] : c.flatMap((p) => (p.type === 'image' && p.source ? [`data:${p.source.media_type};base64,${p.source.data}`] : []));

/** What a stored web_search / web_fetch result shows (the bridge sends the same text live). */
function serverResult(b: { type: string; content: unknown }): { ok: boolean; text: string } {
  const c = b.content as { type?: string; error_code?: string; url?: string; content?: { title?: string } } | { title: string; url: string }[];
  if (!Array.isArray(c) && c?.type?.endsWith('_error')) return { ok: false, text: `Failed: ${c.error_code}` };
  if (Array.isArray(c)) return { ok: true, text: c.map((r) => `${r.title}\n${r.url}`).join('\n\n') || 'No results.' };
  return { ok: true, text: [c?.content?.title, c?.url].filter(Boolean).join('\n') || 'Fetched.' };
}

/** A stored conversation as chat items: page context hidden, files and images on their message, tool results folded into their calls. */
export function toItems(session: StoredSession): ChatItem[] {
  const items: ChatItem[] = [];
  const tools = new Map<string, Extract<ChatItem, { kind: 'tool' }>>();
  let turn = 0;
  session.messages.forEach((m, at) => {
    const files: string[] = [];
    const images: string[] = [];
    for (const b of m.content) {
      if (b.type === 'text') {
        const text = (b as { text: string }).text;
        if (m.role === 'user') {
          if (text.startsWith(SUMMARY_PREFIX)) items.push({ kind: 'summary', text: text.replace(/^<conversation_summary>\n?|\n?<\/conversation_summary>$/g, ''), at });
          else if (text.startsWith('<attached_file')) files.push(/path="([^"]+)"/.exec(text)?.[1] ?? '?');
          else if (!HIDDEN_USER.test(text)) {
            items.push({ kind: 'user', text, turn: turn++, at, ...(files.length ? { files: files.splice(0) } : {}), ...(images.length ? { images: images.splice(0) } : {}) });
          }
        } else if (text.trim() && text !== COMPACT_ACK && text !== FORK_ACK) {
          const last = items[items.length - 1];
          if (last?.kind === 'text') {
            last.text += text;
            last.at = at;
          } else items.push({ kind: 'text', text, at });
        }
      } else if (b.type === 'image' && m.role === 'user') {
        const s = (b as Extract<Block, { type: 'image' }>).source;
        images.push(`data:${s.media_type};base64,${s.data}`);
      } else if (b.type === 'thinking') {
        const t = (b as { thinking: string }).thinking;
        if (t?.trim()) items.push({ kind: 'thinking', text: t, at });
      } else if (b.type === 'tool_use' || b.type === 'server_tool_use') {
        const u = b as { id: string; name: string; input: unknown };
        const item: ChatItem = { kind: 'tool', id: u.id, name: u.name, input: u.input, approval: 'auto', at };
        tools.set(u.id, item);
        items.push(item);
      } else if (b.type === 'tool_result') {
        const r = b as Extract<Block, { type: 'tool_result' }>;
        const item = tools.get(r.tool_use_id);
        if (!item) continue;
        const text = resultText(r.content);
        const imgs = resultImages(r.content);
        item.result = { ok: !r.is_error, text, ...(imgs.length ? { images: imgs } : {}) };
        if (text.startsWith(DECLINED)) item.approval = 'declined';
      } else if (b.type.endsWith('_tool_result')) {
        const r = b as { type: string; tool_use_id: string; content: unknown };
        const item = tools.get(r.tool_use_id);
        if (item) item.result = serverResult(r);
      }
    }
  });
  return items;
}

type AgentEvent =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown; approval: 'auto' | 'pending'; preview?: EditPreview }
  | { type: 'tool_result'; id: string; ok: boolean; text: string; images?: string[] }
  | { type: 'usage'; usage: Usage; context?: ContextUse }
  | { type: 'todos'; todos: Todo[] }
  | { type: 'jobs'; jobs: WatchedJob[] }
  | { type: 'status'; text: string }
  | { type: 'compacted' }
  | { type: 'settings' }
  | { type: 'done'; stop_reason: string; note?: string }
  | { type: 'error'; message: string }
  /** A message sent now, delivered to the model mid-answer. */
  | { type: 'user'; text: string; files?: string[]; images?: string[] }
  /** Messages sent now that the answer ended (or was interrupted) before taking; send them next. */
  | { type: 'unsent'; messages: { text: string; images?: ImageAttachment[] }[] };

/** What the bridge did with a message sent now: added to the running answer, or interrupted it to send next. */
export type SteerMode = 'inject' | 'interrupt';

function apply(items: ChatItem[], e: AgentEvent): ChatItem[] {
  const last = items[items.length - 1];
  switch (e.type) {
    case 'user': {
      const turn = items.filter((it) => it.kind === 'user').length;
      return [...items, { kind: 'user', text: e.text, turn, ...(e.files?.length ? { files: e.files } : {}), ...(e.images?.length ? { images: e.images } : {}) }];
    }
    case 'text':
      return last?.kind === 'text' ? [...items.slice(0, -1), { ...last, text: last.text + e.text }] : [...items, { kind: 'text', text: e.text }];
    case 'thinking':
      return last?.kind === 'thinking' ? [...items.slice(0, -1), { ...last, text: last.text + e.text }] : [...items, { kind: 'thinking', text: e.text }];
    case 'tool_call':
      return [...items, { kind: 'tool', id: e.id, name: e.name, input: e.input, approval: e.approval, ...(e.preview ? { preview: e.preview } : {}) }];
    case 'tool_result':
      return items.map((it) => (it.kind === 'tool' && it.id === e.id
        ? { ...it, result: { ok: e.ok, text: e.text, ...(e.images?.length ? { images: e.images } : {}) }, approval: it.approval === 'pending' ? (e.text.startsWith(DECLINED) ? 'declined' : 'approved') : it.approval }
        : it));
    case 'status':
      return [...items, { kind: 'status', text: e.text }];
    case 'compacted':
      return [...items, { kind: 'status', text: 'Earlier messages were summarised to make room.' }];
    case 'done':
      return e.note ? [...items, { kind: 'text', text: e.note }] : items;
    case 'error':
      return [...items, { kind: 'error', text: creditMessage(e.message) }];
    default:
      return items;
  }
}

export interface SendExtras {
  prefs: ChatPrefs;
  attachments?: string[];
  images?: ImageAttachment[];
  /** Replace user message `rewind` (and everything after it) with this one. */
  rewind?: number;
}

/**
 * One chat with the bridge: its items, streaming state, and the actions the panel needs.
 * `onUnsent` gets messages sent now that the answer didn't take, to send next.
 */
export function useAgentChat(onUnsent?: (messages: { text: string; images: ImageAttachment[] }[]) => void) {
  const qc = useQueryClient();
  const unsentHandler = useRef(onUnsent);
  unsentHandler.current = onUnsent;
  const [sessionId, setSessionId] = useState<string | null>(() => localStorage.getItem(SESSION_KEY));
  const [items, setItems] = useState<ChatItem[]>([]);
  const [usage, setUsage] = useState<Usage>({});
  const [context, setContext] = useState<ContextUse | null>(null);
  const [todos, setTodos] = useState<Todo[]>([]);
  const [review, setReview] = useState<ChatReview | null>(null);
  const [loadedPrefs, setLoadedPrefs] = useState<Partial<ChatPrefs> | null>(null);
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);
  const [lastErrorModel, setLastErrorModel] = useState<string | null>(null);
  const [forkMeta, setForkMeta] = useState<{ archived: boolean; forkedFrom?: string; sourceTitle?: string; holds?: 'above' | 'below'; forks: ChatFork[] }>({ archived: false, forks: [] });
  const abort = useRef<AbortController | null>(null);
  const resumeGen = useRef(0);
  const resumeTimer = useRef(0);
  // The jobs this chat follows, with the status last shown for each, so a live change can be announced once.
  const watched = useRef(new Map<string, WatchedJob>());
  const setWatched = (jobs: WatchedJob[]) => {
    watched.current = new Map(jobs.map((j) => [j.id, { ...j, status: watched.current.get(j.id)?.status ?? j.status }]));
  };

  useEffect(() => live.onRun((run, id) => {
    const job = watched.current.get(id);
    const status = run ? run.status : null;
    if (!job || status === job.status) return;
    job.status = status;
    if (run?.name) job.name = run.name;
    setItems((xs) => [...xs, { kind: 'job', id, name: job.name, status, percent: run ? run.percent_complete : null }]);
  }), []);

  const show = useCallback((s: StoredSession) => {
    setWatched(Object.entries(s.jobs ?? {}).map(([id, j]) => ({ id, name: j.name, status: j.status })));
    setItems(toItems(s));
    setUsage(s.usage || {});
    setContext(s.context ?? null);
    setTodos(s.todos ?? []);
    setReview(s.review ?? null);
    setForkMeta({
      archived: Boolean(s.archived),
      forkedFrom: s.forkedFrom,
      sourceTitle: s.sourceTitle,
      holds: s.holds,
      forks: s.forks ?? [],
    });
    setLastError(s.lastError ?? null);
    setLastErrorModel(s.lastErrorModel ?? null);
    const { model, mode, web, autoRun } = s;
    const params = s.params ?? (s.effort ? { effort: s.effort } : undefined);
    setLoadedPrefs(Object.fromEntries(Object.entries({ model, mode, params, web, autoRun }).filter(([, v]) => v !== undefined)));
  }, []);

  const resumeRunning = useCallback((id: string) => {
    const gen = ++resumeGen.current;
    setBusy(true);
    const tick = async () => {
      if (gen !== resumeGen.current) return;
      try {
        const s = await call<StoredSession>(`/sessions/${id}`);
        if (gen !== resumeGen.current) return;
        show(s);
        if (s.running) {
          resumeTimer.current = window.setTimeout(tick, 800);
          return;
        }
      } catch (e) {
        if (gen !== resumeGen.current) return;
        setLoadError((e as Error).message);
      }
      setBusy(false);
    };
    resumeTimer.current = window.setTimeout(tick, 400);
  }, [show]);

  const open = useCallback(async (id: string | null) => {
    abort.current?.abort();
    resumeGen.current += 1;
    window.clearTimeout(resumeTimer.current);
    setBusy(false);
    setReady(false);
    setSessionId(id);
    setItems([]);
    setUsage({});
    setContext(null);
    setTodos([]);
    setReview(null);
    setForkMeta({ archived: false, forks: [] });
    setLoadError(null);
    setLastError(null);
    setLastErrorModel(null);
    watched.current = new Map();
    if (id) localStorage.setItem(SESSION_KEY, id);
    else localStorage.removeItem(SESSION_KEY);
    if (!id) {
      setReady(true);
      return;
    }
    try {
      const s = await call<StoredSession>(`/sessions/${id}`);
      show(s);
      setReady(true);
      if (s.running) resumeRunning(id);
    } catch (e) {
      if ((e as Error).message === 'no such session') open(null);
      else {
        setLoadError((e as Error).message);
        setReady(true);
      }
    }
  }, [show, resumeRunning]);

  useEffect(() => {
    if (sessionId) open(sessionId);
    else setReady(true);
    return () => {
      abort.current?.abort();
      resumeGen.current += 1;
      window.clearTimeout(resumeTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const send = useCallback(async (text: string, pageContext: Record<string, unknown>, extras: SendExtras) => {
    let id = sessionId;
    setBusy(true);
    setLastError(null);
    setLastErrorModel(null);
    const imageUrls = (extras.images ?? []).map((i) => `data:${i.media_type};base64,${i.data}`);
    if (extras.rewind != null) setTodos([]);
    setItems((xs) => {
      const kept = extras.rewind == null ? xs : xs.slice(0, xs.findIndex((it) => it.kind === 'user' && it.turn === extras.rewind));
      const turn = kept.filter((it) => it.kind === 'user').length;
      return [...kept, {
        kind: 'user', text, turn,
        ...(extras.attachments?.length ? { files: extras.attachments } : {}),
        ...(imageUrls.length ? { images: imageUrls } : {}),
      }];
    });
    setReview(null);
    const ctrl = new AbortController();
    abort.current = ctrl;
    try {
      if (!id) {
        id = (await call<{ id: string }>('/sessions', { method: 'POST' })).id;
        setSessionId(id);
        localStorage.setItem(SESSION_KEY, id);
      }
      const post = () => fetch(`${AGENT_URL}/sessions/${id}/messages`, {
        method: 'POST',
        headers: labHeaders(),
        body: JSON.stringify({
          text,
          context: pageContext,
          options: { ...extras.prefs, ...(extras.rewind != null ? { rewind: extras.rewind } : {}) },
          attachments: extras.attachments ?? [],
          images: extras.images ?? [],
        }),
        signal: ctrl.signal,
      });
      let res = await post();
      // An answer this page isn't showing (another tab, or a stream that broke) still holds the chat: stop it and send this.
      if (res.status === 409) {
        await call(`/sessions/${id}/stop`, { method: 'POST' });
        setItems((xs) => [...xs, { kind: 'status', text: 'An earlier answer in this chat was still running where this page couldn\'t see it (perhaps waiting for an approval); stopped it to send this.' }]);
        res = await post();
      }
      if (!res.ok || !res.body) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `${res.status} ${res.statusText}`);
      }
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        let cut;
        while ((cut = buf.indexOf('\n')) >= 0) {
          const e = JSON.parse(buf.slice(0, cut)) as AgentEvent;
          buf = buf.slice(cut + 1);
          if (e.type === 'usage') {
            setUsage(e.usage);
            if (e.context) setContext(e.context);
          } else if (e.type === 'todos') setTodos(e.todos);
          else if (e.type === 'jobs') setWatched(e.jobs);
          else if (e.type === 'unsent') unsentHandler.current?.(e.messages.map((m) => ({ text: m.text, images: m.images ?? [] })));
          else setItems((xs) => apply(xs, e));
        }
      }
    } catch (e) {
      if (!ctrl.signal.aborted) setItems((xs) => [...xs, { kind: 'error', text: `Couldn't reach SMART-E: ${(e as Error).message}` }]);
      // Close the stream so the bridge ends the turn rather than keep it running unseen.
      ctrl.abort();
    } finally {
      const still = !id || localStorage.getItem(SESSION_KEY) === id;
      if (still && id) {
        try { show(await call<StoredSession>(`/sessions/${id}`)); } catch { /* keep the streamed transcript */ }
      }
      if (still) setBusy(false);
      qc.invalidateQueries({ queryKey: ['agent', 'sessions'] });
    }
  }, [sessionId, qc]);

  const stop = useCallback(() => {
    if (sessionId) call(`/sessions/${sessionId}/stop`, { method: 'POST' }).catch(() => {});
  }, [sessionId]);

  /** Replace the to-do list (tick items off, or [] to dismiss it); the model's next update replaces it again. */
  const editTodos = useCallback(async (next: Todo[]) => {
    setTodos(next);
    if (!sessionId) return;
    try {
      await call(`/sessions/${sessionId}/todos`, { method: 'PUT', body: JSON.stringify({ todos: next }) });
    } catch (e) {
      setItems((xs) => [...xs, { kind: 'error', text: `Couldn't update the to-dos: ${(e as Error).message}` }]);
    }
  }, [sessionId]);

  /** Send a message into the running answer; null when nothing is running any more (send it normally). */
  const steer = useCallback(async (text: string, attachments: string[], images: ImageAttachment[]): Promise<SteerMode | null> => {
    if (!sessionId) return null;
    try {
      const r = await call<{ mode: SteerMode }>(`/sessions/${sessionId}/steer`, { method: 'POST', body: JSON.stringify({ text, attachments, images }) });
      return r.mode;
    } catch {
      return null;
    }
  }, [sessionId]);

  const decide = useCallback(async (toolId: string, allow: boolean) => {
    if (!sessionId) return;
    setItems((xs) => xs.map((it) => (it.kind === 'tool' && it.id === toolId ? { ...it, approval: allow ? 'approved' : 'declined' } : it)));
    try {
      await call(`/sessions/${sessionId}/approve`, { method: 'POST', body: JSON.stringify({ id: toolId, allow }) });
    } catch (e) {
      setItems((xs) => [...xs, { kind: 'error', text: (e as Error).message }]);
    }
  }, [sessionId]);

  /** Keep (accept) or undo (reject) everything on the review card. */
  const decideReview = useCallback(async (accept: boolean) => {
    if (!sessionId) return;
    try {
      const r = await call<{ restored: string[]; failed: string[]; actions: string[]; session: StoredSession }>(
        `/sessions/${sessionId}/review`,
        { method: 'POST', body: JSON.stringify({ accept }) },
      );
      setReview(null);
      const text = accept
        ? 'Accepted the auto-run changes.'
        : [
          `Rejected the auto-run changes: put back ${r.restored.length} file${r.restored.length === 1 ? '' : 's'}.`,
          r.failed.length ? `Couldn't put back ${r.failed.join(', ')}.` : '',
          r.actions.length ? `Not undone: ${r.actions.join(', ')}.` : '',
        ].filter(Boolean).join(' ');
      setItems((xs) => [...xs, { kind: 'status', text }]);
    } catch (e) {
      setItems((xs) => [...xs, { kind: 'error', text: `Couldn't ${accept ? 'accept' : 'reject'} the changes: ${(e as Error).message}` }]);
    }
  }, [sessionId]);

  const compact = useCallback(async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    setItems((xs) => [...xs, { kind: 'status', text: 'Summarising the conversation…' }]);
    try {
      const s = await call<StoredSession & { compacted: boolean }>(`/sessions/${sessionId}/compact`, { method: 'POST' });
      show(s);
    } catch (e) {
      setItems((xs) => [...xs, { kind: 'error', text: `Couldn't compact: ${(e as Error).message}` }]);
    } finally {
      setBusy(false);
    }
  }, [sessionId, busy, show]);

  /** Keep one side of this chat at a stored message. The other side is saved as an archived chat. */
  const fork = useCallback(async (point: { turn?: number; at?: number }, keep: 'above' | 'below') => {
    if (!sessionId) throw new Error('no chat');
    if (busy) throw new Error('wait for the current answer to finish');
    const res = await call<{ session: StoredSession; archive: { id: string; title: string } }>(
      `/sessions/${sessionId}/fork`,
      { method: 'POST', body: JSON.stringify({ ...point, keep }) },
    );
    show(res.session);
    qc.invalidateQueries({ queryKey: ['agent', 'sessions'] });
    return res.archive;
  }, [sessionId, busy, show, qc]);

  const remove = useCallback(async (id: string) => {
    await call(`/sessions/${id}`, { method: 'DELETE' });
    qc.invalidateQueries({ queryKey: ['agent', 'sessions'] });
    if (id === sessionId) open(null);
  }, [sessionId, open, qc]);

  const rename = useCallback(async (id: string, title: string) => {
    await call(`/sessions/${id}`, { method: 'PATCH', body: JSON.stringify({ title }) });
    qc.invalidateQueries({ queryKey: ['agent', 'sessions'] });
  }, [qc]);

  return {
    sessionId, items, usage, context, todos, review, loadedPrefs, busy, ready, loadError, lastError, lastErrorModel, open, send, steer, stop, decide, decideReview, compact, fork, remove, rename, editTodos,
    archived: forkMeta.archived, forkedFrom: forkMeta.forkedFrom, sourceTitle: forkMeta.sourceTitle, holds: forkMeta.holds, forks: forkMeta.forks,
  };
}
