import { Check, ChevronDown, Search } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { AgentModel, ModelOption } from '../../lib/agent';
import { cn } from '../../lib/utils';

/** The value an option takes for this chat: the chosen one if the model offers it, else the model's default. */
export const optionValue = (o: ModelOption, params: Record<string, string>) =>
  o.values.some((v) => v.value === params[o.id]) ? params[o.id] : o.default ?? o.values[0]?.value ?? '';

const isMax = (m: AgentModel | undefined, params: Record<string, string>) =>
  Boolean(m?.options.some((o) => o.values.find((v) => v.value === optionValue(o, params))?.max));

const contextLabel = (n: number) => (n >= 1_000_000 ? `${n / 1_000_000}M` : `${Math.round(n / 1000)}K`);

function MaxBadge() {
  return <span className="rounded bg-violet-500/15 px-1 text-[9px] font-semibold tracking-wide text-violet-600 dark:text-violet-400">MAX</span>;
}

/** Cursor-style model menu: Auto first, then models grouped by maker, with search. */
export function ModelPicker({ models, value, params, onChange }: {
  models: AgentModel[];
  value: string;
  params: Record<string, string>;
  onChange: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [pick, setPick] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const current = models.find((m) => m.id === value);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? models.filter((m) => `${m.name} ${m.id} ${m.provider}`.toLowerCase().includes(q)) : models;
  }, [models, query]);
  const groups = useMemo(() => {
    const out = new Map<string, AgentModel[]>();
    for (const m of shown) out.set(m.provider, [...(out.get(m.provider) ?? []), m]);
    return [...out.entries()].sort(([a], [b]) => Number(b === 'Auto') - Number(a === 'Auto'));
  }, [shown]);
  const flat = groups.flatMap(([, ms]) => ms);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    requestAnimationFrame(() => search.current?.focus());
    const close = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  useEffect(() => setPick(Math.max(0, flat.findIndex((m) => m.id === value))), [query, open]); // eslint-disable-line react-hooks/exhaustive-deps

  const choose = (m: AgentModel) => { onChange(m.id); setOpen(false); };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setPick((p) => (p + (e.key === 'ArrowDown' ? 1 : flat.length - 1)) % Math.max(1, flat.length));
    } else if (e.key === 'Enter' && flat[pick]) {
      e.preventDefault();
      choose(flat[pick]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
    }
  };

  return (
    <div ref={box} className="relative">
      <button
        title={current ? `${current.name}${current.description ? `: ${current.description}` : ''} (${current.engine === 'cursor' ? 'via Cursor' : `${current.engine === 'openai' ? current.provider : 'Anthropic'} API key`})` : 'Model'}
        onClick={() => setOpen(!open)}
        className={cn('flex h-6 max-w-[13rem] cursor-pointer items-center gap-1 rounded-md bg-muted px-1.5 text-[11px] hover:bg-muted/70', open && 'ring-1 ring-ring')}
      >
        <span className="truncate">{current?.name ?? (value || 'Model')}</span>
        {isMax(current, params) && <MaxBadge />}
        <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
      </button>
      {open && (
        <div className="absolute bottom-full left-0 z-20 mb-1 flex max-h-[min(26rem,60vh)] w-72 flex-col rounded-lg border bg-card shadow-lg" onKeyDown={onKey}>
          <div className="flex items-center gap-1.5 border-b px-2 py-1.5">
            <Search className="h-3.5 w-3.5 text-muted-foreground" />
            <input
              ref={search}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search models"
              className="min-w-0 flex-1 bg-transparent text-xs placeholder:text-muted-foreground focus:outline-none"
            />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-1">
            {flat.length === 0 && <p className="px-2 py-3 text-center text-xs text-muted-foreground">No models match.</p>}
            {groups.map(([provider, ms]) => (
              <div key={provider}>
                {provider !== 'Auto' && <p className="px-2 pb-0.5 pt-2 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">{provider}</p>}
                {ms.map((m) => {
                  const i = flat.indexOf(m);
                  return (
                    <button
                      key={m.id}
                      onMouseDown={(e) => { e.preventDefault(); choose(m); }}
                      onMouseEnter={() => setPick(i)}
                      className={cn('flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1 text-left text-xs', i === pick && 'bg-muted')}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{m.name}</span>
                        {m.id === 'default' && <span className="block truncate text-[10px] text-muted-foreground">Cursor picks a model for each message</span>}
                      </span>
                      {m.context && !m.options.some((o) => o.id === 'context') && <span className="text-[10px] text-muted-foreground">{contextLabel(m.context)}</span>}
                      {m.id === value && <Check className="h-3.5 w-3.5 shrink-0 text-primary" />}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** The chosen model's own settings: a menu per choice (effort, context...) and a button per on/off one (Fast). */
export function ModelOptions({ model, params, onChange }: {
  model: AgentModel | undefined;
  params: Record<string, string>;
  onChange: (id: string, value: string) => void;
}) {
  if (!model) return null;
  return (
    <>
      {model.options.map((o) => {
        const value = optionValue(o, params);
        if (o.kind === 'toggle') {
          const on = value === 'true';
          const max = o.values.find((v) => v.value === 'true')?.max;
          return (
            <button
              key={o.id}
              title={`${o.label}: ${on ? 'on' : 'off'}${max ? ' (turning it on needs Max Mode, which costs more)' : ''}`}
              onClick={() => onChange(o.id, on ? 'false' : 'true')}
              className={cn('h-6 cursor-pointer rounded-md px-1.5 text-[11px] text-muted-foreground hover:bg-muted', on && 'bg-primary/15 text-primary')}
            >
              {o.label}
            </button>
          );
        }
        return (
          <select
            key={o.id}
            value={value}
            title={`${o.label}${o.values.some((v) => v.max) ? ' (MAX values need Max Mode, which costs more)' : ''}`}
            onChange={(e) => onChange(o.id, e.target.value)}
            className="h-6 max-w-[9rem] cursor-pointer truncate rounded-md border-0 bg-muted px-1.5 text-[11px] text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
          >
            {o.values.map((v) => <option key={v.value} value={v.value}>{`${v.label} ${o.label.toLowerCase()}${v.max ? ' · MAX' : ''}`}</option>)}
          </select>
        );
      })}
    </>
  );
}
