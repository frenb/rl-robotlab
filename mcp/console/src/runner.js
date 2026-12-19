// Tasks that need the Windows desktop (scripts/runner/tasks.mjs). When the console runs
// on Windows itself (the host bridge) it does them in place; in the agent container it
// queues them for the lab runner on the desktop and waits (docs/lab-runner-plan.md).

import { get, post } from './api.js';

const LOCAL = process.platform === 'win32';
const FINAL = ['done', 'failed', 'cancelled'];
const NO_RUNNER = 'On the Windows machine, run scripts\\Install-Runner.ps1 once (it starts the runner at sign-in), '
  + 'or scripts\\Start-Runner.ps1 to start it now.';

/** Throws, before anything changes, when no runner can do `capability` right now. */
export async function requireRunner(capability) {
  if (LOCAL) return;
  const { runners = [] } = await get('/api/v1/runners');
  if (!runners.some((r) => r.online && r.capabilities.includes(capability))) {
    throw new Error(`no lab runner with the "${capability}" capability is online. ${NO_RUNNER}`);
  }
}

/** Run a task kind with this input and return its output. */
export async function hostTask(kind, input = {}, { timeoutS = 600 } = {}) {
  if (LOCAL) {
    const { TASKS } = await import('../../../scripts/runner/tasks.mjs');
    return TASKS[kind](input, { timeoutMs: timeoutS * 1000 });
  }
  let task = await post('/api/v1/runner-tasks', { kind, input, timeout_s: timeoutS });
  // The task's own timeout, plus time to be claimed and to report back.
  const deadline = Date.now() + (timeoutS + 90) * 1000;
  while (!FINAL.includes(task.status)) {
    if (Date.now() > deadline) {
      await post(`/api/v1/runner-tasks/${task.id}/cancel`).catch(() => {});
      throw new Error(`${kind} did not finish on runner ${task.runner_id || '(unclaimed)'} within ${timeoutS + 90} s; cancelled it`);
    }
    task = await get(`/api/v1/runner-tasks/${task.id}`, { wait: 25 });
  }
  if (task.status !== 'done') throw new Error(`${kind} ${task.status} on runner ${task.runner_id || '(none)'}: ${task.error}`);
  return task.output;
}
