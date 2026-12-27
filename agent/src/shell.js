/**
 * Host shell for the Lab chat: run a command on this computer (the machine
 * that hosts agent/), with approval. Prefer dedicated console tools
 * (restart_services, set_unity_clients, …) when they cover the job.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config, REPO_DIR } from './config.js';
import { repoPath } from './workspace.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_OUTPUT_CHARS = 80_000;
const MAX_COMMAND_CHARS = 8_000;

function clip(s, n = MAX_OUTPUT_CHARS) {
  const t = String(s ?? '');
  if (t.length <= n) return t;
  return `${t.slice(0, n)}\n… [${t.length - n} more characters truncated]`;
}

/** Resolve cwd to an absolute path that stays inside the repo. */
function resolveCwd(workingDirectory) {
  if (!workingDirectory || workingDirectory === '.' || workingDirectory === '') {
    return REPO_DIR;
  }
  return repoPath(workingDirectory).abs;
}

/**
 * Run `command` in a host shell. On Windows uses PowerShell; elsewhere `sh -c`.
 * Returns { code, stdout, stderr, timedOut, cwd, shell }.
 */
export function runHostCommand({ command, working_directory, timeout_ms } = {}) {
  const cmd = String(command ?? '').trim();
  if (!cmd) return Promise.reject(new Error('command is required.'));
  if (cmd.length > MAX_COMMAND_CHARS) {
    return Promise.reject(new Error(`command is too long (${cmd.length} chars; max ${MAX_COMMAND_CHARS}).`));
  }

  let cwd;
  try {
    cwd = resolveCwd(working_directory);
  } catch (e) {
    return Promise.reject(e);
  }

  const timeoutMs = Math.min(
    Math.max(1_000, Number(timeout_ms) || DEFAULT_TIMEOUT_MS),
    MAX_TIMEOUT_MS,
  );

  const isWin = process.platform === 'win32';
  const shellPath = isWin
    ? (process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe')
    : '/bin/sh';
  const args = isWin
    ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd]
    : ['-c', cmd];

  return new Promise((resolve) => {
    const child = spawn(shellPath, args, {
      cwd,
      env: process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      resolve({
        code: timedOut ? 124 : (typeof code === 'number' ? code : 1),
        stdout: clip(stdout),
        stderr: clip(stderr),
        timedOut,
        cwd: path.relative(REPO_DIR, cwd).split(path.sep).join('/') || '.',
        shell: isWin ? 'powershell' : 'sh',
        command: cmd,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* ignore */ }
      // Windows often needs taskkill for process trees started by PowerShell.
      if (isWin && child.pid) {
        try {
          spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } catch { /* ignore */ }
      }
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      stderr = (stderr ? `${stderr}\n` : '') + (err.message || String(err));
      finish(1);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish(code);
    });
  });
}

function formatResult(r) {
  const parts = [
    `exit ${r.code}${r.timedOut ? ' (timed out)' : ''} · ${r.shell} · cwd ${r.cwd}`,
    `$ ${r.command}`,
  ];
  if (r.stdout) parts.push('--- stdout ---\n' + r.stdout.trimEnd());
  if (r.stderr) parts.push('--- stderr ---\n' + r.stderr.trimEnd());
  if (!r.stdout && !r.stderr) parts.push('(no output)');
  return parts.join('\n');
}

const MIN_WHY = 20;

/** Why a run_command call can't go ahead before anyone is asked, or null when it can. */
export function checkCommand(args = {}) {
  const why = String(args.why_no_tool ?? '').trim();
  if (why.length < MIN_WHY) {
    return 'run_command is the last resort. Check your other tools first (the console tools cover services, logs, builds, '
      + 'jobs, models, designs, Unity clients; read_file, grep and git cover the repo). If none can do this, call again '
      + 'with why_no_tool naming the tools you checked and why each falls short.';
  }
  return null;
}

const BACKLOG_HEAD = `# Tool backlog

Every host shell command SMART-E ran (\`run_command\`), newest last. Each is a
candidate for a console tool (\`mcp/console/src/tools/\`) so the next time needs
no shell and no approval. Delete an entry once a tool covers it.
`;

/** Append a command SMART-E ran to the backlog; a failure to write is only logged. */
export function logBacklog(r, why, file = config.toolBacklog) {
  const fence = '`'.repeat(Math.max(3, ...[...r.command.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  const entry = [
    '',
    `## ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC · exit ${r.code}${r.timedOut ? ' (timed out)' : ''} · ${r.shell} · cwd ${r.cwd}`,
    '',
    `${fence}${r.shell === 'powershell' ? 'powershell' : 'sh'}`,
    r.command,
    fence,
    '',
    `Why no tool: ${why.replace(/\s+/g, ' ').trim()}`,
    '',
  ].join('\n');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file)) fs.writeFileSync(file, BACKLOG_HEAD);
    fs.appendFileSync(file, entry);
  } catch (e) {
    console.warn(`tool backlog ${file}: ${e.message}`);
  }
}

const TOOLS = [
  {
    name: 'run_command',
    description:
      'Last resort: run a shell command on this computer (the Windows/Linux host that runs the SMART-E bridge), '
      + 'not inside a Docker container. Use it only once your other tools are exhausted: the console tools '
      + '(restart_services, tail_service_log, list_services, build_dashboard, set_unity_clients, the job, model and '
      + 'design tools, …) and read_file, grep and git for the repo. Say which you checked in why_no_tool; every call is '
      + 'logged to docs/tool-backlog.md as a candidate for a new tool. Working directory defaults to the rl-robotlab '
      + 'repo root and must stay inside the repo. Every call waits for the user to approve it in the panel, even with '
      + 'auto-run on. Do not use this to read .env or other secrets.',
    inputSchema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Shell command. On Windows this is PowerShell; on Linux/macOS, sh -c.',
        },
        why_no_tool: {
          type: 'string',
          description: 'Which of your tools you checked for this job and why none of them can do it.',
        },
        working_directory: {
          type: 'string',
          description: 'Directory relative to the repo root (default: the repo root).',
        },
        timeout_ms: {
          type: 'integer',
          description: `Kill the command after this many ms (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}).`,
        },
      },
      required: ['command', 'why_no_tool'],
    },
    check: checkCommand,
    run: async (args) => {
      const problem = checkCommand(args);
      if (problem) throw new Error(problem);
      const r = await runHostCommand(args);
      logBacklog(r, String(args.why_no_tool));
      const text = formatResult(r);
      // Non-zero exit is reported in the text; mark isError so the model notices.
      return { text, isError: r.code !== 0 || r.timedOut };
    },
  },
];

/**
 * Host shell tools, same shape as the workspace provider.
 * alwaysAsk: approval even with auto-run (no diff preview — see previewChange).
 * check: refuses a call before the approval card when it skipped the other tools.
 */
export const shell = {
  name: 'shell',
  async listTools() {
    return TOOLS.map(({ name, description, inputSchema, check }) => ({
      name,
      description,
      inputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true },
      alwaysAsk: true,
      check,
    }));
  },
  async callTool(name, args) {
    const tool = TOOLS.find((t) => t.name === name);
    try {
      if (!tool) throw new Error(`Unknown tool ${name}.`);
      const out = await tool.run(args ?? {});
      const text = out.text;
      return { text, images: [], parts: [{ type: 'text', text }], isError: Boolean(out.isError) };
    } catch (e) {
      const text = e.message || String(e);
      return { text, images: [], parts: [{ type: 'text', text }], isError: true };
    }
  },
};
