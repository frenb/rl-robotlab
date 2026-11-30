import { Badge } from '../../components/ui';
import { formatNumber } from '../../lib/utils';
import type { RobotUi } from '..';

/** OpenBeni's own switch into jump training, read from the run folder (dashboard/src/robots/openbeni.ts). */
export interface JumpStatus {
  enabled: boolean;
  since_update: number | null;
  reason: string | null;
  last_check: {
    update: number;
    passed: boolean;
    consecutive_passes: number | null;
    failing: { name: string; success_rate: number | null }[];
  } | null;
}

const JUMP_REASONS: Record<string, string> = {
  recovery_gate: 'recovery check passed',
  update_limit: 'update limit reached',
};

function JumpTraining({ jump }: { jump: JumpStatus }) {
  if (jump.enabled) {
    const why = jump.reason ? JUMP_REASONS[jump.reason] ?? jump.reason : null;
    return (
      <span>
        <Badge tone="green">On</Badge> since update {formatNumber(jump.since_update, 0)}
        {why && <span className="text-muted-foreground"> ({why})</span>}
      </span>
    );
  }
  const c = jump.last_check;
  if (!c) return <span className="text-muted-foreground">Not on yet</span>;
  return (
    <div className="space-y-1">
      <div>
        <Badge tone="amber">Not on yet</Badge>{' '}
        <span className="text-muted-foreground">
          recovery check at update {formatNumber(c.update, 0)} {c.passed ? `passed (${c.consecutive_passes ?? 1} in a row)` : 'failed'}
        </span>
      </div>
      {c.failing.length > 0 && (
        <div className="text-xs text-muted-foreground">
          Below the pass mark: {c.failing.map((f) => `${f.name.replace(/_/g, ' ')} ${f.success_rate != null ? `${Math.round(f.success_rate * 100)}%` : '?'}`).join(', ')}
        </div>
      )}
    </div>
  );
}

const openbeni: RobotUi = {
  runDetails: [
    {
      label: 'Jump training',
      render: (status) => {
        const jump = status?.jump as JumpStatus | undefined;
        return jump ? <JumpTraining jump={jump} /> : null;
      },
    },
  ],
};

export default openbeni;
