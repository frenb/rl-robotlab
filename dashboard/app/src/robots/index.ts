// Robot-owned UI. Each folder here is named after a robot id and its index.tsx
// default-exports a RobotUi; shared pages go through robotUi() and never name a robot.
import type { ReactNode } from 'react';
import type { Run } from '../lib/api';

export interface RobotUi {
  /** Rows in the run page's details list. `status` is the run's robot_status from the robot's server reader (dashboard/src/robots). */
  runDetails?: { label: string; render: (status: Record<string, unknown> | null, run: Run) => ReactNode }[];
}

const modules = import.meta.glob<{ default: RobotUi }>('./*/index.tsx', { eager: true });
const BY_ROBOT: Record<string, RobotUi> = Object.fromEntries(
  Object.entries(modules).map(([file, mod]) => [file.split('/')[1], mod.default]),
);

export function robotUi(robot: string): RobotUi {
  return BY_ROBOT[robot] ?? {};
}
