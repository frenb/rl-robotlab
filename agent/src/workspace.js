import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_DIR } from './config.js';

const READ_LIMIT = 400;
const READ_MAX = 2000;
const LINE_CHARS = 400;
const LIST_LIMIT = 300;
const GREP_LIMIT = 150;
const FILE_BYTES = 5_000_000;
/** Never shown from chat, even inside the repo. */
const SECRET = [
  /(^|\/)\.env($|\.(?!example$))/, /\.(pem|key|p12|pfx)$/i, /(^|\/)id_(rsa|dsa|ecdsa|ed25519)/,
  /(^|\/)\.git(\/|$)/, /(^|\/)secrets?(\/|$)/i, /(^|\/)node_modules(\/|$)/,
];
const GIT_COMMANDS = new Set(['log', 'show', 'diff', 'status', 'blame', 'branch', 'ls-tree']);
// Options that write files, run configured programs or read outside the repo.
const GIT_BLOCKED = /^(--output|--ext-diff|--textconv|--no-index|--contents|--exec|--open-files-in-pager)/;
const BRANCH_ARGS = new Set(['-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--show-current', '--no-color']);

export const isSecret = (rel) => SECRET.some((re) => re.test(rel));

const clipLine = (l) => (l.length > LINE_CHARS ? `${l.slice(0, LINE_CHARS)}… [${l.length - LINE_CHARS} more characters]` : l);

/** `p` (relative to the repo or absolute inside it) as `{ abs, rel }`; throws for anything outside or secret. */
export function repoPath(p) {
  const abs = path.resolve(REPO_DIR, String(p ?? '.').replace(/\\/g, '/'));
  const rel = path.relative(REPO_DIR, abs).split(path.sep).join('/') || '.';
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`${p} is outside the repo.`);
  if (isSecret(rel)) throw new Error(`${rel} can't be read from chat (secrets, .git and node_modules are off limits).`);
  if (fs.existsSync(abs)) {
    const real = path.relative(fs.realpathSync(REPO_DIR), fs.realpathSync(abs));
    if (real.startsWith('..') || path.isAbsolute(real)) throw new Error(`${p} links outside the repo.`);
  }
  return { abs, rel };
}

function git(args) {
  return new Promise((resolve) => {
    execFile('git', ['-c', 'core.quotepath=off', '--no-pager', ...args], {
      cwd: REPO_DIR, maxBuffer: 16 * 1024 * 1024, timeout: 30_000, windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat' },
    }, (err, stdout, stderr) => {
      const exited = !err || typeof err.code === 'number';
      resolve({ code: err ? (exited ? err.code : 128) : 0, stdout: stdout || '', stderr: stderr || (exited ? '' : err.message) });
    });
  });
}

/** Files git would show (tracked, plus untracked that aren't ignored) under `rel`, secrets dropped. */
async function repoFiles(rel) {
  const out = await git(['ls-files', '--cached', '--others', '--exclude-standard', '--', rel]);
  if (out.code) throw new Error(out.stderr.trim() || 'git ls-files failed');
  return [...new Set(out.stdout.split('\n').filter(Boolean))].filter((f) => !isSecret(f));
}

/** A glob as a RegExp over repo paths: `**` crosses folders, `*` and `?` don't, `{a,b}` alternates. */
export function globToRegex(glob) {
  let re = '';
  let braces = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      const slash = glob[i + 2] === '/';
      re += slash ? '(?:.*/)?' : '.*';
      i += slash ? 2 : 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{') re += '(?:', braces++;
    else if (c === '}' && braces) re += ')', braces--;
    else if (c === ',' && braces) re += '|';
    else re += c.replace(/[.+^$(){}|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

async function readFile({ path: p, offset = 1, limit = READ_LIMIT }) {
  if (!p) throw new Error('path is required.');
  const { abs, rel } = repoPath(p);
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    throw new Error(`${rel} doesn't exist. Use list_files or grep to find it.`);
  }
  if (stat.isDirectory()) throw new Error(`${rel} is a folder; use list_files on it.`);
  if (stat.size > FILE_BYTES) throw new Error(`${rel} is ${Math.round(stat.size / 1e6)} MB, too big to read; grep it instead.`);
  const buf = fs.readFileSync(abs);
  if (buf.subarray(0, 8000).includes(0)) return `${rel} is a binary file (${stat.size} bytes).`;
  const lines = buf.toString('utf8').split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  if (!lines.length) return `${rel} is empty.`;
  const total = lines.length;
  const start = Math.min(total, offset < 0 ? Math.max(1, total + Number(offset) + 1) : Math.max(1, Number(offset) || 1));
  const n = Math.min(Math.max(1, Number(limit) || READ_LIMIT), READ_MAX);
  const shown = lines.slice(start - 1, start - 1 + n);
  const end = start + shown.length - 1;
  const width = String(end).length;
  const body = shown.map((l, i) => `${String(start + i).padStart(width)}|${clipLine(l)}`).join('\n');
  const more = end < total ? `\n… ${total - end} more lines; continue with offset ${end + 1}.` : '';
  return `${rel} (lines ${start}-${end} of ${total})\n${body}${more}`;
}

async function listFiles({ path: p = '.', pattern }) {
  const { abs, rel } = repoPath(p);
  if (fs.existsSync(abs) && !fs.statSync(abs).isDirectory()) throw new Error(`${rel} is a file; use read_file.`);
  const files = await repoFiles(rel);
  const base = rel === '.' ? '' : `${rel}/`;
  if (pattern) {
    const re = globToRegex(String(pattern));
    const named = !String(pattern).includes('/');
    const hits = files.filter((f) => re.test(named ? f.slice(f.lastIndexOf('/') + 1) : f.slice(base.length)));
    if (!hits.length) return `No files under ${rel} match ${pattern}.`;
    const more = hits.length > LIST_LIMIT ? `\n… ${hits.length - LIST_LIMIT} more; narrow the path or pattern.` : '';
    return `${hits.length} file(s) under ${rel} match ${pattern}:\n${hits.slice(0, LIST_LIMIT).join('\n')}${more}`;
  }
  if (!files.length) return `${rel} has no files git knows about (missing, empty or ignored).`;
  const dirs = new Map();
  const own = [];
  for (const f of files) {
    const rest = f.slice(base.length);
    const cut = rest.indexOf('/');
    if (cut < 0) own.push(rest);
    else dirs.set(rest.slice(0, cut), (dirs.get(rest.slice(0, cut)) || 0) + 1);
  }
  const entries = [
    ...[...dirs].sort(([a], [b]) => a.localeCompare(b)).map(([d, n]) => `${d}/  (${n} file${n === 1 ? '' : 's'})`),
    ...own.sort(),
  ];
  const more = entries.length > LIST_LIMIT ? `\n… ${entries.length - LIST_LIMIT} more entries.` : '';
  return `${rel}: ${dirs.size} folder(s), ${own.length} file(s)\n${entries.slice(0, LIST_LIMIT).join('\n')}${more}`;
}

async function grep({ pattern, path: p = '.', glob, ignore_case: ignoreCase, context = 0, files_only: filesOnly, max_results: max = GREP_LIMIT }) {
  if (!pattern) throw new Error('pattern is required.');
  const { rel } = repoPath(p);
  const spec = glob ? `:(glob)${rel === '.' ? '' : `${rel}/`}${String(glob).includes('/') ? '' : '**/'}${glob}` : rel;
  const flags = ['-n', '-I', '--untracked', '--exclude-standard', '--full-name',
    ...(ignoreCase ? ['-i'] : []), ...(filesOnly ? ['-l'] : []), ...(context > 0 ? [`-C${Math.min(10, Number(context))}`] : [])];
  let out = await git(['grep', ...flags, '-P', '-e', String(pattern), '--', spec]);
  if (out.code > 1 && /perl|pcre/i.test(out.stderr)) out = await git(['grep', ...flags, '-E', '-e', String(pattern), '--', spec]);
  if (out.code === 1 && !out.stderr) return `No matches for ${pattern} under ${rel}${glob ? ` (${glob})` : ''}.`;
  if (out.code > 1) throw new Error(out.stderr.trim() || `git grep failed (${out.code})`);
  const fileOf = (l) => (filesOnly ? l : (l.match(/^(.+?)(?::\d+:|-\d+-)/) || [])[1]);
  const lines = out.stdout.split('\n').filter((l) => l && !(fileOf(l) && isSecret(fileOf(l))));
  const matches = filesOnly ? lines.length : lines.filter((l) => fileOf(l) && l[fileOf(l).length] === ':').length;
  const fileCount = new Set(lines.map(fileOf).filter(Boolean)).size;
  const cap = Math.min(Math.max(1, Number(max) || GREP_LIMIT), 500);
  const more = lines.length > cap ? `\n… ${lines.length - cap} more lines; narrow the path, glob or pattern.` : '';
  const head = filesOnly ? `${matches} file(s) match` : `${matches} match(es) in ${fileCount} file(s)`;
  return `${head}:\n${lines.slice(0, cap).map(clipLine).join('\n')}${more}`;
}

async function gitTool({ args }) {
  if (!Array.isArray(args) || !args.length) throw new Error('args is required, e.g. ["log", "--oneline", "-20"].');
  const [cmd, ...rest] = args.map(String);
  if (!GIT_COMMANDS.has(cmd)) throw new Error(`git ${cmd} isn't allowed here; use one of ${[...GIT_COMMANDS].join(', ')}.`);
  const bad = rest.find((a) => GIT_BLOCKED.test(a) || isSecret(a.replace(/^[^:]*:/, '')));
  if (bad) throw new Error(`The argument ${bad} isn't allowed from chat.`);
  if (cmd === 'branch' && rest.some((a) => !BRANCH_ARGS.has(a))) throw new Error('git branch can only list branches here.');
  const safety = ['log', 'show', 'diff'].includes(cmd) ? ['--no-ext-diff', '--no-textconv'] : [];
  const out = await git([cmd, ...safety, ...rest]);
  if (out.code) throw new Error(out.stderr.trim() || `git ${cmd} failed (${out.code})`);
  return out.stdout.trimEnd() || '(no output)';
}

const WRITE_BYTES = 1_000_000;
const DIFF_CONTEXT = 3;
const DIFF_LINES = 400;

const splitLines = (text) => {
  const lines = text.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
};

/** Line edits turning `a` into `b`: [' ' | '-' | '+', line] in order (LCS on the part between the common ends). */
export function diffOps(a, b) {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf);
  const B = b.slice(pre, b.length - suf);
  const ops = a.slice(0, pre).map((l) => [' ', l]);
  if (A.length * B.length <= 4_000_000) {
    const n = A.length;
    const m = B.length;
    const t = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i][j] = A[i] === B[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (A[i] === B[j]) ops.push([' ', A[i++]]), j++;
      else if (t[i + 1][j] >= t[i][j + 1]) ops.push(['-', A[i++]]);
      else ops.push(['+', B[j++]]);
    }
    while (i < n) ops.push(['-', A[i++]]);
    while (j < m) ops.push(['+', B[j++]]);
  } else {
    A.forEach((l) => ops.push(['-', l]));
    B.forEach((l) => ops.push(['+', l]));
  }
  a.slice(a.length - suf).forEach((l) => ops.push([' ', l]));
  return ops;
}

/** A unified diff of `before` -> `after` (null for a missing file), with its added and removed line counts. */
export function unifiedDiff(rel, before, after) {
  const ops = diffOps(before == null ? [] : splitLines(before), after == null ? [] : splitLines(after));
  const changed = ops.map((o, i) => (o[0] === ' ' ? -1 : i)).filter((i) => i >= 0);
  const out = [`--- ${before == null ? '/dev/null' : `a/${rel}`}`, `+++ ${after == null ? '/dev/null' : `b/${rel}`}`];
  let k = 0;
  while (k < changed.length) {
    const start = Math.max(0, changed[k] - DIFF_CONTEXT);
    let end = changed[k];
    while (k < changed.length && changed[k] - end <= 2 * DIFF_CONTEXT) end = changed[k++];
    end = Math.min(ops.length - 1, end + DIFF_CONTEXT);
    let oldLine = 1;
    let newLine = 1;
    for (let i = 0; i < start; i++) {
      if (ops[i][0] !== '+') oldLine++;
      if (ops[i][0] !== '-') newLine++;
    }
    const hunk = ops.slice(start, end + 1);
    const oldLen = hunk.filter((o) => o[0] !== '+').length;
    const newLen = hunk.filter((o) => o[0] !== '-').length;
    out.push(`@@ -${oldLen ? oldLine : oldLine - 1},${oldLen} +${newLen ? newLine : newLine - 1},${newLen} @@`);
    hunk.forEach(([op, l]) => out.push(op + clipLine(l)));
  }
  const added = ops.filter((o) => o[0] === '+').length;
  const removed = ops.filter((o) => o[0] === '-').length;
  const more = out.length > DIFF_LINES ? `\n… ${out.length - DIFF_LINES} more diff lines` : '';
  return { diff: out.slice(0, DIFF_LINES).join('\n') + more, added, removed };
}

function readText(abs, rel) {
  const stat = fs.statSync(abs);
  if (!stat.isFile()) throw new Error(`${rel} is not a file.`);
  if (stat.size > FILE_BYTES) throw new Error(`${rel} is too big to edit from chat.`);
  const buf = fs.readFileSync(abs);
  if (buf.subarray(0, 8000).includes(0)) throw new Error(`${rel} is a binary file; it can't be edited from chat.`);
  return buf.toString('utf8');
}

/** What an edit tool call would do, without doing it: `{ abs, rel, kind, before, after }` (after null to delete). Throws when it can't apply. */
function planChange(name, args = {}) {
  if (!args.path) throw new Error('path is required.');
  const { abs, rel } = repoPath(args.path);
  const exists = fs.existsSync(abs);
  if (name === 'delete_file') {
    if (!exists) throw new Error(`${rel} doesn't exist.`);
    return { abs, rel, kind: 'delete', before: readText(abs, rel), after: null };
  }
  if (name === 'write_file') {
    if (typeof args.content !== 'string') throw new Error('content is required.');
    if (Buffer.byteLength(args.content) > WRITE_BYTES) throw new Error(`content is over ${WRITE_BYTES / 1e6} MB.`);
    if (exists && fs.statSync(abs).isDirectory()) throw new Error(`${rel} is a folder.`);
    return { abs, rel, kind: exists ? 'overwrite' : 'create', before: exists ? readText(abs, rel) : null, after: args.content };
  }
  if (!exists) throw new Error(`${rel} doesn't exist; use write_file to create it.`);
  const before = readText(abs, rel);
  if (typeof args.old_string !== 'string' || !args.old_string) throw new Error('old_string is required.');
  if (typeof args.new_string !== 'string') throw new Error('new_string is required.');
  if (args.old_string === args.new_string) throw new Error('old_string and new_string are the same.');
  let oldText = args.old_string;
  let newText = args.new_string;
  if (!before.includes(oldText) && before.includes('\r\n')) {
    oldText = oldText.replace(/\r?\n/g, '\r\n');
    newText = newText.replace(/\r?\n/g, '\r\n');
  }
  const count = before.split(oldText).length - 1;
  if (!count) throw new Error(`old_string isn't in ${rel}; read_file it again and copy the text exactly, indentation included.`);
  if (count > 1 && !args.replace_all) throw new Error(`old_string occurs ${count} times in ${rel}; add surrounding lines to make it unique, or pass replace_all.`);
  const after = args.replace_all ? before.split(oldText).join(newText) : before.replace(oldText, () => newText);
  return { abs, rel, kind: 'edit', before, after };
}

/** Edit tools that show a diff on the approval card. Other alwaysAsk tools (e.g. run_command) skip this. */
export const EDIT_TOOLS = new Set(['edit_file', 'write_file', 'delete_file']);

/** The approval card's view of an edit: path, kind and diff; or why it can't apply. Null when `name` isn't an edit. */
export function previewChange(name, args) {
  if (!EDIT_TOOLS.has(name)) return null;
  try {
    const { rel, kind, before, after } = planChange(name, args);
    return { path: rel, kind, ...unifiedDiff(rel, before, after) };
  } catch (e) {
    return { error: e.message };
  }
}

const VERB = { edit: 'Edited', create: 'Created', overwrite: 'Rewrote', delete: 'Deleted' };

function applyChange(name, args) {
  const { abs, rel, kind, before, after } = planChange(name, args);
  if (after == null) fs.unlinkSync(abs);
  else {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, after);
  }
  const { diff, added, removed } = unifiedDiff(rel, before, after);
  return `${VERB[kind]} ${rel} (+${added} -${removed})\n${diff}`;
}

const EDIT_NOTE = ' Each call waits for the user to approve its diff in the panel unless they turned on auto-run; if they decline, ask what they want instead.';

const TOOLS = [
  {
    name: 'edit_file',
    description: 'Change a file in the rl-robotlab repo by replacing old_string with new_string. old_string must match the file exactly (read_file it first; leave out the line-number prefixes) and be unique unless replace_all. Keep each edit small and focused.' + EDIT_NOTE,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the repo root' },
        old_string: { type: 'string', description: 'Exact text to replace, with enough surrounding lines to be unique' },
        new_string: { type: 'string', description: 'Text to put in its place' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence (default false)' },
      },
      required: ['path', 'old_string', 'new_string'],
    },
    run: (args) => applyChange('edit_file', args),
    write: true,
  },
  {
    name: 'write_file',
    description: 'Create a file in the rl-robotlab repo (folders are made as needed), or replace a whole file. Prefer edit_file for changing part of an existing file.' + EDIT_NOTE,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the repo root' },
        content: { type: 'string', description: 'The whole file' },
      },
      required: ['path', 'content'],
    },
    run: (args) => applyChange('write_file', args),
    write: true,
  },
  {
    name: 'delete_file',
    description: 'Delete a file in the rl-robotlab repo.' + EDIT_NOTE,
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Path relative to the repo root' } },
      required: ['path'],
    },
    run: (args) => applyChange('delete_file', args),
    write: true,
  },
  {
    name: 'read_file',
    description: 'Read a file in the rl-robotlab repo, with line numbers. Defaults to the first 400 lines; page with offset (1-based; negative counts from the end) and limit (max 2000). Secrets, .git and node_modules are off limits.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the repo root, e.g. rl_agent/job_queue.py' },
        offset: { type: 'integer', description: 'First line to show (1-based); negative counts back from the end' },
        limit: { type: 'integer', description: 'How many lines (default 400, max 2000)' },
      },
      required: ['path'],
    },
    run: readFile,
  },
  {
    name: 'list_files',
    description: "Browse the repo. Without a pattern, lists a folder's subfolders (with file counts) and files. With a glob pattern, finds files recursively under path: '**' crosses folders, '{a,b}' alternates, and a pattern without '/' matches file names at any depth (e.g. '*.tsx', 'robot.yaml', 'rl_agent/**/test_*.py'). Respects .gitignore.",
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Folder relative to the repo root (default: the root)' },
        pattern: { type: 'string', description: 'Optional glob, e.g. **/*.py' },
      },
    },
    run: listFiles,
  },
  {
    name: 'grep',
    description: "Search file contents in the repo with a regular expression (Perl syntax), like ripgrep. Returns path:line:text. Respects .gitignore and skips binary files. Use glob to filter files (e.g. '*.py'), files_only to list matching files, context for surrounding lines.",
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression, e.g. def\\s+may_claim' },
        path: { type: 'string', description: 'File or folder to search (default: the whole repo)' },
        glob: { type: 'string', description: "Only files matching this glob, e.g. '*.ts' or 'dashboard/**/*.tsx'" },
        ignore_case: { type: 'boolean' },
        context: { type: 'integer', description: 'Lines of context around each match (max 10)' },
        files_only: { type: 'boolean', description: 'List matching files instead of lines' },
        max_results: { type: 'integer', description: 'Output lines to show (default 150, max 500)' },
      },
      required: ['pattern'],
    },
    run: grep,
  },
  {
    name: 'git',
    description: 'Read-only git in the repo: log, show, diff, status, blame, branch (listing only) and ls-tree. Pass the arguments as a list, e.g. ["log", "--oneline", "-15", "--", "rl_agent/experiments"], ["show", "--stat", "HEAD"], ["diff", "HEAD~1", "--", "agent/src/agent.js"], ["blame", "-L", "40,60", "rl_agent/job_queue.py"].',
    inputSchema: {
      type: 'object',
      properties: { args: { type: 'array', items: { type: 'string' }, description: 'git subcommand and its arguments' } },
      required: ['args'],
    },
    run: gitTool,
  },
];

/**
 * The repo's code tools, served like an MCP client so the agent loop treats them the same.
 * The edit tools (EDIT_TOOLS) wait for approval unless the chat's auto-run (session.autoRun) is on,
 * like the console tools that change things. See runTool in agent.js.
 */
export const workspace = {
  name: 'workspace',
  async listTools() {
    return TOOLS.map(({ name, description, inputSchema, write }) => (write
      ? { name, description, inputSchema, annotations: { readOnlyHint: false, destructiveHint: true } }
      : { name, description, inputSchema, annotations: { readOnlyHint: true } }));
  },
  async callTool(name, args) {
    const tool = TOOLS.find((t) => t.name === name);
    let text;
    let isError = false;
    try {
      if (!tool) throw new Error(`Unknown tool ${name}.`);
      text = await tool.run(args ?? {});
    } catch (e) {
      text = e.message;
      isError = true;
    }
    return { text, images: [], parts: [{ type: 'text', text }], isError };
  },
};

let fileList = { at: 0, files: [] };

/** Repo files for the panel's @-mention picker: name matches first, then path matches, then in-order letters. */
export async function searchFiles(q, limit = 20) {
  if (Date.now() - fileList.at > 30_000) fileList = { at: Date.now(), files: await repoFiles('.') };
  const query = q.trim().toLowerCase().replace(/\\/g, '/');
  if (!query) return fileList.files.slice(0, limit);
  const subsequence = (s) => {
    let i = 0;
    for (const ch of s) if (ch === query[i]) i++;
    return i === query.length;
  };
  const scored = [];
  for (const f of fileList.files) {
    const lower = f.toLowerCase();
    const name = lower.slice(lower.lastIndexOf('/') + 1);
    const score = name.startsWith(query) ? 0 : name.includes(query) ? 1 : lower.includes(query) ? 2 : subsequence(lower) ? 3 : -1;
    if (score >= 0) scored.push([score, f.length, f]);
  }
  return scored.sort((a, b) => a[0] - b[0] || a[1] - b[1]).slice(0, limit).map(([, , f]) => f);
}

/** A whole file for the panel's code viewer (same limits as read_file). */
export function fileForViewer(p) {
  const { abs, rel } = repoPath(p);
  const stat = fs.statSync(abs);
  if (!stat.isFile()) throw Object.assign(new Error(`${rel} is not a file`), { status: 400 });
  if (stat.size > FILE_BYTES) throw Object.assign(new Error(`${rel} is too big to show`), { status: 413 });
  const buf = fs.readFileSync(abs);
  if (buf.subarray(0, 8000).includes(0)) throw Object.assign(new Error(`${rel} is a binary file`), { status: 415 });
  return { path: rel, abs, text: buf.toString('utf8') };
}
