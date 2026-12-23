// Gym builds on this desktop and the GitHub releases that ship them, the way
// scripts/install/Install.ps1 downloads them: roboracer-gym-<Folder>.zip plus
// "<zip>.sha256", each zip holding one <Folder>/ directory with the player .exe at its top.
// Also rebuilds a Unity project and mirrors it over an existing UnityBinary folder so a
// paused car job can resume on the fixed build with no gym change.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GYMS_DIR, REPO, SCRIPTS, expandEnv, powershell, psQuote, run, tail } from '../lib.mjs';

const GITHUB_REPO = process.env.ROBORACER_GITHUB_REPO || 'frenb/rl-robotlab';
const UNITY_BINARY_DIR = process.env.ROBORACER_UNITY_BINARY_DIR || path.join(REPO, '..', 'UnityBinary');
const UNITY_BUILDS_DIR = path.join(REPO, 'unity', 'Builds');
const RELEASE_DIR = path.join(UNITY_BUILDS_DIR, 'release');
const GYM_EXE = 'robotaxi gym level 1.exe';
const RESERVED_BUILD_NAMES = new Set(['latest', 'instances', 'release']);
const UNITY_PROJECTS = new Set(['unity', 'unity6.6']);

const assetName = (build) => `roboracer-gym-${build}.zip`;
const downloadUrl = (tag, name) => `https://github.com/${GITHUB_REPO}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;

const gh = (args, { timeoutMs = 120000, signal } = {}) => run('gh', args, { timeoutMs, signal });

async function releaseView(tag, opts) {
  try {
    return JSON.parse(await gh(['release', 'view', tag, '-R', GITHUB_REPO, '--json',
      'tagName,name,url,isDraft,isPrerelease,publishedAt,assets'], opts));
  } catch (e) {
    if (/not found|release not found/i.test(e.message)) return null;
    throw e;
  }
}

function dirSize(dir) {
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    total += e.isDirectory() ? dirSize(p) : fs.statSync(p).size;
  }
  return total;
}

/** Gym build folders (those with the player .exe at their top level), newest first. */
function gymBuilds() {
  const out = [];
  const scan = (root, source) => {
    if (!fs.existsSync(root)) return;
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (!e.isDirectory() || (source === 'unity/Builds' && RESERVED_BUILD_NAMES.has(e.name))) continue;
      const dir = path.join(root, e.name);
      const exe = path.join(dir, GYM_EXE);
      if (!fs.existsSync(exe)) continue;
      out.push({ name: e.name, source, path: dir, exe, built_at: fs.statSync(exe).mtime.toISOString() });
    }
  };
  scan(UNITY_BINARY_DIR, 'UnityBinary');
  scan(GYMS_DIR, 'gyms');
  scan(UNITY_BUILDS_DIR, 'unity/Builds');
  return out.sort((a, b) => b.built_at.localeCompare(a.built_at));
}

function resolveBuild(ref) {
  ref = ref && expandEnv(ref);
  if (ref && fs.existsSync(path.join(ref, GYM_EXE))) {
    const dir = path.resolve(ref);
    return { name: path.basename(dir), path: dir, exe: path.join(dir, GYM_EXE) };
  }
  const builds = gymBuilds();
  if (!builds.length) throw new Error(`no gym builds found under ${UNITY_BINARY_DIR} or ${UNITY_BUILDS_DIR}`);
  if (!ref) return builds[0];
  const hit = builds.find((b) => b.name === ref) || builds.find((b) => b.name.toLowerCase() === String(ref).toLowerCase());
  if (!hit) throw new Error(`no gym build named "${ref}". Builds: ${builds.map((b) => b.name).join(', ')}`);
  return hit;
}

/**
 * Folder that holds the player .exe, from a gym folder path, an .exe path or a UnityBinary
 * folder name; failing those, from `gym` ({ id, name, file_path } the console looked up).
 */
function resolveReplaceTarget(replace, gym) {
  const raw = expandEnv(String(replace || '').trim());
  if (!raw) throw new Error('replace is required');
  const asPath = path.resolve(raw);
  if (fs.existsSync(path.join(asPath, GYM_EXE))) return { path: asPath, exe: path.join(asPath, GYM_EXE), source: 'path' };
  if (fs.existsSync(asPath) && asPath.toLowerCase().endsWith('.exe')) return { path: path.dirname(asPath), exe: asPath, source: 'exe' };
  for (const [root, source] of [[UNITY_BINARY_DIR, 'UnityBinary'], [GYMS_DIR, 'gyms']]) {
    const under = path.join(root, raw);
    if (fs.existsSync(path.join(under, GYM_EXE))) return { path: under, exe: path.join(under, GYM_EXE), source };
  }
  if (gym && gym.file_path) {
    const exe = path.resolve(expandEnv(String(gym.file_path).trim().replace(/^(["'])(.*)\1$/, '$2')));
    const dir = exe.toLowerCase().endsWith('.exe') ? path.dirname(exe) : exe;
    if (fs.existsSync(path.join(dir, GYM_EXE))) {
      return { path: dir, exe: path.join(dir, GYM_EXE), source: `gym:${gym.id}`, gym_id: gym.id, gym_name: gym.name || null };
    }
  }
  throw new Error(`no gym folder for replace=${JSON.stringify(raw)} on this machine; pass a UnityBinary name, `
    + `a path containing "${GYM_EXE}", or a gym id/name from list_gyms`);
}

function shipFiles(dir) {
  const files = [];
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!e.name.endsWith('_DoNotShip')) walk(path.join(d, e.name), r);
      } else if (e.name !== 'Player.log') {
        files.push({ abs: path.join(d, e.name), rel: r });
      }
    }
  };
  walk(dir, '');
  return files;
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    fs.createReadStream(file).on('data', (c) => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

async function packageBuild(build, overwrite) {
  fs.mkdirSync(RELEASE_DIR, { recursive: true });
  const zipPath = path.join(RELEASE_DIR, assetName(build.name));
  const shaPath = `${zipPath}.sha256`;
  if (fs.existsSync(zipPath) && fs.existsSync(shaPath) && !overwrite) {
    const sha = fs.readFileSync(shaPath, 'utf8').trim().split(/\s+/)[0];
    return { zip: zipPath, sha256_file: shaPath, sha256: sha, size_mb: +(fs.statSync(zipPath).size / 1048576).toFixed(1), reused_existing: true };
  }
  const files = shipFiles(build.path);
  // Imported here so a runner without `npm install` in scripts/runner still does its other tasks.
  const { default: yazl } = await import('yazl');
  const zip = new yazl.ZipFile();
  for (const f of files) zip.addFile(f.abs, `${build.name}/${f.rel}`, { compress: true });
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(zipPath);
    zip.outputStream.pipe(out).on('close', resolve).on('error', reject);
    zip.end();
  });
  const sha = await sha256File(zipPath);
  fs.writeFileSync(shaPath, `${sha}  ${path.basename(zipPath)}\n`, 'ascii');
  return { zip: zipPath, sha256_file: shaPath, sha256: sha, files: files.length, size_mb: +(fs.statSync(zipPath).size / 1048576).toFixed(1) };
}

async function verifyDownload(tag, name, expected) {
  const res = await fetch(downloadUrl(tag, name), { redirect: 'follow' });
  if (!res.ok) return { ok: false, error: `download HTTP ${res.status}` };
  const h = createHash('sha256');
  for await (const chunk of res.body) h.update(chunk);
  const got = h.digest('hex');
  return { ok: got === expected, sha256: got };
}

/** Close Unity Editor processes that have this project open; wait for the lockfile. */
async function closeUnityEditor(projectDir, { wait_s = 60, signal } = {}) {
  const script = `
$ErrorActionPreference = 'Continue'
$project = ${psQuote(projectDir)}
$closed = @()
Get-CimInstance Win32_Process -Filter "Name = 'Unity.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
  if ($_.CommandLine -and ($_.CommandLine -like ("*{0}*" -f $project))) {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    $closed += $_.ProcessId
  }
}
$lock = Join-Path $project 'Temp\\UnityLockfile'
$deadline = (Get-Date).AddSeconds(${Number(wait_s)})
while ((Test-Path -LiteralPath $lock) -and (Get-Date) -lt $deadline) {
  try {
    $fs = [IO.File]::Open($lock, 'Open', 'ReadWrite', 'None')
    $fs.Dispose()
    break
  } catch { Start-Sleep -Milliseconds 400 }
}
$locked = $false
if (Test-Path -LiteralPath $lock) {
  try {
    $fs = [IO.File]::Open($lock, 'Open', 'ReadWrite', 'None')
    $fs.Dispose()
  } catch { $locked = $true }
}
ConvertTo-Json -Compress -InputObject @{ closed_pids = $closed; lock_held = $locked }
`;
  const out = await powershell(['-Command', script], { timeoutMs: (wait_s + 30) * 1000, signal });
  const line = out.trim().split(/\r?\n/).filter(Boolean).pop() || '{}';
  let parsed;
  try { parsed = JSON.parse(line); } catch { parsed = { closed_pids: [], lock_held: false, raw: line }; }
  if (parsed.lock_held) {
    throw new Error(`Unity editor still holds ${path.join(projectDir, 'Temp', 'UnityLockfile')}; close it by hand and retry`);
  }
  return parsed;
}

export const TASKS = {
  'gym.list_builds': async () => gymBuilds().map((b) => ({
    ...b,
    size_mb: +(dirSize(b.path) / 1048576).toFixed(0),
    packaged_zip: fs.existsSync(path.join(RELEASE_DIR, assetName(b.name))) ? path.join(RELEASE_DIR, assetName(b.name)) : null,
  })),

  'gym.package': async ({ build, overwrite } = {}) => {
    const b = resolveBuild(build);
    return { build: b.name, source: b.path, exe: b.exe, ...(await packageBuild(b, overwrite)) };
  },

  /** Build a Unity project with Build-UnityClient.ps1 and robocopy /MIR it over an existing gym folder. */
  'gym.rebuild': async ({
    name, replace, gym, unity_project = 'unity6.6', close_editor = true, overwrite_build = false, timeout_minutes = 60,
  } = {}, { signal } = {}) => {
    if (!UNITY_PROJECTS.has(unity_project)) throw new Error(`unity_project must be unity or unity6.6, got ${unity_project}`);
    if (!name || RESERVED_BUILD_NAMES.has(name) || /[<>:"|?*]/.test(name) || name.includes('..') || /[\\/]/.test(name)) {
      throw new Error(`unsafe or reserved build name ${JSON.stringify(name)}`);
    }
    const minutes = Number(timeout_minutes);
    if (!(minutes >= 5 && minutes <= 180)) throw new Error('timeout_minutes must be 5-180');
    const projectDir = path.join(REPO, unity_project);
    if (!fs.existsSync(path.join(projectDir, 'ProjectSettings', 'ProjectVersion.txt'))) {
      throw new Error(`Unity project not found at ${projectDir}`);
    }
    const target = resolveReplaceTarget(replace, gym);
    const outDir = path.join(projectDir, 'Builds', name);
    const steps = [];

    if (close_editor !== false) {
      const closed = await closeUnityEditor(projectDir, { signal });
      steps.push(closed.closed_pids?.length
        ? `closed Unity editor pid(s) ${closed.closed_pids.join(', ')}`
        : 'Unity editor was not open for this project');
    }
    if (fs.existsSync(outDir)) {
      if (!overwrite_build) {
        throw new Error(`${unity_project}/Builds/${name} already exists; pass overwrite_build: true to delete it, or pick another name`);
      }
      fs.rmSync(outDir, { recursive: true, force: true });
      steps.push(`removed existing ${unity_project}/Builds/${name}`);
    }

    const buildOut = await powershell(
      ['-File', path.join(SCRIPTS, 'Build-UnityClient.ps1'), '-UnityProject', unity_project, '-Name', name, '-TimeoutMinutes', String(minutes)],
      { timeoutMs: (minutes + 5) * 60 * 1000, signal },
    );
    const exe = path.join(outDir, GYM_EXE);
    if (!fs.existsSync(exe)) {
      throw new Error(`build finished but ${exe} is missing; see ${path.join(projectDir, 'Builds', `${name}.build.log`)}`);
    }
    steps.push(`built ${unity_project}/Builds/${name}`);

    // robocopy /MIR: exit codes 0-7 are success (bit flags for copied/extra/mismatched files).
    const mirror = await powershell(
      ['-Command',
        `robocopy ${psQuote(outDir)} ${psQuote(target.path)} /MIR /NFL /NDL /NJH /NJS /nc /ns /np; `
        + '$code = $LASTEXITCODE; if ($code -ge 8) { exit $code } else { exit 0 }'],
      { timeoutMs: 30 * 60 * 1000, signal },
    );
    if (!fs.existsSync(target.exe) && !fs.existsSync(path.join(target.path, GYM_EXE))) {
      throw new Error(`robocopy finished but ${GYM_EXE} is missing under ${target.path}`);
    }
    steps.push(`mirrored into ${target.path}`);
    return {
      steps,
      unity_project,
      build: { name, path: outDir, exe },
      replaced: target,
      build_output: tail(buildOut, 20),
      mirror_output: tail(mirror, 10),
    };
  },

  'release.list': async ({ limit = 10 } = {}, { signal } = {}) => {
    const n = Math.min(30, Math.max(1, Number(limit) || 10));
    const rels = JSON.parse(await gh(['release', 'list', '-R', GITHUB_REPO, '--limit', String(n), '--json',
      'tagName,name,isLatest,isDraft,isPrerelease,publishedAt'], { signal }));
    const out = [];
    for (const r of rels) {
      const v = await releaseView(r.tagName, { signal });
      out.push({
        ...r,
        url: v && v.url,
        assets: (v ? v.assets : []).map((a) => ({ name: a.name, size_mb: +(a.size / 1048576).toFixed(1), downloads: a.downloadCount })),
      });
    }
    return out;
  },

  /** Package a build (if needed), upload zip + .sha256 to a release, and check the public download. */
  'release.add_gym': async (a = {}, { signal } = {}) => {
    const tag = a.tag || 'v0.1';
    const b = resolveBuild(a.build);
    let release = await releaseView(tag, { signal });
    if (!release && !a.create_release) {
      throw new Error(`release ${tag} does not exist in ${GITHUB_REPO}; pass create_release: true to create it`);
    }
    if (release && a.create_release) throw new Error(`release ${tag} already exists; omit create_release to add the gym to it`);
    const name = assetName(b.name);
    if (release && !a.replace) {
      const clash = release.assets.filter((x) => x.name === name || x.name === `${name}.sha256`).map((x) => x.name);
      if (clash.length) throw new Error(`release ${tag} already has ${clash.join(' and ')}; pass replace: true to overwrite`);
    }

    const pkg = await packageBuild(b, a.repackage);
    const upload = { timeoutMs: 60 * 60 * 1000, signal };
    if (release) {
      await gh(['release', 'upload', tag, pkg.zip, pkg.sha256_file, '-R', GITHUB_REPO, ...(a.replace ? ['--clobber'] : [])], upload);
    } else {
      await gh(['release', 'create', tag, pkg.zip, pkg.sha256_file, '-R', GITHUB_REPO,
        '--title', a.title || tag, '--notes', a.notes || `Unity gym ${b.name}`,
        ...(a.prerelease ? ['--prerelease'] : []),
        ...(a.make_latest === false ? ['--latest=false'] : [])], upload);
    }
    release = await releaseView(tag, { signal });
    const result = {
      release: release && release.url,
      tag,
      created_release: !!a.create_release,
      build: b.name,
      exe: b.exe,
      package: pkg,
      urls: [downloadUrl(tag, name), downloadUrl(tag, `${name}.sha256`)],
    };
    if (a.verify !== false) {
      result.verify = release && release.isDraft
        ? { skipped: 'draft releases are not publicly downloadable' }
        : await verifyDownload(tag, name, pkg.sha256);
    }
    return result;
  },

  'release.delete_asset': async ({ tag, asset } = {}, { signal } = {}) => {
    const release = await releaseView(tag, { signal });
    if (!release) throw new Error(`release ${tag} does not exist`);
    if (!release.assets.some((x) => x.name === asset)) {
      throw new Error(`release ${tag} has no file ${asset}. Files: ${release.assets.map((x) => x.name).join(', ')}`);
    }
    await gh(['release', 'delete-asset', tag, asset, '-R', GITHUB_REPO, '--yes'], { signal });
    return { deleted: asset, tag };
  },
};
