import { useQueryClient } from '@tanstack/react-query';
import { useRouterState } from '@tanstack/react-router';
import {
  Activity, Brain, Check, ChevronRight, CircleAlert, CircleDashed, CircleDot, FileCode, Hand, History, ListTodo, Maximize2, Minimize2,
  Pencil, Plus, Search, Settings, Sparkles, Trash2, X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  AGENT_URL, saveAgentSettings, useAgentChat, useAgentModels, useAgentSessions, useAgentSettings, useAgentStatus,
  type ChatItem, type ChatPrefs, type ImageAttachment, type Todo,
} from '../../lib/agent';
import { useSelectedRobot } from '../../lib/robots';
import { cn } from '../../lib/utils';
import { toast } from '../feedback';
import { Button, Spinner } from '../ui';
import { CopyBlock, CopyButton, DiffLines, FileLink, GrepLines, looksLikeDiff, OpenFileContext, type FileTarget } from './code';
import { Composer, mentionedFiles, type Command } from './Composer';
import { FileViewer } from './FileViewer';
import { Markdown } from './Markdown';

const PREFS_KEY = 'agentPrefs';
const WIDE_KEY = 'agentWide';
const DEFAULT_PREFS: ChatPrefs = { model: '', mode: 'agent', params: {}, web: false, autoRun: false };

function suggestionsFor(path: string): string[] {
  if (/\/runs\/[^/]+$/.test(path) && !path.endsWith('/new')) return ['How did this run go?', 'Where does it crash or slow down?', 'Are its models better than the current best?'];
  if (/\/models\/[^/]+$/.test(path)) return ['How good is this model, with confidence?', 'How does it compare with the leaderboard leader?'];
  if (/\/lab\/[^/]+$/.test(path)) return ['Summarize this proposal. Should I approve it?'];
  if (path.includes('/insights')) return ['What are the hardest sections on this run, and why?'];
  if (path.includes('/system')) return ['Is anything unhealthy right now?'];
  return ["What's running right now?", 'Which model is best on the leaderboard?', 'How does the job queue decide what runs next?'];
}

const tokens = (n?: number) => (n == null ? '0' : n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));

const CODE_TOOLS = new Set(['read_file', 'list_files', 'grep', 'git']);
const EDIT_TOOLS = new Set(['edit_file', 'write_file', 'delete_file']);
const WEB_TOOLS = new Set(['web_search', 'web_fetch']);
const EDIT_VERB: Record<string, string> = { edit: 'edit', create: 'new file', overwrite: 'rewrite', delete: 'delete' };

/** One line saying what a tool call looks at: a path, a search, a git command, or its first few arguments. */
function summarize(name: string, input: unknown): string {
  const a = (input ?? {}) as Record<string, unknown>;
  if (EDIT_TOOLS.has(name)) return String(a.path ?? '');
  if (name === 'read_file') {
    const from = Number(a.offset) || 1;
    return `${a.path}${a.offset || a.limit ? `:${from}${a.limit ? `-${from + Number(a.limit) - 1}` : '+'}` : ''}`;
  }
  if (name === 'list_files') return [a.path ?? '.', a.pattern].filter(Boolean).join('  ');
  if (name === 'grep') return [`/${a.pattern}/`, a.path, a.glob].filter(Boolean).join('  ');
  if (name === 'git') return (Array.isArray(a.args) ? a.args : []).join(' ');
  if (name === 'web_search') return String(a.query ?? '');
  if (name === 'web_fetch') return String(a.url ?? '');
  return Object.entries(a)
    .filter(([, v]) => v != null && typeof v !== 'object')
    .slice(0, 3)
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(' ');
}

function ToolResult({ name, text }: { name: string; text: string }) {
  if (name === 'grep') return <GrepLines text={text} />;
  if (looksLikeDiff(text)) return <DiffLines text={text} />;
  if (name === 'web_search') return <Markdown text={text.split('\n\n').map((r) => { const [t, u] = r.split('\n'); return u ? `- [${t}](${u})` : `- ${t}`; }).join('\n')} />;
  return <pre className="overflow-auto whitespace-pre-wrap break-all font-mono text-[11px]">{text}</pre>;
}

function ToolCard({ item, onDecide }: { item: Extract<ChatItem, { kind: 'tool' }>; onDecide: (allow: boolean) => void }) {
  const pending = item.approval === 'pending' && !item.result;
  const [open, setOpen] = useState(false);
  const expanded = open || pending;
  const running = !item.result && !pending && item.approval !== 'declined';
  const summary = summarize(item.name, item.input);
  const input = (item.input ?? {}) as { path?: string; offset?: number };
  const edit = EDIT_TOOLS.has(item.name);
  const plain = CODE_TOOLS.has(item.name) || WEB_TOOLS.has(item.name) || edit;
  const preview = item.preview;
  return (
    <div className={cn('rounded-lg border text-xs', pending && 'border-amber-500/60 bg-amber-500/5')}>
      <div className="flex items-center gap-2 px-2.5 py-1.5">
        <button onClick={() => setOpen(!open)} className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left">
          <ChevronRight className={cn('h-3 w-3 shrink-0 text-muted-foreground transition-transform', expanded && 'rotate-90')} />
          <span className="shrink-0 font-mono">{item.name}</span>
          {summary && <span className="truncate font-mono text-muted-foreground" title={summary}>{summary}</span>}
          {preview && (
            <span className="shrink-0 font-mono">
              <span className="text-muted-foreground">{EDIT_VERB[preview.kind]} </span>
              <span className="text-emerald-600 dark:text-emerald-400">+{preview.added}</span>{' '}
              <span className="text-rose-600 dark:text-rose-400">-{preview.removed}</span>
            </span>
          )}
        </button>
        {((item.name === 'read_file' && item.result?.ok) || (edit && item.name !== 'delete_file' && item.result?.ok)) && input.path && (
          <FileLink target={{ path: input.path, line: input.offset && input.offset > 0 ? input.offset : undefined }}>
            <FileCode className="h-3.5 w-3.5" />
          </FileLink>
        )}
        <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
          {pending ? (
            <><Hand className="h-3 w-3 text-amber-600" /> needs approval</>
          ) : item.approval === 'declined' ? (
            <><X className="h-3 w-3" /> declined</>
          ) : running ? (
            <><Spinner className="h-3.5 w-3.5 border-primary/30 border-t-primary" /><span>running</span></>
          ) : item.result?.ok ? (
            <Check className="h-3 w-3 text-emerald-600" />
          ) : (
            <><CircleAlert className="h-3 w-3 text-rose-600" /> failed</>
          )}
        </span>
      </div>
      {!!item.result?.images?.length && (
        <div className="grid grid-cols-3 gap-1 border-t p-1.5">
          {item.result.images.map((src, i) => (
            <img key={i} src={src} alt={`frame ${i + 1}`} className="w-full rounded border" />
          ))}
        </div>
      )}
      {expanded && (
        <div className="space-y-2 border-t px-2.5 py-2">
          {!plain && (
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] text-muted-foreground">{JSON.stringify(item.input, null, 2)}</pre>
          )}
          {preview && !item.result?.ok && (
            <div className="max-h-80 overflow-auto rounded border">
              <DiffLines text={preview.diff} />
            </div>
          )}
          {item.result && (
            <div className={cn('max-h-80 overflow-auto', !plain && 'border-t pt-2')}>
              <ToolResult name={item.name} text={item.result.text} />
            </div>
          )}
          {pending && (
            <div className="flex gap-2">
              <Button size="sm" variant="primary" onClick={() => onDecide(true)}>Approve</Button>
              <Button size="sm" onClick={() => onDecide(false)}>Decline</Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function UserBubble({ item, canEdit, onResend }: { item: Extract<ChatItem, { kind: 'user' }>; canEdit: boolean; onResend: (text: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(item.text);
  if (editing) {
    return (
      <div className="ml-6 space-y-1.5 rounded-lg border bg-card p-2">
        <textarea
          autoFocus
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (text.trim()) { setEditing(false); onResend(text.trim()); } }
            if (e.key === 'Escape') setEditing(false);
          }}
          rows={Math.min(8, Math.max(2, text.split('\n').length))}
          className="block w-full resize-none bg-transparent text-sm focus:outline-none"
        />
        <p className="text-[11px] text-muted-foreground">Resending drops this message and everything after it.</p>
        <div className="flex justify-end gap-1.5">
          <Button size="sm" onClick={() => setEditing(false)}>Cancel</Button>
          <Button size="sm" variant="primary" disabled={!text.trim()} onClick={() => { setEditing(false); onResend(text.trim()); }}>Resend</Button>
        </div>
      </div>
    );
  }
  return (
    <div className="group ml-6">
      {(item.files?.length || item.images?.length) ? (
        <div className="mb-1 flex flex-wrap justify-end gap-1">
          {item.files?.map((f) => (
            <FileLink key={f} target={{ path: f }} className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] no-underline">@{f.split('/').pop()}</FileLink>
          ))}
          {item.images?.map((src, i) => <img key={i} src={src} alt={`attachment ${i + 1}`} className="h-14 w-14 rounded border object-cover" />)}
        </div>
      ) : null}
      <div className="relative whitespace-pre-wrap rounded-lg bg-muted px-3 py-2 text-sm">
        {item.text}
        {canEdit && (
          <button
            title="Edit and resend"
            onClick={() => { setText(item.text); setEditing(true); }}
            className="absolute -left-7 top-1.5 hidden cursor-pointer rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground group-hover:block"
          >
            <Pencil className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    </div>
  );
}

function Thinking({ text, live }: { text: string; live: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="text-xs text-muted-foreground">
      <button onClick={() => setOpen(!open)} className="flex cursor-pointer items-center gap-1.5 hover:text-foreground">
        <ChevronRight className={cn('h-3 w-3 transition-transform', open && 'rotate-90')} />
        {live ? (
          <>
            <Spinner className="h-3 w-3 border-primary/30 border-t-primary" />
            <span className="font-medium text-foreground">Thinking…</span>
          </>
        ) : (
          <>
            <Brain className="h-3 w-3" />
            <span>Thought</span>
          </>
        )}
      </button>
      {(open || live) && (
        <div className={cn('mt-1 whitespace-pre-wrap border-l-2 pl-3 italic leading-relaxed', live && !open && 'line-clamp-3')}>{text}</div>
      )}
    </div>
  );
}

function Summary({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-lg border border-dashed text-xs">
      <button onClick={() => setOpen(!open)} className="flex w-full cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-muted-foreground hover:text-foreground">
        <ChevronRight className={cn('h-3 w-3 transition-transform', open && 'rotate-90')} />
        Earlier conversation (summarised)
      </button>
      {open && <div className="border-t px-2.5 py-2"><Markdown text={text} /></div>}
    </div>
  );
}

function TodoPanel({ todos, onChange }: { todos: Todo[]; onChange: (todos: Todo[]) => void }) {
  const [open, setOpen] = useState(true);
  const done = todos.filter((t) => t.status === 'completed').length;
  if (!todos.length || done === todos.length) return null;
  const toggle = (i: number) => onChange(todos.map((t, j) => (j === i ? { ...t, status: t.status === 'completed' ? 'pending' : 'completed' } : t)));
  return (
    <div className="border-t px-3 py-2 text-xs">
      <div className="flex items-center gap-1.5">
        <button onClick={() => setOpen(!open)} className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 font-medium">
          <ListTodo className="h-3.5 w-3.5" /> To-dos <span className="text-muted-foreground">{done}/{todos.length}</span>
          <ChevronRight className={cn('ml-auto h-3 w-3 transition-transform', open && 'rotate-90')} />
        </button>
        <button title="Dismiss the to-do list" onClick={() => onChange([])} className="cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground">
          <X className="h-3 w-3" />
        </button>
      </div>
      {open && (
        <ul className="mt-1.5 max-h-40 space-y-1 overflow-y-auto">
          {todos.map((t, i) => (
            <li key={i} className={cn('flex gap-1.5', t.status === 'completed' && 'text-muted-foreground line-through')}>
              <button
                title={t.status === 'completed' ? 'Mark as not done' : 'Mark as done'}
                onClick={() => toggle(i)}
                className="group/todo mt-0.5 h-3 w-3 shrink-0 cursor-pointer"
              >
                {t.status === 'completed' ? <Check className="h-3 w-3 text-emerald-600" />
                  : (
                    <>
                      <Check className="hidden h-3 w-3 text-emerald-600 group-hover/todo:block" />
                      {t.status === 'in_progress'
                        ? <CircleDot className="h-3 w-3 text-primary group-hover/todo:hidden" />
                        : <CircleDashed className="h-3 w-3 text-muted-foreground group-hover/todo:hidden" />}
                    </>
                  )}
              </button>
              {t.content}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function SettingsDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const settings = useAgentSettings(true);
  const [text, setText] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const value = text ?? settings.data?.instructions ?? '';
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await saveAgentSettings({ instructions: value });
      qc.invalidateQueries({ queryKey: ['agent', 'settings'] });
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4 backdrop-blur-[2px]" onMouseDown={onClose}>
      <div role="dialog" aria-label="SMART-E settings" onMouseDown={(e) => e.stopPropagation()} className="w-full max-w-xl space-y-3 rounded-xl border bg-card p-5 shadow-xl">
        <div>
          <p className="font-semibold">SMART-E settings</p>
          <p className="text-sm text-muted-foreground">Custom instructions are added to every chat, like rules: how you want answers written, what to check first, things it should always know.</p>
        </div>
        <textarea
          value={value}
          onChange={(e) => setText(e.target.value)}
          rows={10}
          placeholder={'e.g.\n- Always compare against the current leaderboard leader.\n- Prefer 20-trial evals over 10.\n- Keep answers under 150 words unless I ask for detail.'}
          className="block w-full resize-y rounded-lg border bg-background p-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
        />
        {error && <p className="text-sm text-rose-600">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={save} disabled={saving || settings.isLoading}>{saving ? 'Saving…' : 'Save'}</Button>
        </div>
      </div>
    </div>
  );
}

function HistoryList({ activeId, onOpen, onRemove, onRename }: {
  activeId: string | null; onOpen: (id: string) => void; onRemove: (id: string) => void; onRename: (id: string, title: string) => void;
}) {
  const sessions = useAgentSessions(true);
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const shown = (sessions.data ?? []).filter((s) => s.title.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="border-b">
      <div className="flex items-center gap-2 border-b px-3 py-1.5">
        <Search className="h-3.5 w-3.5 text-muted-foreground" />
        <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search chats" className="min-w-0 flex-1 bg-transparent text-sm focus:outline-none" />
      </div>
      <div className="max-h-72 overflow-y-auto">
        {sessions.isLoading && <p className="p-3 text-xs text-muted-foreground">Loading…</p>}
        {sessions.data && !shown.length && <p className="p-3 text-xs text-muted-foreground">{q ? 'No chats match.' : 'No past chats yet.'}</p>}
        {shown.map((s) => (
          <div key={s.id} className={cn('group flex items-center gap-2 px-3 py-1.5 hover:bg-muted', s.id === activeId && 'bg-muted')}>
            {editing === s.id ? (
              <input
                autoFocus
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                onBlur={() => setEditing(null)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && title.trim()) { onRename(s.id, title.trim()); setEditing(null); }
                  if (e.key === 'Escape') setEditing(null);
                }}
                className="min-w-0 flex-1 rounded border bg-background px-1.5 py-0.5 text-sm focus:outline-none"
              />
            ) : (
              <button className="min-w-0 flex-1 cursor-pointer text-left" onClick={() => onOpen(s.id)}>
                <p className="truncate text-sm">{s.title}</p>
                <p className="text-[11px] text-muted-foreground">{new Date(s.updated).toLocaleString()}</p>
              </button>
            )}
            <button title="Rename chat" onClick={() => { setEditing(s.id); setTitle(s.title); }} className="cursor-pointer text-muted-foreground opacity-0 hover:text-foreground group-hover:opacity-100">
              <Pencil className="h-3.5 w-3.5" />
            </button>
            <button title="Delete chat" onClick={() => onRemove(s.id)} className="cursor-pointer text-muted-foreground opacity-0 hover:text-foreground group-hover:opacity-100">
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

function Offline({ error }: { error?: string }) {
  return (
    <div className="space-y-2 rounded-lg border border-dashed p-4 text-sm">
      <p className="font-medium">SMART-E isn't running</p>
      <p className="text-muted-foreground">
        It runs on this computer, next to the dashboard. Start it from the repo with:
      </p>
      <CopyBlock text={'cd agent\nnpm start'} />
      <p className="text-xs text-muted-foreground">Looking for it at {AGENT_URL}{error ? ` (${error})` : ''}.</p>
    </div>
  );
}

function loadPrefs(): ChatPrefs {
  try {
    const { effort, ...saved } = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    return { ...DEFAULT_PREFS, ...saved, params: saved.params ?? (effort ? { effort } : {}) };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function AgentPanel({ hidden, onClose }: { hidden: boolean; onClose: () => void }) {
  const status = useAgentStatus(!hidden);
  const online = status.data?.mcp === 'ok' && status.data.key;
  const models = useAgentModels(!hidden && Boolean(online));
  const [showHistory, setShowHistory] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [wide, setWide] = useState(() => localStorage.getItem(WIDE_KEY) === '1');
  const [prefs, setPrefs] = useState<ChatPrefs>(loadPrefs);
  const [queue, setQueue] = useState<{ text: string; images: ImageAttachment[] }[]>([]);
  // Sent now, waiting for the assistant's next step to pick them up.
  const [sendingNow, setSendingNow] = useState<{ text: string; after: number }[]>([]);
  const [viewing, setViewing] = useState<FileTarget | null>(null);
  const chat = useAgentChat((unsent) => {
    setSendingNow((xs) => xs.filter((x) => !unsent.some((m) => m.text === x.text)));
    setQueue((q) => [...unsent, ...q]);
  });
  const [robot] = useSelectedRobot();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const scroller = useRef<HTMLDivElement>(null);
  const defaultModel = models.data?.default ?? status.data?.model ?? '';

  useEffect(() => localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)), [prefs]);
  useEffect(() => localStorage.setItem(WIDE_KEY, wide ? '1' : '0'), [wide]);
  useEffect(() => {
    if (chat.loadedPrefs) setPrefs((p) => ({ ...p, ...chat.loadedPrefs }));
  }, [chat.loadedPrefs]);
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chat.items, chat.busy]);

  const pageContext = () => ({
    page: window.location.pathname + window.location.search,
    robot: robot || 'all robots',
    title: document.title,
  });
  const resolved = (): ChatPrefs => ({ ...prefs, model: prefs.model || defaultModel });
  const send = (text: string, images: ImageAttachment[], rewind?: number) =>
    chat.send(text, pageContext(), { prefs: resolved(), attachments: mentionedFiles(text), images, rewind });

  const submit = (text: string, images: ImageAttachment[]) => {
    if (chat.busy) setQueue((q) => [...q, { text, images }]);
    else send(text, images);
  };
  const sendNow = async (text: string, images: ImageAttachment[]) => {
    if (!chat.busy) return send(text, images);
    const pending = { text, after: chat.items.filter((it) => it.kind === 'user').length };
    setSendingNow((xs) => [...xs, pending]);
    const mode = await chat.steer(text, mentionedFiles(text), images);
    if (!mode) {
      setSendingNow((xs) => xs.filter((x) => x !== pending));
      submit(text, images);
    }
  };
  useEffect(() => {
    const users = chat.items.filter((it) => it.kind === 'user');
    const delivered = (x: { text: string; after: number }) => users.slice(x.after).some((it) => it.text === x.text);
    setSendingNow((xs) => (chat.busy ? xs.filter((x) => !delivered(x)) : []));
  }, [chat.items, chat.busy]);
  useEffect(() => {
    if (!chat.busy && queue.length) {
      const [next, ...rest] = queue;
      setQueue(rest);
      send(next.text, next.images);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.busy, queue]);

  const update = (patch: Partial<ChatPrefs>) => setPrefs((p) => ({ ...p, ...patch }));
  const newChat = () => { chat.open(null); setShowHistory(false); setQueue([]); };
  const commands: Command[] = [
    { name: '/new', hint: 'Start a new chat', run: newChat },
    { name: '/compact', hint: 'Summarise this chat to free up context', run: chat.compact },
    { name: '/agent', hint: 'Agent mode: use every tool', run: () => update({ mode: 'agent' }) },
    { name: '/ask', hint: 'Ask mode: read-only answers', run: () => update({ mode: 'ask' }) },
    { name: '/plan', hint: 'Plan mode: investigate, then write a plan', run: () => update({ mode: 'plan' }) },
    { name: '/web', hint: prefs.web ? 'Turn web search off' : 'Turn web search on', run: () => update({ web: !prefs.web }) },
    { name: '/history', hint: 'Show past chats', run: () => setShowHistory(true) },
    { name: '/settings', hint: 'Custom instructions', run: () => setShowSettings(true) },
  ];

  const lastIndex = chat.items.length - 1;
  const lastItem = chat.items[lastIndex];
  const waitingApproval = chat.busy && chat.items.some(
    (it) => it.kind === 'tool' && it.approval === 'pending' && !it.result,
  );
  const runningTool = chat.busy
    ? [...chat.items].reverse().find(
      (it): it is Extract<ChatItem, { kind: 'tool' }> =>
        it.kind === 'tool' && !it.result && it.approval !== 'pending' && it.approval !== 'declined',
    )
    : undefined;
  const working = chat.busy && !waitingApproval;
  const lastIsLiveThinking = working && lastItem?.kind === 'thinking';
  const lastIsRunningTool = working && lastItem?.kind === 'tool' && !lastItem.result && lastItem.approval !== 'pending' && lastItem.approval !== 'declined';
  const showWorkingFooter = working && !lastIsLiveThinking && !lastIsRunningTool;
  const ctx = chat.context;
  const ctxPct = ctx?.limit ? Math.min(100, (ctx.used / ctx.limit) * 100) : 0;
  return (
    <aside className={cn('fixed inset-0 z-40 flex flex-col bg-background sm:static sm:z-auto sm:shrink-0 sm:border-l', wide ? 'sm:w-[min(760px,55vw)]' : 'sm:w-[420px]', hidden && 'hidden sm:hidden')}>
      <header className="flex items-center gap-1 border-b px-3 py-2.5">
        {working ? (
          <Spinner className="mr-1 h-4 w-4 shrink-0 border-primary/30 border-t-primary" />
        ) : waitingApproval ? (
          <Hand className="mr-1 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
        ) : (
          <Sparkles className="mr-1 h-4 w-4 shrink-0 text-primary" />
        )}
        <div className="min-w-0 flex-1 leading-tight">
          <p className="text-sm font-semibold">SMART-E</p>
          <p className={cn(
            'truncate text-[11px]',
            waitingApproval ? 'text-amber-600 dark:text-amber-400' : working ? 'text-primary' : 'text-muted-foreground',
          )}>
            {waitingApproval
              ? 'Waiting for approval…'
              : working
                ? runningTool
                  ? `Running ${runningTool.name}…`
                  : lastIsLiveThinking
                    ? 'Thinking…'
                    : 'Working…'
                : status.isLoading
                  ? 'Connecting…'
                  : online
                    ? `${status.data!.tools} tools`
                    : status.data && !status.data.key
                      ? 'No model API key in .env'
                      : 'Offline'}
          </p>
        </div>
        <Button size="icon" variant="ghost" title="Past chats" onClick={() => setShowHistory(!showHistory)} className={cn(showHistory && 'bg-muted')}>
          <History className="h-4 w-4" />
        </Button>
        <Button size="icon" variant="ghost" title="New chat" onClick={newChat}>
          <Plus className="h-4 w-4" />
        </Button>
        <Button size="icon" variant="ghost" title="Settings" onClick={() => setShowSettings(true)}>
          <Settings className="h-4 w-4" />
        </Button>
        <Button size="icon" variant="ghost" title={wide ? 'Narrow panel' : 'Wide panel'} onClick={() => setWide(!wide)} className="hidden sm:inline-flex">
          {wide ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
        </Button>
        <Button size="icon" variant="ghost" title="Close (Ctrl+/)" onClick={onClose}>
          <X className="h-4 w-4" />
        </Button>
      </header>

      {showHistory && (
        <HistoryList
          activeId={chat.sessionId}
          onOpen={(id) => { chat.open(id); setShowHistory(false); setQueue([]); }}
          onRemove={chat.remove}
          onRename={chat.rename}
        />
      )}
      {showSettings && <SettingsDialog onClose={() => setShowSettings(false)} />}
      {viewing && <FileViewer target={viewing} onClose={() => setViewing(null)} />}

      <OpenFileContext.Provider value={setViewing}>
        <div ref={scroller} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3">
          {!status.isLoading && !online && <Offline error={status.data?.error ?? (status.error as Error | null)?.message} />}
          {chat.loadError && <p className="text-xs text-rose-600">{chat.loadError}</p>}
          {online && chat.items.length === 0 && (
            <div className="space-y-2 pt-2">
              <p className="text-sm text-muted-foreground">
                Ask about runs, models and experiments, ask how something in the code works, or ask it to queue and manage jobs. Anything that changes something waits for your approval.
              </p>
              <div className="flex flex-col items-start gap-1.5">
                {suggestionsFor(path).map((s) => (
                  <button key={s} onClick={() => submit(s, [])} className="cursor-pointer rounded-full border px-3 py-1 text-left text-xs hover:bg-muted">
                    {s}
                  </button>
                ))}
              </div>
            </div>
          )}
          {chat.items.map((it, i) =>
            it.kind === 'user' ? (
              <UserBubble key={`u${i}-${it.text.length}`} item={it} canEdit={!chat.busy} onResend={(text) => send(text, [], it.turn)} />
            ) : it.kind === 'text' ? (
              <div key={i} className="group relative">
                <Markdown text={it.text} />
                {!(chat.busy && i === lastIndex) && <CopyButton text={it.text} className="absolute -bottom-1 right-0 hidden group-hover:block" />}
              </div>
            ) : it.kind === 'thinking' ? (
              <Thinking key={i} text={it.text} live={chat.busy && i === lastIndex} />
            ) : it.kind === 'tool' ? (
              it.name === 'todo_write' ? null : <ToolCard key={it.id} item={it} onDecide={(allow) => chat.decide(it.id, allow)} />
            ) : it.kind === 'summary' ? (
              <Summary key={i} text={it.text} />
            ) : it.kind === 'status' ? (
              <p key={i} className="text-xs italic text-muted-foreground">{it.text}</p>
            ) : it.kind === 'job' ? (
              <div key={i} className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Activity className="h-3.5 w-3.5 shrink-0" />
                {it.status
                  ? <Markdown text={`Job update: [${(it.name || it.id.slice(-8)).replace(/[[\]]/g, '')}](/app/runs/${it.id})`} />
                  : <span>{it.name || it.id.slice(-8)} was deleted</span>}
              </div>
            ) : (
              <p key={i} className="flex gap-1.5 text-xs text-rose-600 dark:text-rose-400">
                <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                {it.text}
              </p>
            ),
          )}
          {showWorkingFooter && (
            <div className="flex items-center gap-2 py-1 text-xs text-muted-foreground">
              <Spinner className="h-3.5 w-3.5 shrink-0 border-primary/30 border-t-primary" />
              <span>{runningTool ? `Running ${runningTool.name}…` : 'Working…'}</span>
            </div>
          )}
        </div>
      </OpenFileContext.Provider>

      <TodoPanel todos={chat.todos} onChange={chat.editTodos} />
      <Composer
        prefs={prefs}
        update={update}
        models={models.data?.models ?? []}
        defaultModel={defaultModel}
        online={Boolean(online)}
        busy={chat.busy}
        queued={queue.map((q) => q.text)}
        sendingNow={sendingNow.map((x) => x.text)}
        onSubmit={submit}
        onSendNow={sendNow}
        onStop={chat.stop}
        onUnqueue={(i) => setQueue((q) => q.filter((_, j) => j !== i))}
        onSendQueuedNow={(i) => {
          const item = queue[i];
          setQueue((q) => q.filter((_, j) => j !== i));
          if (item) sendNow(item.text, item.images);
        }}
        commands={commands}
        onError={(message) => toast('error', message)}
      />
      {(chat.usage.input_tokens || chat.usage.cache_read_input_tokens) ? (
        <div className="flex items-center gap-2 px-3 pb-2 text-[11px] text-muted-foreground">
          {ctx && (
            <span className="flex items-center gap-1.5" title={`${ctx.used.toLocaleString()} of ${ctx.limit.toLocaleString()} tokens of context in use. /compact frees it up; it compacts by itself at 80%.`}>
              <span className="h-1.5 w-12 overflow-hidden rounded-full bg-muted">
                <span className={cn('block h-full rounded-full', ctxPct > 80 ? 'bg-rose-500' : ctxPct > 50 ? 'bg-amber-500' : 'bg-primary')} style={{ width: `${Math.max(2, ctxPct)}%` }} />
              </span>
              {tokens(ctx.used)} / {tokens(ctx.limit)} context
            </span>
          )}
          <span className="ml-auto">
            {tokens((chat.usage.input_tokens ?? 0) + (chat.usage.cache_creation_input_tokens ?? 0))} in, {tokens(chat.usage.cache_read_input_tokens)} cached, {tokens(chat.usage.output_tokens)} out
          </span>
        </div>
      ) : null}
    </aside>
  );
}
