// Robot-owned server code. Each other file in this folder is named after a
// robot id and exports the slots that robot fills in; shared routes go through
// here and never name a robot.
import * as fs from 'fs';
import * as path from 'path';

export interface RobotServerPlugin {
  /** Status read from a run's folders (local paths, oldest first) for the robot's run-page panels; null when there's none. */
  runStatus?(runDirs: string[], job: any): Record<string, unknown> | null;
}

const PLUGIN_FILE = /^([a-z0-9_-]+)\.(js|ts)$/;

function load(): { [robot: string]: RobotServerPlugin } {
  const out: { [robot: string]: RobotServerPlugin } = {};
  for (const file of fs.readdirSync(__dirname).sort()) {
    const m = PLUGIN_FILE.exec(file);
    if (!m || m[1] === 'index' || /\.d\.ts$/.test(file)) continue;
    out[m[1]] = require(path.join(__dirname, file)) as RobotServerPlugin;
  }
  return out;
}

const plugins = load();

export function robotPlugin(robot: string): RobotServerPlugin {
  return plugins[robot] || {};
}

export function runStatus(robot: string, runDirs: string[], job: any): Record<string, unknown> | null {
  const read = robotPlugin(robot).runStatus;
  if (!read) return null;
  try {
    return read(runDirs, job);
  } catch (e) {
    console.warn(`${robot} run status for ${job && job._id}: ${(e as Error).message}`);
    return null;
  }
}
