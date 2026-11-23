// One experiment: plan, arms, effects with confidence intervals, guardrails, jobs and the decision.
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { ChevronLeft } from 'lucide-react';
import {
  changeText, EffectChart, ExperimentActions, ExperimentStatusBadge,
} from '../components/lab/Experiments';
import { StatusBadge } from '../components/RunBits';
import { Badge, Card, CardHeader, Empty, Spinner } from '../components/ui';
import { experimentsApi, keys, type ExperimentDetail } from '../lib/api';
import { cn, formatNumber, shortId, timeAgo } from '../lib/utils';

const POLL_MS = 10_000;
const fmt = (v: number | null | undefined, d = 4) => (v == null ? '—' : formatNumber(v, d));

export function ExperimentPage() {
  const { experimentId } = useParams({ strict: false }) as { experimentId: string };
  const navigate = useNavigate();
  const q = useQuery({
    queryKey: keys.experiment(experimentId), queryFn: () => experimentsApi.get(experimentId),
    refetchInterval: (query) => (query.state.data && ['proposed', 'applied', 'rejected', 'reverted', 'failed', 'cancelled', 'draft']
      .includes(query.state.data.status) ? 30_000 : POLL_MS),
  });
  if (q.isLoading) return <div className="flex justify-center p-12"><Spinner /></div>;
  if (q.error || !q.data) return <div className="p-8"><Empty title="Experiment not found">{String(q.error?.message ?? '')}</Empty></div>;
  const e = q.data;
  return (
    <div className="mx-auto flex max-w-7xl flex-col gap-5 p-4 sm:p-8">
      <div>
        <Link to="/lab" search={{ tab: 'experiments' }} className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
          <ChevronLeft className="h-3.5 w-3.5" /> Experiments
        </Link>
        <div className="mt-1 flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="flex flex-wrap items-center gap-2 text-2xl font-semibold tracking-tight">
              {e.title || shortId(e.id)} <ExperimentStatusBadge status={e.status} />
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">{e.hypothesis}</p>
          </div>
          <ExperimentActions exp={e} onDeleted={() => navigate({ to: '/lab', search: { tab: 'experiments' } })} />
        </div>
      </div>

      <Verdict e={e} />
      <Plan e={e} />

      {e.results?.effects && e.plan && (
        <Card>
          <CardHeader title={`Effect on ${e.plan.primary_metric}`}
            description={`Each arm minus the control, as an improvement (${e.plan.direction ?? e.results.direction ?? 'higher'} is better), with its `
              + `${formatNumber((e.results.confidence ?? 0.95) * 100, 1)}% Welch interval. Green bars clear the minimum effect and every guardrail.`} />
          <EffectChart effects={e.results.effects} minEffect={e.plan.min_effect} autoThreshold={e.plan.auto_threshold} unit={e.plan.primary_metric} />
          <EffectsTable e={e} />
        </Card>
      )}

      <Arms e={e} />
      {!!e.results?.guardrails?.length && <Guardrails e={e} />}
      {e.apply && <Applied e={e} />}
      <Jobs e={e} />
    </div>
  );
}

function Verdict({ e }: { e: ExperimentDetail }) {
  if (!e.decision && !e.error) {
    return e.waiting && e.status === 'queued'
      ? <Card className="border-amber-500/40 bg-amber-500/5 px-4 py-3 text-sm">Not queued yet: {e.waiting}.</Card>
      : null;
  }
  const tone = e.status === 'failed' ? 'border-rose-500/40 bg-rose-500/5' : e.status === 'proposed' ? 'border-violet-500/40 bg-violet-500/5'
    : e.status === 'applied' ? 'border-emerald-500/40 bg-emerald-500/5' : '';
  return (
    <Card className={cn('px-4 py-3 text-sm', tone)}>
      {e.decision?.reason && <p><span className="font-medium">Verdict:</span> {e.decision.reason}</p>}
      {e.decision?.decided_by && (
        <p className="mt-0.5 text-xs text-muted-foreground">decided by {e.decision.decided_by} {e.decision.at ? timeAgo(e.decision.at) : ''}</p>
      )}
      {e.error && <p className="mt-1 text-rose-600 dark:text-rose-400">{e.error}</p>}
    </Card>
  );
}

function Plan({ e }: { e: ExperimentDetail }) {
  const p = e.plan;
  const rows: [string, React.ReactNode][] = [
    ['Robot · task', <>{e.robot} · <span className="font-mono">{e.gym_id}</span></>],
    ['Budget', `${formatNumber(e.budget ?? 0, 0)} iterations × ${e.seeds} seeds per arm`],
    ['Primary metric', p ? <span className="font-mono">{p.primary_metric} ({p.direction ?? e.results?.direction ?? 'higher'} is better)</span> : '—'],
    ['Minimum effect', p ? fmt(p.min_effect) : '—'],
    ['Auto-apply', p?.auto_threshold != null ? `when the interval's lower end ≥ ${fmt(p.auto_threshold)}` : 'never; always proposed'],
    ['Significance', p ? `α = ${p.alpha ?? e.results?.alpha ?? 0.05}, Holm-corrected across ${e.arms.length - 1} arm(s)` : '—'],
    ['Guardrails', p?.guardrails.length ? p.guardrails.map((g) => `${g.metric} may worsen by ≤ ${g.max_regression}`).join('; ') : 'none'],
    ['Started', e.started_at ? timeAgo(e.started_at) : e.status === 'draft' ? 'not started' : 'waiting for the engine'],
  ];
  return (
    <Card>
      <CardHeader title="Plan" description="Fixed when the experiment was created." />
      <dl className="grid gap-x-6 gap-y-2 px-4 py-3 text-sm sm:grid-cols-2">
        {rows.map(([k, v]) => (
          <div key={k} className="flex gap-2"><dt className="w-32 shrink-0 text-xs text-muted-foreground">{k}</dt><dd className="min-w-0">{v}</dd></div>
        ))}
      </dl>
    </Card>
  );
}

function EffectsTable({ e }: { e: ExperimentDetail }) {
  return (
    <div className="overflow-x-auto border-t">
      <table className="w-full text-sm">
        <thead className="bg-muted/40 text-left text-xs text-muted-foreground">
          <tr>
            <th className="px-3 py-2 font-medium">Arm</th><th className="px-3 py-2 font-medium">Improvement</th>
            <th className="px-3 py-2 font-medium">Interval</th><th className="px-3 py-2 font-medium">p (Holm)</th>
            <th className="px-3 py-2 font-medium">Why</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {e.results!.effects!.map((x) => (
            <tr key={x.arm}>
              <td className="px-3 py-2">{x.label} {x.candidate && <Badge tone="green">clears</Badge>}</td>
              <td className="px-3 py-2 font-mono text-xs">{fmt(x.delta)}</td>
              <td className="px-3 py-2 font-mono text-xs">{x.ci_low == null ? '—' : `${fmt(x.ci_low)} to ${fmt(x.ci_high)}`}</td>
              <td className="px-3 py-2 font-mono text-xs">{x.p_adj == null ? '—' : `${fmt(x.p_adj, 3)} (raw ${fmt(x.p, 3)})`}</td>
              <td className="px-3 py-2 text-xs text-muted-foreground">{x.reason}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Arms({ e }: { e: ExperimentDetail }) {
  const perArm = e.results?.per_arm ?? [];
  const arms = [e.control, ...e.arm_changes];
  return (
    <Card className="overflow-hidden">
      <CardHeader title="Arms" description={`${e.plan?.primary_metric ?? 'metric'} per arm from each seed's evaluation. Arm 0 is the control.`} />
      <div className="mt-3 overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-y bg-muted/40 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">Arm</th><th className="px-3 py-2 font-medium">Change</th>
              <th className="px-3 py-2 font-medium">Mean ± sd</th><th className="px-3 py-2 font-medium">Seeds</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {arms.map((a, i) => {
              const s = perArm.find((r) => r.arm === i);
              const r = e.resolved?.[i];
              return (
                <tr key={i} className="align-top">
                  <td className="px-3 py-2">
                    {a.label} {i === 0 && <Badge>control</Badge>}
                    {e.decision?.arm === i && e.decision.verdict !== 'rejected' && <Badge tone="green" className="ml-1">winner</Badge>}
                  </td>
                  <td className="px-3 py-2 text-xs">
                    {changeText(a.change)}
                    {r && (r.reward_design_version || r.experiment_design_version) && (
                      <div className="text-muted-foreground">
                        frozen at {[r.reward_design_version && `reward v${r.reward_design_version}`,
                          r.experiment_design_version && `experiment design v${r.experiment_design_version}`].filter(Boolean).join(', ')}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2 font-mono text-xs">{s ? `${fmt(s.mean)} ± ${fmt(s.sd)}` : '—'}</td>
                  <td className="px-3 py-2 font-mono text-xs">
                    {s?.seeds?.map((x) => `${x.seed}: ${fmt(x.value, 3)}`).join(' · ') ?? '—'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function Guardrails({ e }: { e: ExperimentDetail }) {
  return (
    <Card className="overflow-hidden">
      <CardHeader title="Guardrails" description="Mean worsening against the control; an arm over any limit can't be proposed or applied." />
      <div className="mt-3 overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-y bg-muted/40 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">Arm</th><th className="px-3 py-2 font-medium">Metric</th>
              <th className="px-3 py-2 font-medium">Control</th><th className="px-3 py-2 font-medium">Arm</th>
              <th className="px-3 py-2 font-medium">Worsening (limit)</th><th className="px-3 py-2 font-medium" />
            </tr>
          </thead>
          <tbody className="divide-y">
            {e.results!.guardrails!.flatMap((g) => g.checks.map((c) => (
              <tr key={`${g.arm}-${c.metric}`}>
                <td className="px-3 py-2">{g.label}</td>
                <td className="px-3 py-2 font-mono text-xs">{c.metric}</td>
                <td className="px-3 py-2 font-mono text-xs">{fmt(c.control)}</td>
                <td className="px-3 py-2 font-mono text-xs">{fmt(c.arm)}</td>
                <td className="px-3 py-2 font-mono text-xs">{fmt(c.regression)} ({fmt(c.max_regression)})</td>
                <td className="px-3 py-2">{c.passed ? <Badge tone="green">ok</Badge> : <Badge tone="red" >{c.reason ?? 'regressed'}</Badge>}</td>
              </tr>
            )))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function Applied({ e }: { e: ExperimentDetail }) {
  const a = e.apply!;
  const show = (v: unknown) => (v == null ? 'unset' : typeof v === 'object' ? JSON.stringify(v) : String(v));
  return (
    <Card>
      <CardHeader title={e.status === 'reverted' ? 'Applied, then reverted' : 'Applied'}
        description={`By ${a.by === 'auto' ? 'the engine (auto-apply)' : 'you'}${a.applied_at ? ` ${timeAgo(a.applied_at)}` : ''}. `
          + 'New runs on this task start from these defaults; a revert restores the previous column.'} />
      <div className="mt-3 overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-y bg-muted/40 text-left text-xs text-muted-foreground">
            <tr><th className="px-3 py-2 font-medium">Gym field</th><th className="px-3 py-2 font-medium">Applied</th><th className="px-3 py-2 font-medium">Previous</th></tr>
          </thead>
          <tbody className="divide-y">
            {a.actions.flatMap((act, i) => Object.keys(act.fields).filter((k) => k !== 'defaults_from').map((k) => (
              <tr key={`${i}-${k}`}>
                <td className="px-3 py-2 font-mono text-xs">{act.gym_id} · {k}</td>
                <td className="px-3 py-2 font-mono text-xs">{show(act.fields[k])}</td>
                <td className="px-3 py-2 font-mono text-xs">{show(a.revert[i]?.fields[k])}</td>
              </tr>
            )))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function Jobs({ e }: { e: ExperimentDetail }) {
  if (!e.jobs.length) {
    return <Card className="px-4 py-3 text-sm text-muted-foreground">No jobs yet: {e.status === 'draft' ? 'start the experiment to queue them.' : 'the engine queues them on its next tick.'}</Card>;
  }
  const arms = [e.control, ...e.arm_changes];
  const seeds = Array.from(new Set(e.jobs.map((j) => j.seed))).sort((a, b) => a - b);
  const cell = (arm: number, seed: number, role: 'train' | 'eval') => {
    const j = e.jobs.find((x) => x.arm === arm && x.seed === seed && x.role === role);
    if (!j) return <span className="text-xs text-muted-foreground">—</span>;
    return (
      <Link to="/runs/$runId" params={{ runId: j.job_id }} className="inline-flex items-center gap-1 hover:underline">
        {j.job ? <StatusBadge status={j.job.status} /> : <Badge>missing</Badge>}
        {j.reused_from && <Badge tone="violet" className="text-[10px]">reused</Badge>}
      </Link>
    );
  };
  return (
    <Card className="overflow-hidden">
      <CardHeader title="Jobs" description={`${e.reused} run(s) reused from earlier experiments with the same settings. Jobs run at idle priority.`} />
      <div className="mt-3 overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-y bg-muted/40 text-left text-xs text-muted-foreground">
            <tr><th className="px-3 py-2 font-medium">Arm</th>{seeds.map((s) => <th key={s} className="px-3 py-2 font-medium">Seed {s}: train · eval</th>)}</tr>
          </thead>
          <tbody className="divide-y">
            {arms.map((a, i) => (
              <tr key={i}>
                <td className="px-3 py-2">{a.label}</td>
                {seeds.map((s) => <td key={s} className="px-3 py-2"><div className="flex items-center gap-1.5">{cell(i, s, 'train')}<span className="text-muted-foreground">·</span>{cell(i, s, 'eval')}</div></td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
