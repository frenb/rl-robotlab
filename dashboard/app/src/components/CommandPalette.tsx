// Ctrl/Cmd+K: jump to any page, run, model or curriculum by name or by the last characters
// of its id. With an empty query it lists what you opened recently (lib/recent).
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Activity, Clock, CornerDownLeft, Search, Trophy, Waypoints } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ComponentType, type KeyboardEvent, type ReactNode } from 'react';
import { api } from '../lib/api';
import { readRecent, type RecentKind } from '../lib/recent';
import { robotName, useRobots, useSelectedRobot } from '../lib/robots';
import { cn, shortId } from '../lib/utils';
import { runTitle } from './RunBits';
import { modelTitle } from './models/ModelBits';

type Icon = ComponentType<{ className?: string }>;

interface Entry {
  key: string;
  group: string;
  icon: Icon;
  label: string;
  sub?: string;
  go: () => void;
}

const KIND_ICON: Record<RecentKind, Icon> = { run: Activity, model: Trophy, curriculum: Waypoints, curriculum_run: Waypoints };

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function CommandPalette({ open, onClose, pages }: {
  open: boolean;
  onClose: () => void;
  pages: { to: string; label: string; icon: Icon }[];
}) {
  if (!open) return null;
  return <Palette onClose={onClose} pages={pages} />;
}

function Palette({ onClose, pages }: { onClose: () => void; pages: { to: string; label: string; icon: Icon }[] }) {
  const navigate = useNavigate();
  const { data: robots } = useRobots();
  const [selectedRobot] = useSelectedRobot();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const q = useDebounced(query.trim(), 200);
  const robot = selectedRobot || undefined;

  useEffect(() => { input.current?.focus(); }, []);

  const runs = useQuery({ queryKey: ['palette', 'runs', q, robot], queryFn: () => api.runs({ q, robot, limit: 6 }), enabled: q.length > 0 });
  const models = useQuery({ queryKey: ['palette', 'models', q, robot], queryFn: () => api.models({ q, robot, limit: 5 }), enabled: q.length > 0 });
  const curricula = useQuery({ queryKey: ['palette', 'curricula', robot ?? ''], queryFn: () => api.curricula(robot ?? '', false), enabled: q.length > 0, staleTime: 60_000 });

  const go = (fn: () => void) => () => { onClose(); fn(); };
  const robotLabel = (id: string) => (selectedRobot ? '' : `${robotName(robots, id)} · `);

  const entries = useMemo<Entry[]>(() => {
    const needle = q.toLowerCase();
    const out: Entry[] = [];
    if (!needle) {
      for (const r of readRecent().slice(0, 8)) {
        out.push({
          key: `recent:${r.kind}:${r.id}`, group: 'Recent', icon: KIND_ICON[r.kind] ?? Clock, label: r.label, sub: r.sub,
          go: go(() => {
            if (r.kind === 'run') navigate({ to: '/runs/$runId', params: { runId: r.id } });
            else if (r.kind === 'model') navigate({ to: '/models/$modelId', params: { modelId: r.id } });
            else if (r.kind === 'curriculum') navigate({ to: '/curricula/$curriculumId', params: { curriculumId: r.id }, search: {} });
            else navigate({ to: '/curricula/runs/$runId', params: { runId: r.id } });
          }),
        });
      }
    }
    for (const p of pages) {
      if (needle && !p.label.toLowerCase().includes(needle)) continue;
      out.push({ key: `page:${p.to}`, group: 'Pages', icon: p.icon, label: p.label, go: go(() => navigate({ to: p.to })) });
    }
    if (needle) {
      for (const r of runs.data?.items ?? []) {
        out.push({
          key: `run:${r.id}`, group: 'Runs', icon: Activity, label: runTitle(r),
          sub: `${robotLabel(r.robot)}${(r.job_type ?? '').toLowerCase()} · ${(r.status ?? '').toLowerCase()} · ${shortId(r.id)}`,
          go: go(() => navigate({ to: '/runs/$runId', params: { runId: r.id } })),
        });
      }
      for (const m of models.data?.items ?? []) {
        out.push({
          key: `model:${m.id}`, group: 'Models', icon: Trophy, label: modelTitle(m),
          sub: `${robotLabel(m.robot)}${m.reward_design?.name ?? 'task reward'} · ${shortId(m.id)}`,
          go: go(() => navigate({ to: '/models/$modelId', params: { modelId: m.id } })),
        });
      }
      for (const c of (curricula.data ?? []).filter((c) => (c.name ?? '').toLowerCase().includes(needle) || c.id.endsWith(needle)).slice(0, 5)) {
        out.push({
          key: `curriculum:${c.id}`, group: 'Curricula', icon: Waypoints, label: c.name ?? shortId(c.id),
          sub: `${robotLabel(c.robot)}${c.stage_count} stage${c.stage_count === 1 ? '' : 's'}`,
          go: go(() => navigate({ to: '/curricula/$curriculumId', params: { curriculumId: c.id }, search: {} })),
        });
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, pages, runs.data, models.data, curricula.data, robots, selectedRobot]);

  useEffect(() => { setActive(0); }, [q]);
  useEffect(() => {
    list.current?.querySelector(`[data-i="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, entries.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
    else if (e.key === 'Enter') { e.preventDefault(); entries[active]?.go(); }
  };

  const loading = q.length > 0 && (runs.isFetching || models.isFetching || curricula.isFetching);
  let lastGroup = '';
  const rows: ReactNode[] = entries.map((e, i) => {
    const header = e.group !== lastGroup;
    lastGroup = e.group;
    return (
      <div key={e.key}>
        {header && <p className="px-3 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{e.group}</p>}
        <button
          data-i={i}
          onMouseMove={() => setActive(i)}
          onClick={e.go}
          className={cn('flex w-full cursor-pointer items-center gap-3 rounded-md px-3 py-2 text-left text-sm', i === active && 'bg-muted')}
        >
          <e.icon className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium">{e.label}</span>
            {e.sub && <span className="block truncate text-xs text-muted-foreground">{e.sub}</span>}
          </span>
          {i === active && <CornerDownLeft className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
        </button>
      </div>
    );
  });

  return (
    <div className="fixed inset-0 z-50 flex justify-center bg-black/40 p-4 pt-[12vh] backdrop-blur-[2px]" onMouseDown={onClose}>
      <div role="dialog" aria-modal="true" aria-label="Go to" className="flex max-h-[70vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border bg-card shadow-xl" onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 border-b px-3">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
          <input
            ref={input}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKey}
            placeholder={`Go to a page, run, model or curriculum${selectedRobot ? ` (${robotName(robots, selectedRobot)})` : ''}… name or id`}
            className="h-12 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
          {loading && <span className="text-xs text-muted-foreground">searching…</span>}
          <kbd className="rounded border px-1 font-mono text-[10px] text-muted-foreground">Esc</kbd>
        </div>
        <div ref={list} className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {rows.length ? rows : (
            <p className="px-3 py-6 text-center text-sm text-muted-foreground">{loading ? 'Searching…' : 'Nothing matches.'}</p>
          )}
        </div>
      </div>
    </div>
  );
}
