// Unity car clients on this desktop: list them, or restart them with a new count.

import path from 'node:path';
import { SCRIPTS, powershell, tail } from '../lib.mjs';

const UNITY_PROCESS = 'robotaxi gym level 1';
const MAX_CLIENTS = 4;

export const TASKS = {
  /** The Unity car client processes, as Get-Process reports them. */
  'unity.list': async (_input, opts) => {
    // PrivateMemorySize64 (not WorkingSet) is what drives Windows commit charge;
    // the MuJoCo gym balloons private/virt while WS stays ~2 GB until Event 2004.
    const out = await powershell(['-Command',
      `ConvertTo-Json -Compress -InputObject @(Get-Process -Name '${UNITY_PROCESS}' -ErrorAction SilentlyContinue | `
      + 'Select-Object Id, Path, Responding, '
      + "@{n='Started';e={$_.StartTime.ToString('o')}}, "
      + "@{n='PrivateMB';e={[math]::Round($_.PrivateMemorySize64/1MB)}}, "
      + "@{n='WorkingSetMB';e={[math]::Round($_.WorkingSet64/1MB)}}, "
      + "@{n='VirtualMB';e={[math]::Round($_.VirtualMemorySize64/1MB)}})"], opts);
    return JSON.parse(out.trim() || '[]') || [];
  },

  /** Stop every Unity client and its supervisor, then start `count` of them (0 only stops). */
  'unity.set_clients': async ({ count, stagger_seconds = 15 } = {}, opts = {}) => {
    const n = Number(count);
    const stagger = Number(stagger_seconds);
    if (!Number.isInteger(n) || n < 0 || n > MAX_CLIENTS) throw new Error(`count must be an integer 0-${MAX_CLIENTS}`);
    if (!(stagger >= 0 && stagger <= 60)) throw new Error('stagger_seconds must be 0-60');
    const out = n === 0
      ? await powershell(['-File', path.join(SCRIPTS, 'Stop-Clients.ps1')], { timeoutMs: 120000, ...opts })
      : await powershell(['-File', path.join(SCRIPTS, 'Start-Clients.ps1'), '-N', String(n), '-StaggerSeconds', String(stagger)],
        { timeoutMs: (180 + stagger * n) * 1000, ...opts });
    return { count: n, script_output: tail(out) };
  },
};
