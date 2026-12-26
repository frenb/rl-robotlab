// The chain a run belongs to, as clickable chips: gym > reward design > experiment design >
// curriculum stage > run > checkpoints > insights (or media). Shown on the run, model and
// insights pages so you can move from any of them to what the run was built from or produced.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Activity, Box, ChevronRight, Film, FlaskConical, Layers, Palette, Trophy, Waypoints } from 'lucide-react';
import { Fragment, type ReactNode } from 'react';
import { api, keys, type Run } from '../lib/api';
import { useRobots } from '../lib/robots';
import { cn, shortId } from '../lib/utils';
import { runTitle } from './RunBits';

const CHIP = 'inline-flex max-w-[18rem] items-center gap-1.5 rounded-md border bg-card px-2 py-1 text-xs transition-colors hover:bg-muted';
const PLAIN = 'inline-flex max-w-[18rem] items-center gap-1.5 rounded-md border border-dashed px-2 py-1 text-xs';

/** A published reward spec's design id is spec:<spec id>:<robot>; it opens on the Reward specs tab. */
export function specIdOf(designId: string | null | undefined): string | null {
  const m = /^spec:([^:]+):/.exec(designId ?? '');
  return m ? m[1] : null;
}

function Label({ icon, kind, text }: { icon: ReactNode; kind: string; text: string }) {
  return (
    <>
      <span className="shrink-0 text-muted-foreground">{icon}</span>
      {kind && <span className="shrink-0 text-muted-foreground">{kind}</span>}
      <span className="truncate font-medium text-foreground">{text}</span>
    </>
  );
}

/** A design chip: reward spec or experiment design pages when there is one, else a plain label. */
export function DesignChip({ kind, id, name, runId }: { kind: 'reward' | 'experiment'; id?: string | null; name?: string | null; runId?: string }) {
  const icon = kind === 'reward' ? <Palette className="h-3.5 w-3.5" /> : <FlaskConical className="h-3.5 w-3.5" />;
  const label = kind === 'reward' ? 'Reward' : 'Experiment';
  if (!id) {
    return (
      <span className={PLAIN} title={kind === 'reward' ? "The task's own reward" : 'Trainer defaults'}>
        <Label icon={icon} kind={label} text={name || (kind === 'reward' ? 'task default' : 'defaults')} />
      </span>
    );
  }
  const text = name || id;
  if (kind === 'experiment') {
    return (
      <Link to="/design/$tab/$itemId" params={{ tab: 'experiments', itemId: id }} search={{}} className={CHIP} title="Open this experiment design">
        <Label icon={icon} kind={label} text={text} />
      </Link>
    );
  }
  const spec = specIdOf(id);
  if (spec) {
    return (
      <Link to="/design/$tab/$itemId" params={{ tab: 'specs', itemId: spec }} search={{}} className={CHIP} title="Open the reward spec this design was compiled from">
        <Label icon={icon} kind={label} text={text} />
      </Link>
    );
  }
  // Hand-written designs have no page in the app; the run's Config tab shows the code it trained with.
  return runId ? (
    <Link to="/runs/$runId" params={{ runId }} search={{ tab: 'config' }} className={CHIP} title="Hand-written reward design: see the code this run trained with">
      <Label icon={icon} kind={label} text={text} />
    </Link>
  ) : (
    <span className={PLAIN} title="Hand-written reward design"><Label icon={icon} kind={label} text={text} /></span>
  );
}

export function Lineage({ run, current, downstream = true, className }: {
  run: Run;
  /** The page it sits on, whose own chip is left out. */
  current?: 'run' | 'model' | 'insights';
  /** Also show what the run produced (checkpoints, insights or media). The run page has buttons for those. */
  downstream?: boolean;
  className?: string;
}) {
  const { data: robots } = useRobots();
  // A run of a model (EVAL, EXPORT, VIDEO) takes its chain from the training run that made the model.
  const sourceId = run.source_job_id && run.source_job_id !== run.id ? run.source_job_id : null;
  const { data: sourceDetail } = useQuery({ queryKey: keys.run(sourceId ?? ''), queryFn: () => api.run(sourceId!), enabled: !!sourceId, staleTime: 60_000 });
  const source = sourceDetail?.run ?? null;
  const up = source ?? run;
  const weakness = Boolean(robots?.find((r) => r.id === run.robot)?.supports?.weakness_map);
  const train = run.job_type === 'TRAIN';
  const upTrain = up.job_type === 'TRAIN';
  const gymId = run.gym_id ?? up.gym_id;
  const gymText = run.gym_name || run.task_id || up.gym_name || up.task_id;
  const chips: ReactNode[] = [];

  if (gymText) {
    chips.push(gymId ? (
      <Link key="gym" to="/gyms" search={{ gym: gymId }} className={CHIP} title="Open this gym">
        <Label icon={<Box className="h-3.5 w-3.5" />} kind="Gym" text={gymText} />
      </Link>
    ) : (
      <span key="gym" className={PLAIN}><Label icon={<Box className="h-3.5 w-3.5" />} kind="Gym" text={gymText} /></span>
    ));
  }
  if (upTrain || up.reward_design_id || up.reward_design_name) {
    chips.push(<DesignChip key="reward" kind="reward" id={up.reward_design_id} name={up.reward_design_name} runId={up.id} />);
  }
  if (upTrain || up.experiment_design_id || up.experiment_design_name) {
    chips.push(<DesignChip key="experiment" kind="experiment" id={up.experiment_design_id} name={up.experiment_design_name} />);
  }
  if (up.curriculum_id || up.curriculum_run_id) {
    const text = [up.curriculum_name ?? 'curriculum', up.curriculum_stage_name].filter(Boolean).join(' · ');
    const icon = <Waypoints className="h-3.5 w-3.5" />;
    chips.push(up.curriculum_id ? (
      <Link key="curriculum" to="/curricula/$curriculumId" params={{ curriculumId: up.curriculum_id }} search={{}} className={CHIP} title="Open the curriculum this run is a stage of">
        <Label icon={icon} kind="Curriculum" text={text} />
      </Link>
    ) : (
      <Link key="curriculum" to="/curricula/runs/$runId" params={{ runId: up.curriculum_run_id! }} className={CHIP} title="Open the curriculum run">
        <Label icon={icon} kind="Curriculum" text={text} />
      </Link>
    ));
  }
  if (sourceId) {
    const verb = run.job_type === 'EXPORT' ? 'Exports' : run.job_type === 'VIDEO' ? 'Renders' : 'Evaluates';
    chips.push(
      <Link key="source" to="/runs/$runId" params={{ runId: sourceId }} search={{}} className={CHIP} title="The training run whose checkpoint this run uses">
        <Label icon={<Activity className="h-3.5 w-3.5" />} kind={verb} text={source ? runTitle(source) : shortId(sourceId)} />
      </Link>,
    );
  }
  if (current !== 'run') {
    chips.push(
      <Link key="run" to="/runs/$runId" params={{ runId: run.id }} search={{}} className={CHIP} title="Open the run">
        <Label icon={<Activity className="h-3.5 w-3.5" />} kind="Run" text={runTitle(run)} />
      </Link>,
    );
  }
  if (downstream && train) {
    chips.push(
      <Link key="checkpoints" to="/models" search={{ run: run.id, filter: 'all' }} className={CHIP} title="The checkpoints this run saved">
        <Label icon={<Trophy className="h-3.5 w-3.5" />} kind="" text="Checkpoints" />
      </Link>,
    );
  }
  if (downstream && current !== 'insights' && weakness && (train || run.job_type === 'EVAL')) {
    chips.push(
      <Link key="insights" to="/insights" search={{ run: run.id }} className={CHIP} title="Where on the track it drives badly">
        <Label icon={<Layers className="h-3.5 w-3.5" />} kind="" text="Insights" />
      </Link>,
    );
  } else if (downstream && train && !weakness) {
    chips.push(
      <Link key="media" to="/runs/$runId" params={{ runId: run.id }} search={{ tab: 'media' }} className={CHIP} title="Clips of the policy across training">
        <Label icon={<Film className="h-3.5 w-3.5" />} kind="" text="Media" />
      </Link>,
    );
  }

  if (!chips.length) return null;
  return (
    <nav aria-label="Lineage" className={cn('flex flex-wrap items-center gap-1', className)}>
      {chips.map((chip, i) => (
        <Fragment key={i}>
          {i > 0 && <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground/60" />}
          {chip}
        </Fragment>
      ))}
    </nav>
  );
}
