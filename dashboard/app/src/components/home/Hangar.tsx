import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ArrowRight, Check, ChevronLeft, ChevronRight, Clapperboard, Film, Pin, Trophy, X } from 'lucide-react';
import { useEffect, useState, type SyntheticEvent } from 'react';
import { api, keys, type HangarClip, type HangarRobot } from '../../lib/api';
import { cn, formatNumber, timeAgo } from '../../lib/utils';
import { toast } from '../feedback';
import { StatusBadge } from '../RunBits';
import { Badge, Button, Card, Progress, Spinner } from '../ui';

/** A robot's headline score in words: "0.4% falls", "100 goals per episode". */
export function formatScore(metric: HangarRobot['metric'], v: number): string {
  if (metric.key === 'fall_rate') return `${(v * 100).toFixed(v > 0 && v < 0.01 ? 2 : 1)}% falls`;
  return `${formatNumber(v, Math.abs(v) >= 100 ? 0 : 2)} ${metric.label.toLowerCase()}`;
}

/** A looping clip: the GIF when there is one (light enough for a grid), else the muted video. */
export function ClipView({ clip, className }: { clip: Pick<HangarClip, 'url' | 'gif_url'>; className?: string }) {
  return clip.gif_url ? (
    <img src={clip.gif_url} alt="" loading="lazy" className={cn('h-full w-full object-cover', className)} />
  ) : (
    <video src={clip.url} muted loop autoPlay playsInline preload="metadata" className={cn('h-full w-full object-cover', className)} />
  );
}

/** How far along the robot is: imported, smoke test, trained, evaluated, curriculum passed. */
function Ladder({ stages, detailed = false }: { stages: HangarRobot['stages']; detailed?: boolean }) {
  const shown = stages.filter((s) => s.supported);
  const reached = [...shown].reverse().find((s) => s.done);
  const next = shown.find((s) => !s.done);
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex gap-1">
        {shown.map((s) => (
          <div key={s.key} title={`${s.label}${s.done ? (s.at ? `, ${timeAgo(s.at)}` : '') : ' (not yet)'}`}
            className={cn('h-1.5 flex-1 rounded-full', s.done ? 'bg-primary' : 'bg-muted')} />
        ))}
      </div>
      {detailed ? (
        <ol className="grid gap-1 text-xs sm:grid-cols-5">
          {shown.map((s) => (
            <li key={s.key} className={cn('flex items-center gap-1', s.done ? 'text-foreground' : 'text-muted-foreground')}>
              {s.done && <Check className="h-3 w-3 text-primary" />}
              <span>{s.label}</span>
              {s.done && s.at && <span className="text-muted-foreground">· {timeAgo(s.at)}</span>}
            </li>
          ))}
        </ol>
      ) : (
        <p className="text-xs text-muted-foreground">
          {reached?.label ?? 'Not started'}{next ? <> · next: {next.label.toLowerCase()}</> : ' · all steps done'}
        </p>
      )}
    </div>
  );
}

/** What the robot is doing now, over its clip. */
function NowBadge({ robot }: { robot: HangarRobot }) {
  if (robot.active) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <StatusBadge status={robot.active.status} />
        {robot.active.percent_complete != null && <span className="text-xs tabular-nums text-white/90">{Math.round(robot.active.percent_complete)}%</span>}
      </span>
    );
  }
  return robot.queued ? <Badge>{robot.queued} queued</Badge> : null;
}

const stop = (e: SyntheticEvent) => e.stopPropagation();

/**
 * Browse a robot's training clips over its card (arrows or the slider) and pin the one
 * that shows it best; "Automatic" goes back to the promoted (or best) model's clip.
 */
function ClipPicker({ robot, onClose }: { robot: HangarRobot; onClose: () => void }) {
  const qc = useQueryClient();
  const query = useQuery({ queryKey: keys.hangarClips(robot.id), queryFn: () => api.hangarClips(robot.id) });
  const list = query.data?.clips ?? [];
  const [index, setIndex] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  // Open on the clip the card shows now.
  useEffect(() => {
    if (index !== null || !list.length) return;
    const hero = robot.hero;
    const at = hero ? list.findIndex((c) => c.run_id === hero.run_id && c.iteration === hero.iteration) : -1;
    setIndex(at >= 0 ? at : 0);
  }, [list, index, robot.hero]);

  const i = Math.min(index ?? 0, Math.max(list.length - 1, 0));
  const clip = list[i];
  const step = (d: number) => setIndex(Math.min(list.length - 1, Math.max(0, i + d)));
  const act = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await fn();
      toast('success', done);
      onClose();
    } catch (e) {
      toast('error', (e as Error).message);
    } finally {
      setBusy(false);
      qc.invalidateQueries({ queryKey: keys.hangar });
    }
  };
  const overlayButton = 'absolute h-7 w-7 bg-black/50 text-white hover:bg-black/70';

  return (
    <div className="absolute inset-0 z-10 flex flex-col bg-black" onClick={stop}
      onKeyDown={(e) => { if (e.key === 'ArrowLeft') step(-1); if (e.key === 'ArrowRight') step(1); if (e.key === 'Escape') onClose(); }}>
      <div className="relative min-h-0 flex-1">
        {query.isLoading ? (
          <div className="grid h-full place-items-center"><Spinner /></div>
        ) : clip ? (
          <video key={clip.url} src={clip.url} muted loop autoPlay playsInline className="h-full w-full object-cover" />
        ) : (
          <div className="grid h-full place-items-center text-xs text-white/70">No clips yet</div>
        )}
        <Button size="icon" variant="ghost" className={cn(overlayButton, 'right-1 top-1')} onClick={onClose} title="Close">
          <X className="h-4 w-4" />
        </Button>
        {list.length > 1 && (
          <>
            <Button size="icon" variant="ghost" className={cn(overlayButton, 'left-1 top-1/2 -translate-y-1/2')}
              onClick={() => step(-1)} disabled={i === 0} title="Previous clip">
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <Button size="icon" variant="ghost" className={cn(overlayButton, 'right-1 top-1/2 -translate-y-1/2')}
              onClick={() => step(1)} disabled={i === list.length - 1} title="Next clip">
              <ChevronRight className="h-4 w-4" />
            </Button>
          </>
        )}
      </div>
      {clip && (
        <div className="flex flex-col gap-1.5 border-t bg-card p-2 text-xs">
          {list.length > 1 && (
            <input type="range" min={0} max={list.length - 1} value={i} aria-label="Scroll through clips"
              onChange={(e) => setIndex(Number(e.target.value))} className="w-full cursor-pointer accent-primary" />
          )}
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-muted-foreground" title={clip.run_name ?? clip.run_id}>
              {clip.run_name ?? clip.run_id.slice(-8)} · iteration {clip.iteration != null ? formatNumber(clip.iteration, 0) : '?'}
              {' '}· {i + 1}/{list.length}
            </span>
            {robot.hero?.pinned && (
              <Button size="sm" variant="ghost" disabled={busy} title="Go back to the promoted (or best) model's clip"
                onClick={() => act(() => api.unpinHangarClip(robot.id), `${robot.display_name}: card clip back to automatic.`)}>
                Automatic
              </Button>
            )}
            <Button size="sm" variant="primary" disabled={busy}
              onClick={() => act(() => api.pinHangarClip(robot.id, clip.run_id, clip.iteration), `${robot.display_name}: card clip pinned.`)}>
              <Pin className="h-3 w-3" /> Use this clip
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

export function RobotCard({ robot, onOpen }: { robot: HangarRobot; onOpen: () => void }) {
  const extra = robot.skills.length - 3;
  const [picking, setPicking] = useState(false);
  return (
    <Card className="group flex cursor-pointer flex-col overflow-hidden transition-shadow hover:shadow-md" onClick={onOpen}>
      <div className="relative aspect-video bg-muted">
        {robot.hero ? (
          <ClipView clip={robot.hero} />
        ) : (
          <div className="grid h-full place-items-center text-xs text-muted-foreground">No clips yet</div>
        )}
        <div className="absolute inset-x-0 top-0 flex items-start justify-end p-2"><NowBadge robot={robot} /></div>
        <Button size="icon" variant="ghost" title="Choose the clip this card shows"
          className="absolute left-2 top-2 h-7 w-7 bg-black/50 text-white opacity-70 hover:bg-black/70 group-hover:opacity-100"
          onClick={(e) => { e.stopPropagation(); setPicking(true); }}>
          <Film className="h-3.5 w-3.5" />
        </Button>
        {robot.hero?.iteration != null && (
          <span className="absolute bottom-2 right-2 inline-flex items-center gap-1 rounded bg-black/60 px-1.5 py-0.5 text-[10px] tabular-nums text-white"
            title={robot.hero.pinned ? 'Picked by hand' : 'Chosen automatically'}>
            {robot.hero.pinned && <Pin className="h-2.5 w-2.5" />}
            iteration {formatNumber(robot.hero.iteration, 0)}
          </span>
        )}
        {picking && <ClipPicker robot={robot} onClose={() => setPicking(false)} />}
      </div>
      <div className="flex flex-1 flex-col gap-3 p-4">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="truncate font-semibold">{robot.display_name}</h3>
          {robot.last_activity && <span className="shrink-0 text-xs text-muted-foreground">{timeAgo(robot.last_activity)}</span>}
        </div>
        {robot.best ? (
          <p className="flex items-center gap-1.5 text-sm">
            <Trophy className="h-3.5 w-3.5 shrink-0 text-amber-500" />
            <span className="truncate">{robot.best.label}</span>
            <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">{formatScore(robot.metric, robot.best.value)}</span>
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">No evaluated model yet</p>
        )}
        {robot.skills.length > 1 && (
          <div className="flex flex-wrap gap-1">
            {robot.skills.slice(0, 3).map((s) => <Badge key={s.task}>{s.label}</Badge>)}
            {extra > 0 && <Badge>+{extra}</Badge>}
          </div>
        )}
        <div className="mt-auto"><Ladder stages={robot.stages} /></div>
      </div>
    </Card>
  );
}

/** Every robot as a card, busiest and most recently active first. */
export function Hangar({ robots, onOpen }: { robots: HangarRobot[]; onOpen: (id: string) => void }) {
  const sorted = [...robots].sort((a, b) =>
    Number(Boolean(b.active)) - Number(Boolean(a.active)) || String(b.last_activity ?? '').localeCompare(String(a.last_activity ?? '')));
  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
      {sorted.map((r) => <RobotCard key={r.id} robot={r} onOpen={() => onOpen(r.id)} />)}
    </div>
  );
}

/** One robot up close: how it learned (clips from first to last), what it can do, and how far along it is. */
export function RobotSpotlight({ robot }: { robot: HangarRobot }) {
  const frames = robot.learn.length ? robot.learn : robot.hero ? [robot.hero] : [];
  return (
    <div className="flex flex-col gap-4">
      <Card className="flex flex-col gap-3 p-4">
        <div className="flex items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Clapperboard className="h-4 w-4" /> Watch it learn
          </h2>
          {frames[frames.length - 1] && (
            <Link to="/runs/$runId" params={{ runId: frames[frames.length - 1].run_id }} search={{ tab: 'media' }}
              className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
              All clips <ArrowRight className="h-3 w-3" />
            </Link>
          )}
        </div>
        {frames.length ? (
          <div className={cn('grid gap-2', frames.length > 1 ? 'grid-cols-2 lg:grid-cols-4' : 'grid-cols-1')}>
            {frames.map((c) => (
              <figure key={`${c.run_id}-${c.iteration}`} className="flex flex-col gap-1">
                <div className="aspect-video overflow-hidden rounded-md bg-muted"><ClipView clip={c} /></div>
                <figcaption className="text-center text-xs tabular-nums text-muted-foreground">
                  iteration {c.iteration != null ? formatNumber(c.iteration, 0) : '?'}
                </figcaption>
              </figure>
            ))}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">No training clips yet. Runs record them as they train.</p>
        )}
      </Card>

      <div className="grid gap-4 lg:grid-cols-[2fr_3fr]">
        <Card className="flex flex-col gap-3 p-4">
          <h2 className="text-sm font-semibold">Skills</h2>
          {robot.skills.length ? (
            <ul className="divide-y text-sm">
              {robot.skills.map((s) => (
                <li key={s.task} className="flex items-center gap-2 py-1.5">
                  <Link to="/models/$modelId" params={{ modelId: s.model_id }} className="truncate hover:underline">{s.label}</Link>
                  <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">{formatScore(robot.metric, s.value)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">Nothing evaluated yet.</p>
          )}
        </Card>
        <Card className="flex flex-col gap-3 p-4">
          <div className="flex items-baseline justify-between">
            <h2 className="text-sm font-semibold">Progress</h2>
            <span className="text-xs text-muted-foreground">
              {robot.trained_runs} training run{robot.trained_runs === 1 ? '' : 's'}
              {robot.curricula.total ? ` · ${robot.curricula.passed}/${robot.curricula.total} curriculum runs passed` : ''}
            </span>
          </div>
          <Ladder stages={robot.stages} detailed />
          {robot.active && (
            <div className="flex items-center gap-3 text-xs text-muted-foreground">
              <Link to="/runs/$runId" params={{ runId: robot.active.id }} className="truncate font-medium text-foreground hover:underline">
                {robot.active.name ?? 'Current run'}
              </Link>
              <Progress value={robot.active.percent_complete} className="flex-1" />
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
