import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Box, ExternalLink, Film } from 'lucide-react';
import { api, keys, type Run } from '../../lib/api';
import { useRobots } from '../../lib/robots';
import { cn } from '../../lib/utils';
import { Spinner } from '../ui';

export type ViewMode = 'video' | 'live';

const MODE_KEY = 'run-view-mode';
// The worker stops the viewer ~90 s after the last renewal.
const RENEW_MS = 30_000;

/** Host port of the run's live 3D view, or null when its robot has none or it isn't a training run. */
export function useLivePort(run: Run): number | null {
  const { data: robots } = useRobots();
  const port = robots?.find((r) => r.id === run.robot)?.live_view_port ?? null;
  return run.job_type === 'TRAIN' ? port : null;
}

/** Video or live 3D, remembered across runs and reloads. */
export function useViewMode(): [ViewMode, (mode: ViewMode) => void] {
  const [mode, setMode] = useState<ViewMode>(() => (localStorage.getItem(MODE_KEY) === 'live' ? 'live' : 'video'));
  return [mode, (m) => { localStorage.setItem(MODE_KEY, m); setMode(m); }];
}

export function ViewToggle({ mode, onChange }: { mode: ViewMode; onChange: (mode: ViewMode) => void }) {
  const options: [ViewMode, string, typeof Film][] = [['video', 'Video', Film], ['live', 'Live 3D', Box]];
  return (
    <div role="radiogroup" aria-label="Training view" className="inline-flex rounded-md border bg-muted p-0.5">
      {options.map(([value, label, Icon]) => (
        <button
          key={value}
          type="button"
          role="radio"
          aria-checked={mode === value}
          onClick={() => onChange(value)}
          className={cn(
            'inline-flex h-6 items-center gap-1.5 rounded px-2 text-xs font-medium transition-colors',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            mode === value ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          <Icon className="h-3.5 w-3.5" /> {label}
        </button>
      ))}
    </div>
  );
}

/**
 * The robot's viser view of this run, embedded. While mounted it keeps asking the
 * robot's worker to show this run; the worker starts the viewer (about a minute to
 * load the task) and stops it once nobody asks.
 */
export function LiveView({ run, port, className }: { run: Run; port: number; className?: string }) {
  const qc = useQueryClient();
  useEffect(() => {
    const ask = () => api.watchLive(run.robot, run.id)
      .then((v) => qc.setQueryData(keys.liveView(run.robot), v))
      .catch(() => undefined);
    void ask();
    const timer = window.setInterval(ask, RENEW_MS);
    return () => window.clearInterval(timer);
  }, [run.robot, run.id, qc]);
  const { data } = useQuery({
    queryKey: keys.liveView(run.robot),
    queryFn: () => api.liveView(run.robot),
    refetchInterval: 3_000,
  });

  const url = `${window.location.protocol}//${window.location.hostname}:${port}/`;
  const mine = data?.showing === run.id;
  if (mine && data?.status === 'ready') {
    return (
      <div className={cn('flex flex-col gap-1.5', className)}>
        <iframe
          src={url}
          title={`Live 3D view of run ${run.id}`}
          className="aspect-video w-full rounded-lg border bg-black"
          allow="fullscreen"
        />
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            {data.checkpoint ? <>Playing <span className="font-mono text-foreground">{data.checkpoint}</span>; follows new checkpoints.</> : 'Follows new checkpoints.'}
          </span>
          <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-foreground">
            Open in a tab <ExternalLink className="h-3 w-3" />
          </a>
        </div>
      </div>
    );
  }

  let message = 'Starting the live view. Loading the task on the GPU takes about a minute.';
  if (mine && data?.status === 'waiting') message = "Waiting for this run's first checkpoint.";
  else if (data?.showing && !mine) message = 'Switching the live view over from another run.';
  const failed = mine && data?.status === 'failed';
  return (
    <div className={cn('grid aspect-video place-items-center rounded-lg border bg-muted p-6 text-center', className)}>
      {failed ? (
        <div className="flex max-w-full flex-col gap-2">
          <p className="text-sm font-medium">The live view didn't start. It retries in a minute.</p>
          {data?.error && (
            <pre className="max-h-40 overflow-auto rounded bg-background p-2 text-left text-[11px] text-muted-foreground">{data.error}</pre>
          )}
        </div>
      ) : (
        <div className="flex flex-col items-center gap-3 text-sm text-muted-foreground">
          <Spinner />
          {message}
        </div>
      )}
    </div>
  );
}
