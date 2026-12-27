import { useQuery } from '@tanstack/react-query';
import { AtSign, FastForward, Globe, ImagePlus, Send, Square, X, Zap } from 'lucide-react';
import { useEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import { searchRepoFiles, type AgentModel, type ChatPrefs, type ImageAttachment, type Mode } from '../../lib/agent';
import { cn } from '../../lib/utils';
import { Button } from '../ui';
import { ModelOptions, ModelPicker } from './ModelPicker';

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const DRAFT_KEY = 'agentDrafts';

function draftId(id: string | null) {
  return id ?? 'new';
}

function readDraft(id: string | null) {
  try {
    const all = JSON.parse(localStorage.getItem(DRAFT_KEY) || '{}') as Record<string, string>;
    return typeof all[draftId(id)] === 'string' ? all[draftId(id)] : '';
  } catch {
    return '';
  }
}

export function writeDraft(id: string | null, text: string) {
  try {
    const all = JSON.parse(localStorage.getItem(DRAFT_KEY) || '{}') as Record<string, string>;
    if (text) all[draftId(id)] = text;
    else delete all[draftId(id)];
    localStorage.setItem(DRAFT_KEY, JSON.stringify(all));
  } catch { /* ignore a full or blocked store */ }
}
const MODES: { id: Mode; label: string; hint: string }[] = [
  { id: 'agent', label: 'Agent', hint: 'Uses every tool; edits and changes that can\'t be undone wait for approval unless auto-run is on' },
  { id: 'ask', label: 'Ask', hint: 'Read-only: looks things up and answers, changes nothing' },
  { id: 'plan', label: 'Plan', hint: 'Read-only: investigates, then writes a step-by-step plan' },
];
export interface Command {
  name: string;
  hint: string;
  run: () => void;
}

/** `@path.ext` tokens in a message: the files to attach. */
export const mentionedFiles = (text: string) => [...new Set([...text.matchAll(/(?:^|\s)@([\w./-]+\.[A-Za-z0-9]+)/g)].map((m) => m[1]))];

function readImage(file: File): Promise<ImageAttachment> {
  return new Promise((resolve, reject) => {
    if (file.size > MAX_IMAGE_BYTES) return reject(new Error(`${file.name} is over 5 MB`));
    const r = new FileReader();
    r.onload = () => resolve({ media_type: file.type, data: String(r.result).split(',')[1] });
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

function Pill({ value, onChange, options, title, className }: {
  value: string; onChange: (v: string) => void; options: { id: string; label: string }[]; title: string; className?: string;
}) {
  return (
    <select
      value={value}
      title={title}
      onChange={(e) => onChange(e.target.value)}
      className={cn('h-6 max-w-[11rem] cursor-pointer truncate rounded-md border-0 bg-muted px-1.5 text-[11px] text-foreground focus:outline-none focus:ring-1 focus:ring-ring', className)}
    >
      {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
    </select>
  );
}

export function Composer({ sessionId, prefs, update, models, defaultModel, online, busy, queued, sendingNow, onSubmit, onSendNow, onStop, onUnqueue, onSendQueuedNow, commands, onError, seed }: {
  sessionId: string | null;
  /** Text handed in from a page (askAgent); a new n puts it in the box. */
  seed?: { text: string; n: number } | null;
  prefs: ChatPrefs;
  update: (patch: Partial<ChatPrefs>) => void;
  models: AgentModel[];
  defaultModel: string;
  online: boolean;
  busy: boolean;
  queued: string[];
  /** Sent now, not yet picked up by the running answer. */
  sendingNow: string[];
  onSubmit: (text: string, images: ImageAttachment[]) => void;
  /** Into the running answer, read before the assistant's next step. */
  onSendNow: (text: string, images: ImageAttachment[]) => void;
  onStop: () => void;
  onUnqueue: (i: number) => void;
  onSendQueuedNow: (i: number) => void;
  commands: Command[];
  onError: (message: string) => void;
}) {
  const [draft, setDraft] = useState(() => readDraft(sessionId));
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [caret, setCaret] = useState(0);
  const [pick, setPick] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const draftFor = useRef(sessionId);
  useEffect(() => {
    if (draftFor.current === sessionId) return;
    draftFor.current = sessionId;
    setDraft(readDraft(sessionId));
    setImages([]);
  }, [sessionId]);
  useEffect(() => { writeDraft(draftFor.current, draft); }, [draft]);
  // After the session effect above, so a seed that arrives with a new chat wins.
  useEffect(() => {
    if (!seed) return;
    setDraft(seed.text);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(seed.text.length, seed.text.length);
    });
  }, [seed?.n]); // eslint-disable-line react-hooks/exhaustive-deps

  const modelId = prefs.model || defaultModel;
  const model = models.find((m) => m.id === modelId);

  const mention = /(?:^|\s)@([^\s@]*)$/.exec(draft.slice(0, caret));
  const slash = /^\/(\S*)$/.exec(draft);
  const files = useQuery({
    queryKey: ['agent', 'fileSearch', mention?.[1] ?? ''],
    queryFn: () => searchRepoFiles(mention![1]),
    enabled: Boolean(mention) && online,
    staleTime: 30_000,
  });
  const menu: { key: string; label: string; hint?: string; choose: () => void }[] = mention
    ? (files.data ?? []).slice(0, 8).map((f) => ({
      key: f,
      label: f,
      choose: () => {
        const start = caret - mention[1].length - 1;
        const next = `${draft.slice(0, start)}@${f} ${draft.slice(caret)}`;
        setDraft(next);
        const pos = start + f.length + 2;
        requestAnimationFrame(() => { input.current?.setSelectionRange(pos, pos); setCaret(pos); });
      },
    }))
    : slash
      ? commands.filter((c) => c.name.startsWith(`/${slash[1]}`)).map((c) => ({ key: c.name, label: c.name, hint: c.hint, choose: () => { setDraft(''); c.run(); } }))
      : [];
  useEffect(() => setPick(0), [menu.length, mention?.[1], slash?.[1]]);

  useEffect(() => {
    input.current?.focus();
  }, []);

  const submit = (now = false) => {
    const t = draft.trim();
    if (!t || !online) return;
    const command = commands.find((c) => c.name === t);
    if (command) {
      setDraft('');
      command.run();
      return;
    }
    (now && busy ? onSendNow : onSubmit)(t, images);
    setDraft('');
    setImages([]);
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (menu.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setPick((p) => (p + (e.key === 'ArrowDown' ? 1 : menu.length - 1)) % menu.length);
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
        e.preventDefault();
        menu[pick]?.choose();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setCaret(-1);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit(e.ctrlKey || e.metaKey);
    }
  };

  const addImages = async (list: File[]) => {
    const pics = list.filter((f) => /^image\/(png|jpeg|gif|webp)$/.test(f.type));
    if (!pics.length) return;
    if (model && !model.images) return onError(`${model.name} can't read images.`);
    try {
      const read = await Promise.all(pics.map(readImage));
      setImages((xs) => [...xs, ...read].slice(0, 8));
    } catch (e) {
      onError((e as Error).message);
    }
  };
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pics = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
    if (pics.length) {
      e.preventDefault();
      addImages(pics);
    }
  };

  return (
    <div className="border-t p-3">
      {(queued.length > 0 || sendingNow.length > 0) && (
        <div className="mb-2 space-y-1">
          {sendingNow.map((q, i) => (
            <div key={`now${i}`} title="SMART-E reads this before its next step" className="flex items-center gap-2 rounded-md bg-primary/10 px-2 py-1 text-xs text-muted-foreground">
              <span className="shrink-0 font-medium text-primary">Sending now</span>
              <span className="min-w-0 flex-1 truncate">{q}</span>
            </div>
          ))}
          {queued.map((q, i) => (
            <div key={i} className="flex items-center gap-2 rounded-md bg-muted/60 px-2 py-1 text-xs text-muted-foreground">
              <span className="shrink-0 font-medium">Queued</span>
              <span className="min-w-0 flex-1 truncate">{q}</span>
              {busy && (
                <button title="Send now: SMART-E reads it before its next step" onClick={() => onSendQueuedNow(i)} className="cursor-pointer hover:text-foreground"><FastForward className="h-3 w-3" /></button>
              )}
              <button title="Remove from queue" onClick={() => onUnqueue(i)} className="cursor-pointer hover:text-foreground"><X className="h-3 w-3" /></button>
            </div>
          ))}
        </div>
      )}
      <div
        className="relative rounded-lg border bg-card focus-within:ring-2 focus-within:ring-ring"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => { e.preventDefault(); addImages([...e.dataTransfer.files]); }}
      >
        {menu.length > 0 && (
          <div className="absolute bottom-full left-0 right-0 z-10 mb-1 max-h-64 overflow-y-auto rounded-lg border bg-card p-1 shadow-lg">
            {menu.map((m, i) => (
              <button
                key={m.key}
                onMouseDown={(e) => { e.preventDefault(); m.choose(); }}
                onMouseEnter={() => setPick(i)}
                className={cn('flex w-full cursor-pointer items-baseline gap-2 rounded px-2 py-1 text-left text-xs', i === pick && 'bg-muted')}
              >
                <span className="truncate font-mono">{m.label}</span>
                {m.hint && <span className="truncate text-muted-foreground">{m.hint}</span>}
              </button>
            ))}
          </div>
        )}
        {images.length > 0 && (
          <div className="flex flex-wrap gap-1.5 px-2 pt-2">
            {images.map((img, i) => (
              <div key={i} className="group relative">
                <img src={`data:${img.media_type};base64,${img.data}`} alt={`attachment ${i + 1}`} className="h-12 w-12 rounded border object-cover" />
                <button
                  title="Remove image"
                  onClick={() => setImages((xs) => xs.filter((_, j) => j !== i))}
                  className="absolute -right-1 -top-1 hidden h-4 w-4 cursor-pointer place-items-center rounded-full bg-foreground text-background group-hover:grid"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
        )}
        <textarea
          ref={input}
          value={draft}
          onChange={(e) => { setDraft(e.target.value); setCaret(e.target.selectionStart); }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onKeyDown={onKey}
          onPaste={onPaste}
          rows={Math.min(8, Math.max(2, draft.split('\n').length))}
          placeholder={online ? (busy ? 'Add a follow-up: Enter queues it for after this answer, Ctrl+Enter sends it now' : 'Ask anything. @ to attach a file, / for commands') : 'SMART-E is offline'}
          disabled={!online}
          className="block max-h-56 w-full resize-none bg-transparent px-2.5 pt-2 text-sm placeholder:text-muted-foreground focus:outline-none"
        />
        <div className="flex flex-wrap items-center gap-1 px-1.5 pb-1.5">
          <Pill
            value={prefs.mode}
            onChange={(v) => update({ mode: v as Mode })}
            options={MODES}
            title={MODES.find((m) => m.id === prefs.mode)?.hint ?? 'Mode'}
            className={cn(prefs.mode === 'plan' && 'text-sky-600 dark:text-sky-400', prefs.mode === 'ask' && 'text-emerald-600 dark:text-emerald-400')}
          />
          <ModelPicker models={models} value={modelId} params={prefs.params} onChange={(id) => update({ model: id })} />
          <ModelOptions model={model} params={prefs.params} onChange={(id, value) => update({ params: { ...prefs.params, [id]: value } })} />
          <button
            title={model && !model.web ? `${model.name} can't search the web` : prefs.web ? 'Web search and fetch: on' : 'Web search and fetch: off'}
            disabled={Boolean(model && !model.web)}
            onClick={() => update({ web: !prefs.web })}
            className={cn('grid h-6 w-6 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40', prefs.web && 'bg-primary/15 text-primary')}
          >
            <Globe className="h-3.5 w-3.5" />
          </button>
          {prefs.mode === 'agent' && (
            <button
              title={prefs.autoRun ? 'Auto-run is on: changes run without asking, code edits included, and a review card at the end lets you accept or reject them all; shell commands and PRs still ask' : 'Auto-run is off: code edits and changes that can\'t be undone wait for your approval'}
              onClick={() => update({ autoRun: !prefs.autoRun })}
              className={cn('grid h-6 w-6 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted', prefs.autoRun && 'bg-amber-500/20 text-amber-600 dark:text-amber-400')}
            >
              <Zap className="h-3.5 w-3.5" />
            </button>
          )}
          <span className="ml-auto flex items-center gap-1">
            <button
              title="Attach a file (@)"
              onClick={() => { const pos = draft.length; setDraft(`${draft}${draft && !draft.endsWith(' ') ? ' ' : ''}@`); setCaret(pos + 2); input.current?.focus(); }}
              className="grid h-6 w-6 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted"
            >
              <AtSign className="h-3.5 w-3.5" />
            </button>
            <button title="Attach images (or paste / drop them)" onClick={() => fileInput.current?.click()} className="grid h-6 w-6 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted">
              <ImagePlus className="h-3.5 w-3.5" />
            </button>
            <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden onChange={(e) => { addImages([...(e.target.files ?? [])]); e.target.value = ''; }} />
            {busy && !draft.trim() ? (
              <Button size="icon" variant="outline" title="Stop" onClick={onStop} className="h-7 w-7">
                <Square className="h-3.5 w-3.5" />
              </Button>
            ) : (
              <>
                {busy && (
                  <Button size="icon" variant="outline" title="Send now (Ctrl+Enter): SMART-E reads it before its next step" onClick={() => submit(true)} disabled={!online || !draft.trim()} className="h-7 w-7">
                    <FastForward className="h-3.5 w-3.5" />
                  </Button>
                )}
                <Button size="icon" variant="primary" title={busy ? 'Queue for after this answer (Enter)' : 'Send (Enter)'} onClick={() => submit()} disabled={!online || !draft.trim()} className="h-7 w-7">
                  <Send className="h-3.5 w-3.5" />
                </Button>
              </>
            )}
          </span>
        </div>
      </div>
    </div>
  );
}
