// Lab snapshot: what a clean install needs to show the same lab as the
// machine that published it - the MongoDB documents the pages list (runs,
// models, gyms, designs, curricula, leaderboard) and the files they play or
// link from /saved_models (clips, GIFs, exported ONNX, run metadata).
// Published as assets of one GitHub release (scripts/Publish-LabSnapshot.ps1)
// and installed by scripts/Restore-LabSnapshot.ps1 or the installer.
//
//   docker compose exec -T dashboard node /dashboard/tools/lab_snapshot.js export --out DIR [--previous FILE] [--dry-run]
//   docker compose exec -T dashboard node /dashboard/tools/lab_snapshot.js restore [--repo R] [--tag T] [--from DIR]
//                                                                                  [--skip-media] [--robot a,b]
//
// The Unity gym builds active gyms use are zipped and added to the manifest
// by Publish-LabSnapshot.ps1 (they live on the Windows host, not in this
// container) and unpacked by Restore-LabSnapshot.ps1; see GYMS_ROOT. Export
// refuses to write a snapshot that still names a path on this machine.
//
// Left out: the per-step training telemetry in `logs` (~130 GB; only the car's
// weakness map reads it), checkpoints, SMART-E chats and research,
// machine-local state (runner tokens, live services, the audit trail), and
// the installer's first job and smoke tests with their models and files.
//
// Media archives are tars of one robot's files from one month (by mtime),
// at most CHUNK_BYTES each, named by a hash of their file list. A later
// export reuses every archive whose files did not change, so republishing
// uploads only new clips (and an archive already built in --out by an
// interrupted run); restore remembers what it installed and skips it.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const { Readable, Transform } = require('stream');
const { execFileSync } = require('child_process');
const { MongoClient } = require('/dashboard/node_modules/mongodb');
const { EJSON } = require('/dashboard/node_modules/bson');

const MONGO = process.env.MONGO_URL || 'mongodb://root:example@mongo:27017/?authSource=admin';
const DB_NAME = process.env.DATABASE_NAME || 'robotaxi';
const SAVED = process.env.SAVED_MODELS_DIR || '/saved_models';
const STATE_DIR = path.join(SAVED, '.lab-snapshot');
const STATE_FILE = path.join(STATE_DIR, 'installed.json');
const FORMAT = 1;
const CHUNK_BYTES = 1.8e9; // GitHub release assets must stay under 2 GiB
const MEDIA_EXT = new Set(['.gif', '.mp4', '.webm', '.png', '.jpg', '.jpeg', '.webp', '.onnx', '.json', '.yaml']);

const INCLUDE = [
  'jobs', 'models', 'leaderboard_scores', 'gyms', 'gym_covers', 'hangar_heroes', 'robots', 'env_specs',
  'reward_designs', 'reward_term_catalog', 'reward_tests', 'design_specs', 'spec_writes', 'spec_compile_runs',
  'experiment_designs', 'experiments', 'schema_registry', 'curricula', 'curriculum_runs', 'demos',
  'run_log_spans', 'settings',
];
const EXCLUDE = [
  'logs', 'agent_sessions', 'agent_session_bodies.files', 'agent_session_bodies.chunks',
  'research_notes', 'proposals', 'judge_rubric_history', 'audit_events',
  'runners', 'runner_tasks', 'services', 'workers', 'queue_control', 'live_views',
];

// The installer's first job proves a new install trains end to end; one
// restored from this snapshot would make the installer skip it. Left out with
// the documents that point at it (job_id) and its files under /saved_models.
const INSTALL_CHECK_JOBS = {
  $or: [{ installer_first_job: true }, { installer_image: { $exists: true } },
    { name: { $regex: '^(installer first job$|install check\\b)', $options: 'i' } }],
};

// Smoke tests (import-robot checks, short runs of a new gym or pipeline) only
// showed the publishing machine's plumbing worked, so they are left out the
// same way, and so are the console tests' mcp-smoke gyms, designs and demos.
const SMOKE = '\\bsmoke\\b';
const SMOKE_JOBS = { $or: [{ name: { $regex: SMOKE, $options: 'i' } }, { experiment_design_name: { $regex: SMOKE, $options: 'i' } }] };
const SMOKE_FIXTURE_FIELD = { gyms: 'name', reward_designs: 'name', experiment_designs: 'name', demos: 'description' };

/**
 * Whether export leaves RAW out: a job in SKIP_JOBS, a document pointing at
 * one by job_id (a skipped model is added to SKIP_MODELS), a leaderboard score
 * of a skipped model, or a smoke fixture. INCLUDE lists jobs, then models,
 * then leaderboard_scores, so each set is complete before it is read.
 */
function leftOut(coll, raw, skipJobs, skipModels) {
  const jobId = coll === 'jobs' ? String(raw._id) : raw.job_id != null ? String(raw.job_id) : null;
  if (jobId && skipJobs.has(jobId)) {
    if (coll === 'models') skipModels.add(String(raw._id));
    return true;
  }
  if (coll === 'leaderboard_scores' && raw.model_id != null && skipModels.has(String(raw.model_id))) return true;
  const field = SMOKE_FIXTURE_FIELD[coll];
  return !!field && new RegExp(SMOKE, 'i').test(String(raw[field] || ''));
}

// Work still under way on the publishing machine would be picked up by the
// installing machine's workers and engines, so it arrives cancelled.
const UNFINISHED = {
  jobs: { done: ['DONE', 'FAILED', 'CANCELLED'], to: 'CANCELLED' },
  curriculum_runs: { done: ['PASSED', 'FAILED_GATE', 'FAILED', 'CANCELLED', 'DONE'], to: 'CANCELLED' },
  experiments: { active: ['queued', 'running', 'analyzing'], to: 'cancelled' },
  reward_tests: { active: ['queued', 'running'], to: 'cancelled' },
  spec_writes: { active: ['queued', 'running'], to: 'cancelled' },
};

// Unity gym builds are referenced by the .exe path on the machine that
// registered them. The snapshot stores them under the per-user programs
// folder instead, which PowerShell and the runner expand on each machine,
// and ships the builds active gyms point at (scripts/Publish-LabSnapshot.ps1).
const GYMS_ROOT = '%LOCALAPPDATA%\\Programs\\rl-robotlab\\gyms';
const GYM_PATH_KEY = /(^|_)(file_path|gym_path)$/;
const DROPPED_KEYS = new Set(['location_windows']);
const WIN_PATH = /^[A-Za-z]:[\\/]|^\\\\/;
const LOCAL_PATH = /(^|[^A-Za-z])[A-Za-z]:[\\/]|\\\\[A-Za-z0-9._-]+\\/;

const SECRET_VALUES = [
  /gh[pousr]_[A-Za-z0-9]{30,}/, /github_pat_[A-Za-z0-9_]{20,}/, /\bsk-[A-Za-z0-9_-]{20,}/, /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bAIza[0-9A-Za-z_-]{35}\b/,
  /mongodb(\+srv)?:\/\/[^:/\s"]+:(?!example@)[^@\s"]+@/,
];
const SECRET_KEY = /(^|_)(token|secret|password|passwd|api_?key|private_?key)$/i;

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const key = a.slice(2);
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) out[key] = argv[++i];
    else out[key] = true;
  }
  return out;
}

const log = (...a) => console.log(...a);
const gb = (n) => `${(n / 1e9).toFixed(2)} GB`;

function sanitize(coll, doc) {
  const rule = UNFINISHED[coll];
  if (!rule || doc.status == null) return doc;
  const unfinished = rule.done ? rule.done.indexOf(doc.status) === -1 : rule.active.indexOf(doc.status) !== -1;
  if (!unfinished) return doc;
  return { ...doc, status: rule.to, snapshot_note: `was ${doc.status} on the machine that published this snapshot` };
}

/**
 * The doc with every gym .exe path moved under GYMS_ROOT (keeping the build's
 * folder and file name) and DROPPED_KEYS removed. Active gyms' builds are
 * added to `ship` as folder -> { source, robot }.
 */
function portable(coll, doc, ship) {
  const move = (raw) => {
    const p = raw.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
    // Already portable (a machine restored from a snapshot): keep the path,
    // ship the build from that folder (Publish-LabSnapshot.ps1 expands it).
    if (p.toLowerCase().startsWith(GYMS_ROOT.toLowerCase() + '\\')) {
      const parts = p.slice(GYMS_ROOT.length + 1).split(/[\\/]+/).filter(Boolean);
      if (parts.length !== 2) return null;
      return { folder: parts[0], source: `${GYMS_ROOT}\\${parts[0]}`, path: `${GYMS_ROOT}\\${parts[0]}\\${parts[1]}` };
    }
    if (!WIN_PATH.test(p)) return null;
    const parts = p.split(/[\\/]+/).filter(Boolean);
    if (parts.length < 2) return null;
    const [folder, exe] = parts.slice(-2);
    return { folder, source: p.slice(0, p.length - exe.length).replace(/[\\/]+$/, ''), path: `${GYMS_ROOT}\\${folder}\\${exe}` };
  };
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object' || v instanceof Date || v._bsontype) return v;
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (DROPPED_KEYS.has(k)) continue;
      const moved = typeof x === 'string' && GYM_PATH_KEY.test(k) ? move(x) : null;
      out[k] = moved ? moved.path : walk(x);
      if (moved && coll === 'gyms' && k === 'file_path' && v === doc && doc.archived !== true) {
        const had = ship.get(moved.folder);
        if (had && had.source.toLowerCase() !== moved.source.toLowerCase()) {
          throw new Error(`two active gyms use different builds named ${moved.folder}: ${had.source} and ${moved.source}; rename one folder`);
        }
        ship.set(moved.folder, { source: moved.source, robot: doc.robot || 'roboracer' });
      }
    }
    return out;
  };
  return walk(doc);
}

function localPathsIn(coll, doc) {
  const hits = [];
  const walk = (v, where) => {
    if (typeof v === 'string') {
      if (LOCAL_PATH.test(v)) hits.push(`${where}: ${v.length > 100 ? v.slice(0, 100) + '…' : v}`);
    } else if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${where}[${i}]`));
    } else if (v && typeof v === 'object' && !(v instanceof Date) && !v._bsontype) {
      for (const [k, x] of Object.entries(v)) walk(x, `${where}.${k}`);
    }
  };
  walk(doc, `${coll}/${doc._id}`);
  return hits;
}

function secretsIn(coll, doc) {
  const hits = [];
  const walk = (v, where) => {
    if (typeof v === 'string') {
      if (SECRET_VALUES.some((re) => re.test(v))) hits.push(where);
    } else if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${where}[${i}]`));
    } else if (v && typeof v === 'object' && !(v instanceof Date) && !v._bsontype) {
      for (const [k, x] of Object.entries(v)) {
        if (SECRET_KEY.test(k) && typeof x === 'string' && x.length >= 8) hits.push(`${where}.${k}`);
        else walk(x, `${where}.${k}`);
      }
    }
  };
  walk(doc, `${coll}/${doc._id}`);
  return hits;
}

async function sha256File(file) {
  const h = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), h);
  return h.digest('hex');
}

// ---------------------------------------------------------------------------
// export

async function exportDb(out) {
  const client = await MongoClient.connect(MONGO);
  try {
    const db = client.db(DB_NAME);
    const names = (await db.listCollections({}, { nameOnly: true }).toArray())
      .filter((c) => c.type !== 'view').map((c) => c.name);
    const unknown = names.filter((n) => INCLUDE.indexOf(n) === -1 && EXCLUDE.indexOf(n) === -1 && !n.startsWith('system.'));
    if (unknown.length) log(`  not exported (add to INCLUDE or EXCLUDE in lab_snapshot.js): ${unknown.join(', ')}`);

    const tmp = path.join(out, 'db.jsonl.gz.tmp');
    const gz = zlib.createGzip({ level: 9 });
    const file = fs.createWriteStream(tmp);
    const done = pipeline(gz, file);
    const hash = crypto.createHash('sha256');
    const counts = {};
    const secrets = [];
    const localPaths = [];
    const ship = new Map();
    let cancelled = 0;
    const jobsOf = async (query) => (await db.collection('jobs').find(query, { projection: { _id: 1 } }).toArray()).map((j) => String(j._id));
    const installJobs = await jobsOf(INSTALL_CHECK_JOBS);
    const smokeJobs = await jobsOf(SMOKE_JOBS);
    const skipJobs = new Set([...installJobs, ...smokeJobs]);
    const skipModels = new Set();
    let skipped = 0;
    for (const coll of INCLUDE) {
      if (names.indexOf(coll) === -1) continue;
      counts[coll] = 0;
      for await (const raw of db.collection(coll).find({}).sort({ _id: 1 })) {
        if (leftOut(coll, raw, skipJobs, skipModels)) { skipped++; continue; }
        const settled = sanitize(coll, raw);
        if (settled !== raw) cancelled++;
        const doc = portable(coll, settled, ship);
        secrets.push(...secretsIn(coll, doc));
        localPaths.push(...localPathsIn(coll, doc));
        const line = JSON.stringify({ c: coll, d: EJSON.serialize(doc, { relaxed: false }) }) + '\n';
        hash.update(line);
        if (!gz.write(line)) await new Promise((r) => gz.once('drain', r));
        counts[coll]++;
      }
    }
    gz.end();
    await done;
    const name = `db-${hash.digest('hex').slice(0, 12)}.jsonl.gz`;
    fs.renameSync(tmp, path.join(out, name));
    const bytes = fs.statSync(path.join(out, name)).size;
    const docs = Object.values(counts).reduce((a, b) => a + b, 0);
    log(`  database: ${docs} documents from ${Object.keys(counts).length} collections, ${(bytes / 1e6).toFixed(1)} MB (${cancelled} unfinished marked cancelled)`);
    log(`  installer first jobs left out: ${installJobs.length}${installJobs.length ? ': ' + installJobs.join(', ') : ''}`);
    log(`  smoke-test jobs left out: ${smokeJobs.length}${smokeJobs.length ? ': ' + smokeJobs.join(', ') : ''}`);
    log(`  documents left out with them and smoke fixtures: ${skipped}`);
    log(`  gym builds: ${ship.size} used by active gyms, referenced as ${GYMS_ROOT}\\<folder>`);
    const gyms = Array.from(ship.entries()).sort().map(([folder, g]) => ({ folder, ...g }));
    return { asset: { name, kind: 'db', bytes, sha256: await sha256File(path.join(out, name)), documents: docs }, counts, secrets, localPaths, gyms, skipJobs };
  } finally {
    await client.close();
  }
}

function walkMedia() {
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && MEDIA_EXT.has(path.extname(e.name).toLowerCase())) {
        const st = fs.statSync(full);
        files.push({ rel: path.relative(SAVED, full), size: st.size, mtime: Math.floor(st.mtimeMs) });
      }
    }
  };
  walk(SAVED);
  return files;
}

/** Robot folder and month buckets, each split into chunks under CHUNK_BYTES; oldest files first so new ones only touch the last chunk. */
function planMedia(files) {
  const buckets = new Map();
  for (const f of files) {
    const robot = f.rel.includes(path.sep) ? f.rel.split(path.sep)[0] : '_root';
    const month = new Date(f.mtime).toISOString().slice(0, 7);
    const key = `${robot}\t${month}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(f);
  }
  const chunks = [];
  for (const [key, list] of Array.from(buckets.entries()).sort()) {
    const [robot, month] = key.split('\t');
    list.sort((a, b) => a.mtime - b.mtime || a.rel.localeCompare(b.rel));
    let part = [];
    let size = 0;
    const flush = () => {
      if (!part.length) return;
      const h = crypto.createHash('sha256');
      part.forEach((f) => h.update(`${f.rel}\t${f.size}\t${f.mtime}\n`));
      const n = chunks.filter((c) => c.robot === robot && c.month === month).length + 1;
      chunks.push({ robot, month, files: part, bytes: size, name: `media-${robot}-${month}-${n}-${h.digest('hex').slice(0, 12)}.tar` });
      part = [];
      size = 0;
    };
    for (const f of list) {
      if (part.length && size + f.size > CHUNK_BYTES) flush();
      part.push(f);
      size += f.size;
    }
    flush();
  }
  return chunks;
}

async function cmdExport(a) {
  const out = a.out;
  if (!out) throw new Error('--out DIR is required');
  fs.mkdirSync(out, { recursive: true });
  const previous = a.previous && fs.existsSync(a.previous) ? JSON.parse(fs.readFileSync(a.previous, 'utf8')) : null;
  const had = new Map(((previous && previous.assets) || []).map((x) => [x.name, x]));

  log('Exporting the database ...');
  const db = await exportDb(out);
  if (db.secrets.length) {
    log(`\nRefusing to publish: ${db.secrets.length} field(s) look like credentials:`);
    db.secrets.slice(0, 30).forEach((s) => log(`  ${s}`));
    if (!a['allow-secrets']) process.exit(3);
  }
  if (db.localPaths.length) {
    log(`\nRefusing to publish: ${db.localPaths.length} field(s) still hold a path on this machine:`);
    db.localPaths.slice(0, 30).forEach((s) => log(`  ${s}`));
    log('Gym paths belong in a file_path / gym_path field; other paths need a rule in portable().');
    if (!a['allow-paths']) process.exit(4);
  }

  log('Planning media from /saved_models ...');
  // Run folders are <time>_job_<id>_<attempt>; job logs are named <id>.*.
  const ofSkippedJob = (rel) => Array.from(db.skipJobs).some((id) => rel.includes(`job_${id}_`) || path.basename(rel).startsWith(`${id}.`));
  const files = walkMedia();
  const kept = files.filter((f) => !ofSkippedJob(f.rel));
  if (kept.length !== files.length) log(`  left out ${files.length - kept.length} file(s) of installer first jobs and smoke tests`);
  const chunks = planMedia(kept);
  const assets = [db.asset];
  const upload = [db.asset.name];
  let built = 0;
  let reusedBytes = 0;
  for (const c of chunks) {
    if (had.has(c.name)) {
      assets.push(had.get(c.name));
      reusedBytes += c.bytes;
      continue;
    }
    if (a['dry-run']) {
      log(`  would build ${c.name} (${c.files.length} files, ${gb(c.bytes)})`);
      assets.push({ name: c.name, kind: 'media', robot: c.robot, month: c.month, files: c.files.length, bytes: c.bytes, sha256: null });
      upload.push(c.name);
      built++;
      continue;
    }
    const file = path.join(out, c.name);
    if (fs.existsSync(file)) {
      log(`  ${c.name} already built by an earlier run`);
    } else {
      const list = path.join(out, `${c.name}.list`);
      fs.writeFileSync(list, c.files.map((f) => f.rel).join('\0') + '\0');
      log(`  building ${c.name} (${c.files.length} files, ${gb(c.bytes)})`);
      execFileSync('tar', ['-cf', `${file}.tmp`, '-C', SAVED, '--null', '-T', list], { stdio: 'inherit' });
      fs.unlinkSync(list);
      fs.renameSync(`${file}.tmp`, file);
    }
    const bytes = fs.statSync(file).size;
    assets.push({ name: c.name, kind: 'media', robot: c.robot, month: c.month, files: c.files.length, bytes, sha256: await sha256File(file) });
    upload.push(c.name);
    built++;
  }
  const media = assets.filter((x) => x.kind === 'media');
  const manifest = {
    format: FORMAT,
    created_at: new Date().toISOString(),
    database: DB_NAME,
    db: db.asset.name,
    collections: db.counts,
    excluded: EXCLUDE,
    media: { files: media.reduce((s, x) => s + x.files, 0), bytes: media.reduce((s, x) => s + x.bytes, 0) },
    assets,
  };
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const keep = new Set(assets.map((x) => x.name));
  const stale = Array.from(had.keys()).filter((n) => !keep.has(n));
  log(`  media: ${media.length} archives, ${manifest.media.files} files, ${gb(manifest.media.bytes)}; ${built} new, ${gb(reusedBytes)} unchanged since the last snapshot`);
  log('RESULT ' + JSON.stringify({ upload, stale, bytes: upload.reduce((s, n) => s + assets.find((x) => x.name === n).bytes, 0), gyms: db.gyms }));
}

// ---------------------------------------------------------------------------
// restore

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { return { db: null, media: {} }; }
}

function writeState(state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

/** The asset in DIR, from --from or downloaded from the release, checked against the manifest's sha256. */
async function fetchAsset(src, asset, dir) {
  const file = path.join(dir, asset.name);
  if (src.from) {
    const local = path.join(src.from, asset.name);
    if ((await sha256File(local)) !== asset.sha256) throw new Error(`${asset.name}: sha256 does not match the manifest`);
    return { file: local, temporary: false };
  }
  if (fs.existsSync(file) && (await sha256File(file)) === asset.sha256) return { file, temporary: true };
  const res = await fetch(`${src.base}/${encodeURIComponent(asset.name)}`, { redirect: 'follow' });
  if (!res.ok) throw new Error(`${asset.name}: download failed, HTTP ${res.status}`);
  const hash = crypto.createHash('sha256');
  let got = 0;
  let shown = 0;
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      got += chunk.length;
      if (asset.bytes > 2e8 && got - shown > asset.bytes / 4) { shown = got; log(`    ${Math.round((100 * got) / asset.bytes)}%`); }
      cb(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body), meter, fs.createWriteStream(`${file}.part`));
  if (hash.digest('hex') !== asset.sha256) {
    fs.unlinkSync(`${file}.part`);
    throw new Error(`${asset.name}: sha256 does not match the manifest (download corrupted?)`);
  }
  fs.renameSync(`${file}.part`, file);
  return { file, temporary: true };
}

async function importDb(file) {
  const client = await MongoClient.connect(MONGO);
  try {
    const db = client.db(DB_NAME);
    const batches = new Map();
    const counts = {};
    const flush = async (coll) => {
      const ops = batches.get(coll);
      if (!ops || !ops.length) return;
      await db.collection(coll).bulkWrite(ops, { ordered: false });
      batches.set(coll, []);
    };
    const lines = readline.createInterface({ input: fs.createReadStream(file).pipe(zlib.createGunzip()), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      const { c, d } = JSON.parse(line);
      const doc = EJSON.deserialize(d, { relaxed: false });
      if (!batches.has(c)) batches.set(c, []);
      batches.get(c).push({ replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true } });
      counts[c] = (counts[c] || 0) + 1;
      if (batches.get(c).length >= 500) await flush(c);
    }
    for (const c of Array.from(batches.keys())) await flush(c);
    return counts;
  } finally {
    await client.close();
  }
}

async function cmdRestore(a) {
  const repo = a.repo || 'frenb/rl-robotlab';
  const tag = a.tag || 'lab-snapshot';
  const src = a.from ? { from: a.from } : { base: `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}` };
  const dir = path.join(STATE_DIR, 'downloads');
  fs.mkdirSync(dir, { recursive: true });

  let manifest;
  if (src.from) manifest = JSON.parse(fs.readFileSync(path.join(src.from, 'manifest.json'), 'utf8'));
  else {
    const res = await fetch(`${src.base}/manifest.json`, { redirect: 'follow' });
    if (!res.ok) throw new Error(`no snapshot at ${src.base}/manifest.json (HTTP ${res.status})`);
    manifest = await res.json();
  }
  if (manifest.format !== FORMAT) throw new Error(`snapshot format ${manifest.format}; this tool reads ${FORMAT} (update the repo)`);
  log(`Snapshot of ${manifest.created_at}: ${manifest.assets.length} assets`);

  const state = readState();
  const dbAsset = manifest.assets.find((x) => x.kind === 'db');
  if (state.db === dbAsset.name) log('  database: already restored');
  else {
    log(`  database: ${dbAsset.documents} documents ...`);
    const got = await fetchAsset(src, dbAsset, dir);
    const counts = await importDb(got.file);
    if (got.temporary) fs.unlinkSync(got.file);
    state.db = dbAsset.name;
    writeState(state);
    log(`  database: restored ${Object.entries(counts).map(([c, n]) => `${n} ${c}`).join(', ')}`);
  }

  if (a['skip-media']) return;
  const robots = a.robot ? String(a.robot).split(',') : null;
  const todo = manifest.assets.filter((x) => x.kind === 'media' && !state.media[x.name] && (!robots || robots.indexOf(x.robot) !== -1));
  const total = todo.reduce((s, x) => s + x.bytes, 0);
  const free = (() => { try { const s = fs.statfsSync(SAVED); return s.bavail * s.bsize; } catch (e) { return Infinity; } })();
  if (total * 1.1 > free) throw new Error(`media needs ${gb(total)} but ${SAVED} has ${gb(free)} free; free space or pass --robot`);
  log(`  media: ${todo.length} archives to install (${gb(total)})`);
  let i = 0;
  for (const asset of todo) {
    log(`  [${++i}/${todo.length}] ${asset.name} (${gb(asset.bytes)})`);
    const got = await fetchAsset(src, asset, dir);
    execFileSync('tar', ['-xf', got.file, '-C', SAVED, '--skip-old-files', '--no-same-owner'], { stdio: 'inherit' });
    if (got.temporary) fs.unlinkSync(got.file);
    state.media[asset.name] = new Date().toISOString();
    writeState(state);
  }
  log('Done.');
}

async function main() {
  const a = args(process.argv.slice(2));
  const cmd = a._[0];
  if (cmd === 'export') return cmdExport(a);
  if (cmd === 'restore') return cmdRestore(a);
  console.error('usage: lab_snapshot.js export --out DIR [--previous FILE] | restore [--repo R] [--tag T] [--from DIR] [--skip-media] [--robot a,b]');
  process.exit(2);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`lab_snapshot: ${e.message}`);
    process.exit(1);
  });
}

module.exports = { portable, localPathsIn, leftOut, GYMS_ROOT };
