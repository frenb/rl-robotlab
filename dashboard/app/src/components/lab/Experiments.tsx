// Experiments on the Lab page: the list, status badges, the effect chart and the decision buttons.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import {
  experimentsApi, keys, type ExperimentAction, type ExperimentChange, type ExperimentDetail, type ExperimentEffect,
  type ExperimentStatus, type ExperimentSummary,
} from '../../lib/api';
import { cn, formatNumber, shortId, timeAgo } from '../../lib/utils';
import { confirmDialog, toast } from '../feedback';
import { Badge, Button, Card, Empty, Select, Spinner, type Tone } from '../ui';

const POLL_MS = 10_000;

export const EXPERIMENT_STATUS: Record<ExperimentStatus, { label: string; tone: Tone; about: string }> = {
  draft: { label: 'Draft', tone: 'neutral', about: 'Saved, not started' },
  queued: { label: 'Queued', tone: 'blue', about: 'Waiting for the engine to queue its jobs' },
  running: { label: 'Running', tone: 'blue', about: 'Training and evaluating arms at idle priority' },
  analyzing: { label: 'Analyzing', tone: 'blue', about: 'Every run finished; computing the verdict' },
  proposed: { label: 'Proposed', tone: 'violet', about: 'An arm beat the control; accept or reject it' },
  applied: { label: 'Applied', tone: 'green', about: 'The winning arm is the gym default' },
  rejected: { label: 'Rejected', tone: 'neutral', about: 'No arm beat the control by enough' },
  reverted: { label: 'Reverted', tone: 'amber', about: 'Applied, then undone' },
  failed: { label: 'Failed', tone: 'red', about: 'Too few runs finished, or the engine hit an error' },
  cancelled: { label: 'Cancelled', tone: 'neutral', about: 'Stopped before a verdict' },
  cancel_requested: { label: 'Cancelling', tone: 'amber', about: 'The engine is cancelling its jobs' },
  apply_requested: { label: 'Applying', tone: 'violet', about: 'The engine is applying the accepted arm' },
  revert_requested: { label: 'Reverting', tone: 'amber', about: 'The engine is restoring the previous defaults' },
};

export function ExperimentStatusBadge({ status }: { status: ExperimentStatus }) {
  const s = EXPERIMENT_STATUS[status];
  const live = status === 'running' || status === 'analyzing' || status.endsWith('_requested');
  return (
    <Badge tone={s?.tone ?? 'neutral'} className="whitespace-nowrap">
      {live && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />}
      <span title={s?.about}>{s?.label ?? status}</span>
    </Badge>
  );
}

/** "jump_start_by_update=1 · reward 1a2b3c4d" */
export function changeText(c: ExperimentChange | undefined): string {
  if (!c) return 'defaults';
  const parts = [
    ...Object.entries(c.stage_settings ?? {}).map(([k, v]) => `${k}=${v}`),
    c.reward_design_id ? `reward ${shortId(c.reward_design_id)}` : null,
    c.experiment_design_id ? `experiment design ${shortId(c.experiment_design_id)}` : null,
    c.init_checkpoint ? `warm start ${c.init_checkpoint.split('/').pop()}` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'task defaults';
}

const FILTERS: { id: string; label: string }[] = [
  { id: '', label: 'All' }, { id: 'active', label: 'Active' }, { id: 'proposed', label: 'Proposed' },
  { id: 'applied', label: 'Applied' }, { id: 'rejected', label: 'Rejected' }, { id: 'failed,cancelled', label: 'Failed or cancelled' },
];

export function ExperimentList() {
  const [status, setStatus] = useState('');
  const q = useQuery({
    queryKey: keys.experiments({ status }), queryFn: () => experimentsApi.list({ status: status || undefined, limit: 100 }),
    refetchInterval: POLL_MS, placeholderData: (prev) => prev,
  });
  const items = q.data?.items ?? [];
  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <p className="text-xs text-muted-foreground">
          Each arm trains on several seeds at idle priority (only when nothing else is queued), is evaluated, and is
          compared with the control on a metric fixed before it ran. Create them from the chat panel (create_experiment).
        </p>
        <Select value={status} onChange={(e) => setStatus(e.target.value)} className="h-8 text-xs">
          {FILTERS.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
        </Select>
      </div>
      {q.isLoading ? <div className="flex justify-center p-8"><Spinner /></div>
        : !items.length ? (
          <Empty title="No experiments yet">
            Ask the assistant to compare a change, for example: two OpenBeni arms with jump_start_by_update 1 and 9000 on
            Beni-Jump-Flat, scored on jump_landing_rate.
          </Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-y bg-muted/40 text-left text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">Experiment</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 font-medium">Arms</th>
                  <th className="px-3 py-2 font-medium">Metric</th>
                  <th className="px-3 py-2 font-medium">Verdict</th>
                  <th className="px-3 py-2 font-medium">Created</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {items.map((e) => <ExperimentRow key={e.id} e={e} />)}
              </tbody>
            </table>
          </div>
        )}
    </Card>
  );
}

function ExperimentRow({ e }: { e: ExperimentSummary }) {
  return (
    <tr className="align-top hover:bg-muted/30">
      <td className="max-w-md px-3 py-2">
        <Link to="/lab/experiments/$experimentId" params={{ experimentId: e.id }} className="font-medium hover:underline">
          {e.title || shortId(e.id)}
        </Link>
        <div className="truncate text-xs text-muted-foreground" title={e.hypothesis ?? ''}>
          {e.robot} · {e.gym_id?.split(':').pop()} · {formatNumber(e.budget ?? 0, 0)} its × {e.seeds} seeds
        </div>
      </td>
      <td className="px-3 py-2"><ExperimentStatusBadge status={e.status} /></td>
      <td className="px-3 py-2 text-xs">{e.arms.join(' vs ')}</td>
      <td className="px-3 py-2 font-mono text-xs">{e.primary_metric} {e.direction === 'lower' ? '↓' : '↑'}</td>
      <td className="max-w-xs px-3 py-2 text-xs text-muted-foreground">
        <span className="line-clamp-2" title={e.decision?.reason ?? e.error ?? e.waiting ?? ''}>{e.decision?.reason ?? e.error ?? e.waiting ?? '—'}</span>
      </td>
      <td className="whitespace-nowrap px-3 py-2 text-xs text-muted-foreground">{timeAgo(e.created_at)}</td>
    </tr>
  );
}

/** Each arm's improvement over the control with its interval, against 0, the minimum effect and the auto-apply threshold. */
export function EffectChart({ effects, minEffect, autoThreshold, unit }: {
  effects: ExperimentEffect[]; minEffect: number; autoThreshold: number | null; unit: string;
}) {
  const rows = effects.filter((e) => e.ci_low != null && e.ci_high != null && e.delta != null);
  if (!rows.length) return <p className="px-4 py-3 text-xs text-muted-foreground">No arm has enough finished seeds to plot.</p>;
  const values = [0, minEffect, ...(autoThreshold != null ? [autoThreshold] : []), ...rows.flatMap((e) => [e.ci_low!, e.ci_high!])];
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  const pad = (hi - lo || 1) * 0.08;
  lo -= pad;
  hi += pad;
  const x = (v: number) => `${((v - lo) / (hi - lo)) * 100}%`;
  const marks: { v: number; label: string; cls: string }[] = [
    { v: 0, label: 'no change', cls: 'border-muted-foreground/60' },
    { v: minEffect, label: 'min effect', cls: 'border-dashed border-amber-500' },
    ...(autoThreshold != null ? [{ v: autoThreshold, label: 'auto-apply', cls: 'border-dashed border-emerald-500' }] : []),
  ];
  return (
    <div className="px-4 pb-4 pt-2">
      <div className="relative ml-32 text-[10px] text-muted-foreground" style={{ height: `${marks.length * 14}px` }}>
        {marks.map((m, i) => (
          <span key={m.label} className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: x(m.v), top: `${i * 14}px` }}>{m.label}</span>
        ))}
      </div>
      {rows.map((e) => (
        <div key={e.arm} className="flex items-center gap-2 py-1.5">
          <span className="w-30 shrink-0 truncate text-xs" title={e.label}>{e.label}</span>
          <div className="relative h-6 flex-1 rounded bg-muted/40">
            {marks.map((m) => <div key={m.label} className={cn('absolute inset-y-0 border-l', m.cls)} style={{ left: x(m.v) }} />)}
            <div
              className={cn('absolute top-1/2 h-1.5 -translate-y-1/2 rounded-full', e.candidate ? 'bg-emerald-500' : 'bg-sky-500/70')}
              style={{ left: x(e.ci_low!), width: `calc(${x(e.ci_high!)} - ${x(e.ci_low!)})` }}
              title={`${formatNumber(e.ci_low!, 4)} to ${formatNumber(e.ci_high!, 4)}`}
            />
            <div className="absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-card bg-foreground"
              style={{ left: x(e.delta!) }} title={`${formatNumber(e.delta!, 4)}`} />
          </div>
        </div>
      ))}
      <div className="ml-32 mt-1 flex justify-between text-[10px] text-muted-foreground">
        <span>{formatNumber(lo, 3)}</span><span>improvement in {unit}</span><span>{formatNumber(hi, 3)}</span>
      </div>
    </div>
  );
}

const ACTION_LABEL: Record<ExperimentAction, string> = {
  start: 'Start', cancel: 'Cancel', accept: 'Accept and apply', reject: 'Reject', revert: 'Revert', delete: 'Delete',
};

export function ExperimentActions({ exp, onDeleted }: { exp: ExperimentDetail; onDeleted?: () => void }) {
  const qc = useQueryClient();
  const act = useMutation({
    mutationFn: (a: ExperimentAction) => experimentsApi.act(exp.id, a),
    onSuccess: (r, a) => {
      toast('success', a === 'delete' ? 'Experiment deleted' : `${ACTION_LABEL[a]}: ${r.status ? EXPERIMENT_STATUS[r.status]?.label ?? r.status : 'done'}`);
      qc.invalidateQueries({ queryKey: keys.lab });
      if (a === 'delete') onDeleted?.();
    },
    onError: (err: Error) => toast('error', err.message),
  });
  const run = async (a: ExperimentAction) => {
    const what: Partial<Record<ExperimentAction, [string, string, boolean]>> = {
      accept: ['Apply the winning arm?', `${exp.arms[exp.decision?.arm ?? 1]} becomes the default for ${exp.gym_id}. You can revert it.`, false],
      revert: ['Revert this experiment?', `Restores ${exp.gym_id}'s defaults from before it was applied.`, false],
      cancel: ['Cancel this experiment?', 'Its queued and running jobs are cancelled.', true],
      delete: ['Delete this experiment?', 'Its jobs and runs stay; only the experiment record goes.', true],
    };
    const c = what[a];
    if (c && !(await confirmDialog({ title: c[0], message: c[1], confirmLabel: ACTION_LABEL[a], danger: c[2] }))) return;
    act.mutate(a);
  };
  if (!exp.actions.length) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {exp.actions.map((a) => (
        <Button key={a} size="sm" variant={a === 'accept' || a === 'start' ? 'primary' : 'outline'} disabled={act.isPending}
          onClick={() => run(a)}>
          {ACTION_LABEL[a]}
        </Button>
      ))}
    </div>
  );
}
