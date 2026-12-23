// What the lab runner does for each task kind (dashboard/src/api/runners.ts KINDS lists
// them). Each kind runs fixed code with checked arguments. The console imports this too,
// and runs a task in place when it is itself on Windows (the host bridge).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { REPO, SCRIPTS } from './lib.mjs';
import { TASKS as unity } from './tasks/unity.mjs';
import { TASKS as gyms } from './tasks/gyms.mjs';
import { PROJECT as SENTIS_PROJECT, TASKS as sentis } from './tasks/sentis.mjs';
import { TASKS as mcp, relayedServers } from './tasks/mcp.mjs';

export { REPO };

export const TASKS = { ...unity, ...gyms, ...sentis, ...mcp };

/** The capabilities this machine has, from what it has installed. */
export function capabilities() {
  const caps = [];
  const win = process.platform === 'win32';
  if (win && fs.existsSync(path.join(SCRIPTS, 'Start-Clients.ps1'))) caps.push('unity');
  if (win && fs.existsSync(path.join(SCRIPTS, 'Build-UnityClient.ps1'))) caps.push('gym_build');
  if (spawnSync('gh', ['--version'], { windowsHide: true, timeout: 10000 }).status === 0) caps.push('release');
  if (win && fs.existsSync(path.join(SENTIS_PROJECT, 'ProjectSettings', 'ProjectVersion.txt'))) caps.push('sentis');
  for (const name of Object.keys(relayedServers())) caps.push(`mcp:${name}`);
  return caps;
}
