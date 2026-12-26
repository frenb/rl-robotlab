// "Next step" menu: the usual follow-ups from a run, each opening its target with the run's
// context filled in. Pages with a form get a prefilled link (curricula: ?from_run=); the rest
// hand a written request to SMART-E (lib/askAgent), which the user edits and sends.
import { Link } from '@tanstack/react-router';
import { ChevronDown, FlaskConical, Palette, Sparkles, Stethoscope, Waypoints } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import type { Run } from '../lib/api';
import { askAgent } from '../lib/askAgent';
import { isMjlab, useRobots } from '../lib/robots';
import { shortId } from '../lib/utils';
import { useCurriculumCaps } from '../pages/CurriculaPage';
import { runTitle } from './RunBits';

const ITEM = 'flex w-full cursor-pointer items-start gap-2.5 rounded-md px-2.5 py-2 text-left text-sm hover:bg-muted';

function Item({ icon, title, hint, agent }: { icon: ReactNode; title: string; hint: string; agent?: boolean }) {
  return (
    <>
      <span className="mt-0.5 shrink-0 text-muted-foreground">{icon}</span>
      <span className="min-w-0">
        <span className="flex items-center gap-1.5 font-medium">{title}{agent && <Sparkles className="h-3 w-3 text-primary" aria-label="opens SMART-E" />}</span>
        <span className="block text-xs text-muted-foreground">{hint}</span>
      </span>
    </>
  );
}

/** One line that names the run the way the console tools take it. */
export function runRef(run: Run) {
  const parts = [`run ${run.id}`, `"${runTitle(run)}"`, `robot ${run.robot}`];
  if (run.gym_id || run.gym_name) parts.push(`gym ${run.gym_id ?? run.gym_name}`);
  parts.push(`reward design ${run.reward_design_name ?? run.reward_design_id ?? 'task default'}`);
  if (run.experiment_design_name || run.experiment_design_id) parts.push(`experiment design ${run.experiment_design_name ?? run.experiment_design_id}`);
  if (run.budget) parts.push(`budget ${run.budget}`);
  return parts.join(', ');
}

export function improveRewardPrompt(run: Run, mjlab: boolean) {
  return mjlab
    ? `Use the design-reward skill on ${runRef(run)}. First look at how it behaves (metrics and clips across training) and tell me which behaviour the reward should change, then draft the design, lint and check it. Don't queue training yet.`
    : `Propose a change to the reward design of ${runRef(run)}. Start from where it drives badly (difficult sections and the weakness map), say what the reward should change and why, then draft it and lint it. Don't queue training yet.`;
}

export function weakSpotsPrompt(run: Run) {
  return `Look at where ${runRef(run)} drives badly: the hardest goal gates and the weakness map hotspots. Say which ones matter, then propose the next step to fix them (a reward change, a curriculum stage or start positions), and draft it without queueing anything.`;
}

export function abTestPrompt(run: Run) {
  return `Set up an experiment with ${runRef(run)} as the control (same gym, designs and budget). Ask me which change to test and which metric decides it, then show it as a dry run before creating it.`;
}

export function NextSteps({ run }: { run: Run }) {
  const { data: robots } = useRobots();
  const { data: caps } = useCurriculumCaps();
  const ref = useRef<HTMLDetailsElement>(null);
  const close = () => { if (ref.current) ref.current.open = false; };
  useEffect(() => {
    const onDown = (e: MouseEvent) => { if (ref.current?.open && !ref.current.contains(e.target as Node)) close(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  const train = run.job_type === 'TRAIN';
  const mjlab = isMjlab(robots, run.robot);
  const curricula = Boolean(caps?.robots[run.robot]?.enabled);
  const ask = (text: string) => { close(); askAgent(text); };
  const failed = run.status === 'FAILED';
  if (!train && !failed) return null;

  return (
    <details ref={ref} className="relative">
      <summary className="inline-flex h-9 cursor-pointer list-none items-center gap-1.5 rounded-md border bg-card px-3.5 text-sm font-medium hover:bg-muted [&::-webkit-details-marker]:hidden">
        Next step <ChevronDown className="h-4 w-4 text-muted-foreground" />
      </summary>
      <div className="absolute right-0 z-30 mt-1 w-80 rounded-lg border bg-card p-1 shadow-lg">
        {failed && (
          <button className={ITEM} onClick={() => ask(`Diagnose ${runRef(run)}: why did it fail, and what should I change before running it again?`)}>
            <Item icon={<Stethoscope className="h-4 w-4" />} title="Diagnose the failure" hint="SMART-E reads its log and says what to change" agent />
          </button>
        )}
        {train && curricula && (
          <Link to="/curricula/$curriculumId" params={{ curriculumId: 'new' }} search={{ robot: run.robot, from_run: run.id }} className={ITEM} onClick={close}>
            <Item icon={<Waypoints className="h-4 w-4" />} title="Continue as a curriculum" hint={`New curriculum: stage 1 warm-starts from this run's latest checkpoint (run ${shortId(run.id)})`} />
          </Link>
        )}
        {train && (
          <button className={ITEM} onClick={() => ask(improveRewardPrompt(run, mjlab))}>
            <Item icon={<Palette className="h-4 w-4" />} title="Improve the reward…" hint="SMART-E reviews the run and drafts a reward design change" agent />
          </button>
        )}
        {train && (
          <button className={ITEM} onClick={() => ask(abTestPrompt(run))}>
            <Item icon={<FlaskConical className="h-4 w-4" />} title="A/B test a change…" hint="An experiment with this run's settings as the control" agent />
          </button>
        )}
      </div>
    </details>
  );
}
