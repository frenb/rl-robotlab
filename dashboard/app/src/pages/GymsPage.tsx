// Gym collection: catalog descriptions grouped by task, with Train for a runnable gym.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { ChevronLeft, ChevronRight, ImageIcon, Pin, X } from 'lucide-react';
import { useEffect, useState, type SyntheticEvent } from 'react';
import { toast } from '../components/feedback';
import { ClipView } from '../components/home/Hangar';
import { Modal } from '../components/Modal';
import { RobotBadge } from '../components/RunBits';
import { Badge, Button, Card, Empty, Input, Spinner } from '../components/ui';
import { api, keys, type GymCollectionItem, type HangarClip } from '../lib/api';
import { robotName, useRobots, useSelectedRobot } from '../lib/robots';
import { cn, formatNumber } from '../lib/utils';

export interface GymsSearch { task?: string; status?: 'runnable' | 'listed'; q?: string; gym?: string }

export function GymsPage() {
  const search = useSearch({ strict: false }) as GymsSearch;
  const navigate = useNavigate();
  const [robot] = useSelectedRobot();
  const { data: robots } = useRobots();
  const [draft, setDraft] = useState(search.q ?? '');
  const query = { robot: robot || undefined, task: search.task, status: search.status, q: search.q };
  const collection = useQuery({
    queryKey: keys.gymCollection(query),
    queryFn: () => api.gymCollection(query),
  });

  const setSearch = (next: GymsSearch) => {
    navigate({
      to: '/gyms',
      search: {
        task: next.task,
        status: next.status,
        q: next.q,
        gym: next.gym,
      },
      replace: true,
    });
  };

  const tasks = collection.data?.tasks ?? [];
  const groups = collection.data?.groups ?? [];
  const openGym = search.gym
    ? groups.flatMap((group) => group.gyms).find((gym) => gym.id === search.gym || gym.catalog_id === search.gym)
    : undefined;
  const closeGym = () => setSearch({ ...search, gym: undefined });

  return (
    <div className="mx-auto flex max-w-7xl flex-col gap-6 p-4 sm:p-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Gyms</h1>
        <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
          Environments grouped by the task they train.
          {robot ? ` Showing gyms for ${robotName(robots, robot)}.` : ' Pick a robot in the sidebar to narrow the list.'}
          {' '}A published gym is a shared course: list the environment and the task here, then anyone can train on it once it is registered.
        </p>
      </div>

      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setSearch({ ...search, status: undefined })}
            className={chip(!search.status)}
          >
            All
          </button>
          <button
            type="button"
            onClick={() => setSearch({ ...search, status: 'runnable' })}
            className={chip(search.status === 'runnable')}
          >
            Ready to train
          </button>
          <button
            type="button"
            onClick={() => setSearch({ ...search, status: 'listed' })}
            className={chip(search.status === 'listed')}
          >
            Listed
          </button>
          {collection.data && (
            <span className="text-xs text-muted-foreground">
              {collection.data.runnable} ready · {collection.data.listed} listed
            </span>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => setSearch({ ...search, task: undefined })} className={chip(!search.task)}>
            Every task
          </button>
          {tasks.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setSearch({ ...search, task: t.id === search.task ? undefined : t.id })}
              className={chip(search.task === t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
        <form
          className="flex max-w-md gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setSearch({ ...search, q: draft.trim() || undefined });
          }}
        >
          <Input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Search gyms, environments, or contributors"
            aria-label="Search gyms"
          />
          <Button type="submit" variant="outline">Search</Button>
        </form>
      </div>

      {collection.error ? (
        <Empty title="Couldn't load the gym collection">{(collection.error as Error).message}</Empty>
      ) : collection.isLoading ? (
        <div className="grid place-items-center py-24"><Spinner /></div>
      ) : !groups.length ? (
        <Empty title="No gyms in this view">Clear a filter, or list a gym in the collection.</Empty>
      ) : (
        groups.map((group) => (
          <section key={group.id} className="flex flex-col gap-3">
            <div>
              <h2 className="text-sm font-semibold">{group.label}</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">{group.description}</p>
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              {group.gyms.map((gym) => (
                <GymCard key={gym.id} gym={gym} onOpen={() => setSearch({ ...search, gym: gym.id })} />
              ))}
            </div>
          </section>
        ))
      )}

      {openGym && (
        <Modal
          title={openGym.name}
          description={openGym.environment}
          onClose={closeGym}
          className="max-w-4xl"
        >
          {(openGym.images ?? []).length ? (
            <div className="grid gap-3 sm:grid-cols-2">
              {openGym.images.map((src) => (
                <figure key={src} className="overflow-hidden rounded-lg border bg-muted">
                  <img src={src} alt={`${openGym.name}: ${imageLabel(src)}`} className="w-full object-cover" />
                  <figcaption className="px-2 py-1.5 text-xs capitalize text-muted-foreground">{imageLabel(src)}</figcaption>
                </figure>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">No stills are listed for this gym yet.</p>
          )}
          <p className="mt-4 text-sm">{openGym.objective}</p>
        </Modal>
      )}
    </div>
  );
}

function imageLabel(src: string) {
  try {
    const path = new URL(src, 'http://local').searchParams.get('path') || src;
    const base = path.split('/').pop() || path;
    return base.replace(/\.[^.]+$/, '').replace(/[-_]/g, ' ');
  } catch {
    return src;
  }
}

function chip(active: boolean) {
  return cn(
    'h-8 cursor-pointer rounded-lg border px-3 text-sm transition-colors',
    active ? 'border-primary bg-card font-medium shadow-sm' : 'bg-card text-muted-foreground hover:text-foreground',
  );
}

type CoverOption =
  | { kind: 'image'; url: string }
  | { kind: 'clip'; clip: HangarClip };

const stop = (e: SyntheticEvent) => e.stopPropagation();

/**
 * Browse what a gym's card can show (its stills, then clips of runs trained on it) with
 * the arrows or the slider, and pin one; "Automatic" goes back to the first still.
 */
function CoverPicker({ gym, onClose }: { gym: GymCollectionItem; onClose: () => void }) {
  const qc = useQueryClient();
  const query = useQuery({ queryKey: keys.gymCovers(gym.id), queryFn: () => api.gymCovers(gym.id) });
  const options: CoverOption[] = [
    ...(query.data?.images ?? []).map((url) => ({ kind: 'image' as const, url })),
    ...(query.data?.clips ?? []).map((clip) => ({ kind: 'clip' as const, clip })),
  ];
  const [index, setIndex] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  // Open on what the card shows now.
  useEffect(() => {
    if (index !== null || !options.length) return;
    const cover = gym.cover;
    const at = !cover ? -1 : options.findIndex((o) => (o.kind === 'image'
      ? cover.kind === 'image' && o.url === cover.url
      : cover.kind === 'clip' && o.clip.run_id === cover.run_id && o.clip.iteration === cover.iteration));
    setIndex(at >= 0 ? at : 0);
  }, [options, index, gym.cover]);

  const i = Math.min(index ?? 0, Math.max(options.length - 1, 0));
  const option = options[i];
  const step = (d: number) => setIndex(Math.min(options.length - 1, Math.max(0, i + d)));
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
      qc.invalidateQueries({ queryKey: ['gym-collection'] });
    }
  };
  const overlayButton = 'absolute h-7 w-7 bg-black/50 text-white hover:bg-black/70';
  const label = !option ? ''
    : option.kind === 'image' ? `Still · ${imageLabel(option.url)}`
      : `${option.clip.run_name ?? option.clip.run_id.slice(-8)} · iteration ${option.clip.iteration != null ? formatNumber(option.clip.iteration, 0) : '?'}`;

  return (
    <div className="absolute inset-0 z-10 flex flex-col bg-black" onClick={stop}
      onKeyDown={(e) => { stop(e); if (e.key === 'ArrowLeft') step(-1); if (e.key === 'ArrowRight') step(1); if (e.key === 'Escape') onClose(); }}>
      <div className="relative min-h-0 flex-1">
        {query.isLoading ? (
          <div className="grid h-full place-items-center"><Spinner /></div>
        ) : !option ? (
          <div className="grid h-full place-items-center px-6 text-center text-xs text-white/70">
            No stills or training clips yet. Runs on this gym record clips as they train.
          </div>
        ) : option.kind === 'image' ? (
          <img src={option.url} alt="" className="h-full w-full object-cover" />
        ) : (
          <video key={option.clip.url} src={option.clip.url} muted loop autoPlay playsInline className="h-full w-full object-cover" />
        )}
        <Button size="icon" variant="ghost" className={cn(overlayButton, 'right-1 top-1')} onClick={onClose} title="Close">
          <X className="h-4 w-4" />
        </Button>
        {options.length > 1 && (
          <>
            <Button size="icon" variant="ghost" className={cn(overlayButton, 'left-1 top-1/2 -translate-y-1/2')}
              onClick={() => step(-1)} disabled={i === 0} title="Previous">
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <Button size="icon" variant="ghost" className={cn(overlayButton, 'right-1 top-1/2 -translate-y-1/2')}
              onClick={() => step(1)} disabled={i === options.length - 1} title="Next">
              <ChevronRight className="h-4 w-4" />
            </Button>
          </>
        )}
      </div>
      {(option || gym.cover?.pinned) && (
        <div className="flex flex-col gap-1.5 border-t bg-card p-2 text-xs">
          {options.length > 1 && (
            <input type="range" min={0} max={options.length - 1} value={i} aria-label="Scroll through images and clips"
              onChange={(e) => setIndex(Number(e.target.value))} className="w-full cursor-pointer accent-primary" />
          )}
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-muted-foreground" title={label}>
              {label}{option ? ` · ${i + 1}/${options.length}` : ''}
            </span>
            {gym.cover?.pinned && (
              <Button size="sm" variant="ghost" disabled={busy} title="Go back to the gym's first still"
                onClick={() => act(() => api.unpinGymCover(gym.id), `${gym.name}: card image back to automatic.`)}>
                Automatic
              </Button>
            )}
            {option && (
              <Button size="sm" variant="primary" disabled={busy}
                onClick={() => act(() => api.pinGymCover(gym.id, option.kind === 'image'
                  ? { image: option.url }
                  : { run_id: option.clip.run_id, iteration: option.clip.iteration }), `${gym.name}: card image pinned.`)}>
                <Pin className="h-3 w-3" /> Use this
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function GymCard({ gym, onOpen }: { gym: GymCollectionItem; onOpen: () => void }) {
  const trainRobot = gym.status === 'runnable' ? gym.robots[0] : undefined;
  const cover = gym.cover;
  const [picking, setPicking] = useState(false);
  const pick = (e: SyntheticEvent) => { e.stopPropagation(); setPicking(true); };
  return (
    <Card
      className="group flex cursor-pointer flex-col gap-3 p-4 transition-colors hover:border-primary/40"
      onClick={onOpen}
      onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onOpen(); } }}
      role="button"
      tabIndex={0}
      aria-label={`Open ${gym.name}`}
    >
      {(cover || picking) && (
        <div className={cn('relative w-full overflow-hidden rounded-lg bg-muted', picking ? 'aspect-video' : 'h-36')}>
          {cover && (cover.kind === 'image'
            ? <img src={cover.url} alt="" className="h-full w-full object-cover" />
            : <ClipView clip={cover} />)}
          {cover && !picking && (
            <Button size="icon" variant="ghost" title="Choose the image this card shows" onClick={pick}
              className="absolute left-2 top-2 h-7 w-7 bg-black/50 text-white opacity-70 hover:bg-black/70 group-hover:opacity-100">
              <ImageIcon className="h-3.5 w-3.5" />
            </Button>
          )}
          {cover?.pinned && !picking && (
            <span className="absolute bottom-2 right-2 inline-flex items-center gap-1 rounded bg-black/60 px-1.5 py-0.5 text-[10px] tabular-nums text-white"
              title="Picked by hand">
              <Pin className="h-2.5 w-2.5" />
              {cover.iteration != null ? `iteration ${formatNumber(cover.iteration, 0)}` : 'pinned'}
            </span>
          )}
          {picking && <CoverPicker gym={gym} onClose={() => setPicking(false)} />}
        </div>
      )}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium">{gym.name}</p>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <Badge tone={gym.status === 'runnable' ? 'green' : 'amber'}>
              {gym.status === 'runnable' ? 'Ready' : 'Listed'}
            </Badge>
            {gym.robots.map((id) => <RobotBadge key={id} robot={id} />)}
            {!cover && !picking && (
              <button type="button" onClick={pick} title="Choose an image for this card"
                className="grid h-6 w-6 cursor-pointer place-items-center rounded-md text-muted-foreground opacity-60 hover:bg-muted hover:text-foreground group-hover:opacity-100">
                <ImageIcon className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
        {trainRobot && gym.gym_id ? (
          <Link
            to="/runs/new"
            search={{ robot: trainRobot, gym: gym.gym_id }}
            onClick={(e) => e.stopPropagation()}
            className="inline-flex h-8 shrink-0 items-center rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90"
          >
            Train
          </Link>
        ) : (
          <span className="shrink-0 text-xs text-muted-foreground">Import to train</span>
        )}
      </div>
      <div>
        <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">Environment</p>
        <p className="mt-1 text-sm">{gym.environment}</p>
      </div>
      <div>
        <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">Task</p>
        <p className="mt-1 text-sm">{gym.objective}</p>
      </div>
      <p className="text-xs text-muted-foreground">
        {[gym.contributor && `by ${gym.contributor}`, gym.license, gym.source].filter(Boolean).join(' · ')}
      </p>
    </Card>
  );
}