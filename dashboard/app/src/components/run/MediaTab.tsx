import { useEffect, useMemo, useState, type SyntheticEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, Play } from 'lucide-react';
import { api, isLive, keys, type Run } from '../../lib/api';
import { cn, formatNumber } from '../../lib/utils';
import { Button, Card, CardHeader, Empty, Spinner } from '../ui';
import { LiveView, useLivePort, useViewMode, ViewToggle } from './LiveView';

const PAGE_SIZE = 12;

export function useRunMedia(run: Run) {
  return useQuery({
    queryKey: keys.media(run.id),
    queryFn: () => api.media(run.id),
    // mjlab clips land one-by-one while the job is still IN_PROGRESS (post-train
    // render); poll often enough that the Media tab fills in incrementally.
    refetchInterval: isLive(run) ? 5_000 : false,
  });
}

type Clip = { iteration: number | null; url: string; gif_url: string | null };

/** Seek a paused preview video to a near-first frame so the tile isn't blank. */
function showPosterFrame(e: SyntheticEvent<HTMLVideoElement>) {
  const v = e.currentTarget;
  if (v.dataset.posterReady === '1') return;
  const t = Number.isFinite(v.duration) && v.duration > 0 ? Math.min(0.25, v.duration * 0.05) : 0.1;
  const mark = () => { v.dataset.posterReady = '1'; };
  v.addEventListener('seeked', mark, { once: true });
  try {
    v.currentTime = t;
  } catch {
    mark();
  }
}

function ClipTile({
  clip,
  active,
  onPlay,
  onStop,
}: {
  clip: Clip;
  active: boolean;
  onPlay: () => void;
  onStop: () => void;
}) {
  if (active) {
    return (
      <Card className="overflow-hidden ring-2 ring-primary/40">
        <video
          key={clip.url}
          src={clip.url}
          controls
          muted
          playsInline
          autoPlay
          preload="auto"
          className="aspect-video w-full bg-black"
        />
        <div className="flex items-center justify-between gap-2 px-3 py-2">
          <p className="text-xs text-muted-foreground">
            Step <span className="font-medium tabular-nums text-foreground">{formatNumber(clip.iteration, 0)}</span>
          </p>
          <Button type="button" size="sm" variant="ghost" onClick={onStop}>
            Close
          </Button>
        </div>
      </Card>
    );
  }

  return (
    <Card className="overflow-hidden">
      <button
        type="button"
        onClick={onPlay}
        className={cn(
          'group relative block aspect-video w-full overflow-hidden bg-muted',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        )}
        aria-label={`Play clip at step ${clip.iteration ?? '?'}`}
      >
        <video
          src={clip.url}
          muted
          playsInline
          preload="metadata"
          onLoadedMetadata={showPosterFrame}
          className="pointer-events-none absolute inset-0 h-full w-full object-cover"
        />
        <span className="absolute inset-0 grid place-items-center bg-black/25 transition-colors group-hover:bg-black/35">
          <span className="grid h-10 w-10 place-items-center rounded-full border border-white/30 bg-black/50 text-white shadow-sm transition-transform group-hover:scale-105">
            <Play className="h-4 w-4 fill-current" />
          </span>
        </span>
      </button>
      <p className="px-3 py-2 text-xs text-muted-foreground">
        Step <span className="font-medium tabular-nums text-foreground">{formatNumber(clip.iteration, 0)}</span>
      </p>
    </Card>
  );
}

export function MediaTab({ run }: { run: Run }) {
  const port = useLivePort(run);
  const [mode, setMode] = useViewMode();
  if (!port) return <VideoMedia run={run} />;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex justify-end"><ViewToggle mode={mode} onChange={setMode} /></div>
      {mode === 'live'
        ? <Card className="p-4"><LiveView run={run} port={port} /></Card>
        : <VideoMedia run={run} />}
    </div>
  );
}

function VideoMedia({ run }: { run: Run }) {
  const { data, isLoading } = useRunMedia(run);
  const clips = useMemo(() => (data?.clips ? [...data.clips].reverse() : []), [data?.clips]);
  const pageCount = Math.max(1, Math.ceil(clips.length / PAGE_SIZE));
  const [page, setPage] = useState(0);
  const [activeUrl, setActiveUrl] = useState<string | null>(null);

  // Keep page in range when new clips arrive on a live run.
  useEffect(() => {
    setPage((p) => Math.min(p, pageCount - 1));
  }, [pageCount]);

  const pageClips = clips.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE);

  // Drop the open player when the user pages away or the clip disappears.
  useEffect(() => {
    if (!activeUrl) return;
    const stillHere = clips.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE).some((c) => c.url === activeUrl);
    if (!stillHere) setActiveUrl(null);
  }, [activeUrl, page, clips]);

  if (isLoading) return <div className="grid place-items-center py-16"><Spinner /></div>;
  if (!data || (!data.progress_video && !clips.length)) {
    return (
      <Empty title="No videos yet">
        Training and demo runs record periodic clips, and a progression video when they finish.
      </Empty>
    );
  }

  const from = clips.length ? page * PAGE_SIZE + 1 : 0;
  const to = Math.min(clips.length, page * PAGE_SIZE + PAGE_SIZE);

  return (
    <div className="flex flex-col gap-6">
      {data.progress_video && (
        <Card className="overflow-hidden">
          <CardHeader title="Progression" description="Clips of evenly spaced steps, stitched when the run finished." />
          <div className="p-4">
            <video
              src={data.progress_video}
              controls
              muted
              loop
              playsInline
              preload="metadata"
              className="max-h-[60vh] w-full rounded-lg bg-black"
            />
          </div>
        </Card>
      )}
      {clips.length > 0 && (
        <div>
          <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
            <h3 className="text-sm font-semibold">
              Saved clips{' '}
              <span className="font-normal text-muted-foreground">
                · newest first · click to play (one at a time)
              </span>
            </h3>
            <p className="text-xs tabular-nums text-muted-foreground">
              {from}–{to} of {formatNumber(clips.length, 0)}
            </p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {pageClips.map((c) => (
              <ClipTile
                key={c.url}
                clip={c}
                active={activeUrl === c.url}
                onPlay={() => setActiveUrl(c.url)}
                onStop={() => setActiveUrl(null)}
              />
            ))}
          </div>
          {pageCount > 1 && (
            <div className="mt-4 flex items-center justify-center gap-2">
              <Button
                type="button"
                size="sm"
                disabled={page <= 0}
                onClick={() => { setActiveUrl(null); setPage((p) => Math.max(0, p - 1)); }}
                aria-label="Previous page"
              >
                <ChevronLeft className="h-3.5 w-3.5" /> Prev
              </Button>
              <span className="min-w-[7rem] text-center text-xs tabular-nums text-muted-foreground">
                Page {page + 1} / {pageCount}
              </span>
              <Button
                type="button"
                size="sm"
                disabled={page >= pageCount - 1}
                onClick={() => { setActiveUrl(null); setPage((p) => Math.min(pageCount - 1, p + 1)); }}
                aria-label="Next page"
              >
                Next <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Newest clip, for the overview. */
export function LatestClip({ run }: { run: Run }) {
  const { data } = useRunMedia(run);
  const clip = data?.clips[data.clips.length - 1];
  const src = data?.progress_video ?? clip?.url;
  if (!src) return <div className="grid aspect-video place-items-center rounded-lg bg-muted text-xs text-muted-foreground">No clip yet</div>;
  return (
    <div className="flex flex-col gap-1.5">
      <video
        key={src}
        src={src}
        controls
        muted
        loop
        autoPlay
        playsInline
        preload="metadata"
        className="aspect-video w-full rounded-lg bg-black"
      />
      <p className="text-xs text-muted-foreground">
        {data?.progress_video ? 'Progression video' : `Iteration ${formatNumber(clip?.iteration, 0)}`}
      </p>
    </div>
  );
}
