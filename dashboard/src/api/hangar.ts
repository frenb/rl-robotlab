// Pieces of /api/v1/hangar: one card per robot for the home page (what it can do,
// how far along it is, a clip of its best policy and how it got there).
import { media } from './runs';

export interface Clip { run_id: string; iteration: number | null; url: string; gif_url: string | null }

/** A smoke test proves the pipeline runs; anything shorter than this isn't "trained". */
export const MIN_TRAINED_ITERATIONS = 200;
const LEARN_FRAMES = 4;

/** "Mjlab-Velocity-Flat-Unitree-Go1" -> "Velocity Flat" for Unitree Go1; car courses pass through. */
export function taskLabel(task: string, robotName: string): string {
  const name = robotName.toLowerCase();
  const nameWords = name.split(/[\s()]+/);
  const ofName = (w: string) => nameWords.indexOf(w.toLowerCase()) >= 0 || (w.length > 2 && name.includes(w.toLowerCase()));
  const words = task.replace(/^Mjlab-/i, '').split(/[-_\s]+/).filter((w) => w && !ofName(w));
  return words.join(' ') || task;
}

export function clipsOf(job: any): Clip[] {
  return media(job).clips.map((c: any) => ({ run_id: String(job._id), ...c }));
}

/** The clip a card loops: the newest one of the run that trained the best model, else of the newest trained run. */
export function heroClip(bestJob: any, trained: any[]): Clip | null {
  for (const job of [bestJob, ...trained]) {
    const clips = job ? clipsOf(job) : [];
    if (clips.length) return clips[clips.length - 1];
  }
  return null;
}

/**
 * A few clips spread over one lineage of training (a curriculum's stages continue each
 * other's iteration count), from the first recorded to the last: how the robot learned.
 */
export function learnStrip(jobs: any[], frames = LEARN_FRAMES): Clip[] {
  const byIteration = new Map<number, Clip>();
  for (const job of jobs) for (const c of clipsOf(job)) if (c.iteration != null) byIteration.set(c.iteration, c);
  const all = Array.from(byIteration.values()).sort((a, b) => (a.iteration as number) - (b.iteration as number));
  if (all.length < 2) return [];
  const picks = new Set<number>();
  for (let i = 0; i < frames; i++) picks.add(Math.round((i * (all.length - 1)) / (frames - 1)));
  return Array.from(picks).sort((a, b) => a - b).map((i) => all[i]);
}

export interface Stage { key: string; label: string; done: boolean; supported: boolean; at: string | null }

export const iso = (d: any) => (d ? new Date(d).toISOString() : null);

/** Imported, smoke tested, trained, evaluated, curriculum passed: how far along the robot is. */
export function stagesFor(opts: {
  trained: any[]; evaluatedAt: string | null; evaluated: boolean; curriculumSupported: boolean; passedCurricula: any[];
  budgetOf: (job: any) => number | null;
}): Stage[] {
  const oldest = (jobs: any[]) => iso(jobs.map((j) => j.ended_at || j.create_date).filter(Boolean).sort()[0]);
  const real = opts.trained.filter((j) => (opts.budgetOf(j) ?? 0) >= MIN_TRAINED_ITERATIONS);
  return [
    { key: 'imported', label: 'Imported', done: true, supported: true, at: null },
    { key: 'smoke', label: 'Smoke test', done: opts.trained.length > 0, supported: true, at: oldest(opts.trained) },
    { key: 'trained', label: 'Trained', done: real.length > 0, supported: true, at: oldest(real) },
    { key: 'evaluated', label: 'Evaluated', done: opts.evaluated, supported: true, at: opts.evaluatedAt },
    {
      key: 'curriculum', label: 'Curriculum passed', done: opts.passedCurricula.length > 0, supported: opts.curriculumSupported,
      at: iso(opts.passedCurricula.map((c) => c.ended_at || c.updated_at).filter(Boolean).sort()[0]),
    },
  ];
}
