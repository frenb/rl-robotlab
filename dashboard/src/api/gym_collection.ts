// Gym collection: catalog descriptions merged onto registered gyms.
// Catalog lives at skills/import-gym/catalog.json (mounted at /skills in the container).
import * as express from 'express';
import * as fs from 'fs';
import * as path from 'path';
import { defaultSkillsDir } from './skills';
import { HttpError, route } from './http';
import { clipsOf } from './hangar';

const ObjectID = require('mongodb').ObjectID;

const WORKER_BLURB = /^mjlab task /i;
/** Card images picked by hand on the Gyms page, one per collection gym id. */
export const COVERS = 'gym_covers';
const MAX_COVER_RUNS = 20;

export interface CatalogTask {
  id: string;
  label: string;
  description: string;
}

export interface SkillCopy {
  task: string;
  environment: string;
  objective: string;
}

export interface CatalogGym {
  id: string;
  name: string;
  task: string;
  robots?: string[];
  status?: string;
  gym_ids?: string[];
  match_names?: string[];
  environment: string;
  objective: string;
  source?: string;
  license?: string;
  contributor?: string;
  images?: string[];
}

export interface GymCatalog {
  updated?: string;
  notes?: string;
  tasks: CatalogTask[];
  skill_copy?: { [skill: string]: SkillCopy };
  gyms: CatalogGym[];
}

export interface RegisteredGym {
  _id: any;
  name?: string;
  robot?: string;
  task_id?: string;
  skill?: string;
  terrain?: string;
  description?: string;
  file_path?: string;
  archived?: boolean;
  rollers?: boolean;
  backlash?: boolean;
}

export interface CollectionGym {
  id: string;
  name: string;
  task: string;
  robots: string[];
  status: 'runnable' | 'listed';
  environment: string;
  objective: string;
  source: string | null;
  license: string | null;
  contributor: string | null;
  catalog_id: string | null;
  gym_id: string | null;
  task_id: string | null;
  skill: string | null;
  terrain: string | null;
  images: string[];
  /** What the card shows: the image or clip picked by hand, else the first still. */
  cover?: GymCover | null;
}

/** A catalog still (kind image) or a training clip of a run on the gym (kind clip). */
export interface GymCover {
  kind: 'image' | 'clip';
  url: string;
  gif_url: string | null;
  run_id: string | null;
  iteration: number | null;
  pinned: boolean;
}

/** The card's cover: a pin still offered by the gym wins, else its first still, else nothing. */
export function coverFor(gym: CollectionGym, pin: any): GymCover | null {
  if (pin && pin.kind === 'clip' && pin.url) {
    return { kind: 'clip', url: pin.url, gif_url: pin.gif_url || null, run_id: pin.run_id || null, iteration: pin.iteration ?? null, pinned: true };
  }
  if (pin && pin.kind === 'image' && gym.images.indexOf(pin.url) !== -1) {
    return { kind: 'image', url: pin.url, gif_url: null, run_id: null, iteration: null, pinned: true };
  }
  const first = gym.images[0];
  return first ? { kind: 'image', url: first, gif_url: null, run_id: null, iteration: null, pinned: false } : null;
}

/** gym_id as jobs store it: the registered gym's id, as a string or an ObjectId. */
function gymIdForms(id: string): any[] {
  const forms: any[] = [id];
  try { forms.push(new ObjectID(id)); } catch (e) { /* not an ObjectId */ }
  return forms;
}

export interface CollectionGroup {
  id: string;
  label: string;
  description: string;
  gyms: CollectionGym[];
}

const IMAGE_EXT: { [ext: string]: boolean } = { '.png': true, '.jpg': true, '.jpeg': true, '.webp': true };

export function catalogPath(skillsDir = defaultSkillsDir()): string {
  return path.join(skillsDir, 'import-gym', 'catalog.json');
}

export function imagesDir(skillsDir = defaultSkillsDir()): string {
  return path.join(skillsDir, 'import-gym', 'images');
}

export function safeImagePath(rel: string, skillsDir = defaultSkillsDir()): string | null {
  const cleaned = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned || cleaned.indexOf('\0') !== -1) return null;
  const parts = cleaned.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return null;
  if (!IMAGE_EXT[path.extname(cleaned).toLowerCase()]) return null;
  const root = path.resolve(imagesDir(skillsDir));
  const resolved = path.resolve(root, cleaned);
  if (resolved !== root && resolved.indexOf(root + path.sep) !== 0) return null;
  return resolved;
}

export function imageUrls(paths: string[] | undefined): string[] {
  return (paths || [])
    .filter((p) => !!safeImagePath(p))
    .map((p) => `/api/v1/gym-collection/image?path=${encodeURIComponent(p)}`);
}

export function loadCatalog(file = catalogPath()): GymCatalog {
  if (!fs.existsSync(file)) {
    return { tasks: [], skill_copy: {}, gyms: [] };
  }
  let raw: any;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new HttpError(500, `gym catalog is not valid JSON: ${(e as Error).message}`);
  }
  const tasks = Array.isArray(raw.tasks) ? raw.tasks : [];
  const gyms = Array.isArray(raw.gyms) ? raw.gyms : [];
  return {
    updated: raw.updated || null,
    notes: raw.notes || '',
    tasks: tasks.filter((t: any) => t && t.id && t.label).map((t: any) => ({
      id: String(t.id), label: String(t.label), description: String(t.description || ''),
    })),
    skill_copy: raw.skill_copy && typeof raw.skill_copy === 'object' ? raw.skill_copy : {},
    gyms: gyms.filter((g: any) => g && g.id && g.name && g.task).map((g: any) => ({
      id: String(g.id),
      name: String(g.name),
      task: String(g.task),
      robots: Array.isArray(g.robots) ? g.robots.map(String) : [],
      status: g.status === 'listed' ? 'listed' : 'runnable',
      gym_ids: Array.isArray(g.gym_ids) ? g.gym_ids.map(String) : [],
      match_names: Array.isArray(g.match_names) ? g.match_names.map(String) : [],
      environment: String(g.environment || ''),
      objective: String(g.objective || ''),
      source: g.source ? String(g.source) : '',
      license: g.license ? String(g.license) : '',
      contributor: g.contributor ? String(g.contributor) : '',
      images: Array.isArray(g.images) ? g.images.map(String).filter((p: string) => !!p) : [],
    })),
  };
}

function gymIdOf(g: RegisteredGym): string {
  return String(g._id);
}

function robotOf(g: RegisteredGym): string {
  return g.robot ? String(g.robot) : 'roboracer';
}

function usefulBlurb(text: string | undefined): string {
  const s = (text || '').trim();
  if (!s || WORKER_BLURB.test(s)) return '';
  return s;
}

function haystack(g: RegisteredGym): string {
  return `${g.name || ''} ${g.file_path || ''} ${g.task_id || ''}`.toLowerCase();
}

function matchesEntry(entry: CatalogGym, g: RegisteredGym): boolean {
  const id = gymIdOf(g);
  if (entry.id === id) return true;
  if (entry.gym_ids && entry.gym_ids.indexOf(id) !== -1) return true;
  const robots = entry.robots || [];
  if (robots.length && robots.indexOf(robotOf(g)) === -1) return false;
  const names = entry.match_names || [];
  const hay = haystack(g);
  for (let i = 0; i < names.length; i++) {
    if (hay.indexOf(names[i].toLowerCase()) !== -1) return true;
  }
  return false;
}

function extras(g: RegisteredGym, environment: string): string {
  const bits: string[] = [];
  const hay = environment.toLowerCase();
  if (g.terrain && hay.indexOf(String(g.terrain).toLowerCase()) === -1) bits.push(String(g.terrain) + ' terrain');
  if (g.rollers && hay.indexOf('roller') === -1) bits.push('rollers fitted');
  if (g.backlash) bits.push('backlash on');
  if (g.task_id && /swizzle/i.test(g.task_id)) bits.push('the floor swizzles');
  return bits.length ? ' ' + bits.join(', ') + '.' : '';
}

function copyFor(catalog: GymCatalog, g: RegisteredGym): SkillCopy | null {
  const table = catalog.skill_copy || {};
  if (g.skill && table[g.skill]) return table[g.skill];
  if (!g.skill && robotOf(g) === 'roboracer') {
    return {
      task: 'drive',
      environment: 'A Unity driving course.',
      objective: 'Drive the course and keep crossing the next goal.',
    };
  }
  return null;
}

function fromRegistered(catalog: GymCatalog, g: RegisteredGym, entry: CatalogGym | null): CollectionGym {
  const copy = copyFor(catalog, g);
  const registered = usefulBlurb(g.description);
  const skillEnv = copy ? copy.environment : '';
  const environment = registered || (entry && entry.environment) || (skillEnv ? skillEnv + extras(g, skillEnv) : '')
    || 'A registered lab gym.';
  const objective = (entry && entry.objective) || (copy && copy.objective) || 'Train on this gym.';
  const task = (entry && entry.task) || (copy && copy.task) || (robotOf(g) === 'roboracer' ? 'drive' : 'velocity');
  return {
    id: gymIdOf(g),
    // One catalog gym_id keeps the collection title. A match_names family keeps
    // each registered build's own name so versions stay distinguishable.
    name: (entry && entry.name && entry.gym_ids && entry.gym_ids.length === 1
      && entry.gym_ids[0] === gymIdOf(g)) ? entry.name : (g.name || gymIdOf(g)),
    task,
    robots: [robotOf(g)],
    status: 'runnable',
    environment,
    objective,
    source: (entry && entry.source) || null,
    license: (entry && entry.license) || null,
    contributor: (entry && entry.contributor) || null,
    catalog_id: entry ? entry.id : null,
    gym_id: gymIdOf(g),
    task_id: g.task_id || null,
    skill: g.skill || null,
    terrain: g.terrain || null,
    images: imageUrls(entry ? entry.images : undefined),
  };
}

function fromListed(entry: CatalogGym): CollectionGym {
  return {
    id: entry.id,
    name: entry.name,
    task: entry.task,
    robots: entry.robots || [],
    status: 'listed',
    environment: entry.environment,
    objective: entry.objective,
    source: entry.source || null,
    license: entry.license || null,
    contributor: entry.contributor || null,
    catalog_id: entry.id,
    gym_id: null,
    task_id: null,
    skill: null,
    terrain: null,
    images: imageUrls(entry.images),
  };
}

export function mergeCollection(catalog: GymCatalog, registered: RegisteredGym[]): CollectionGym[] {
  const active = registered.filter((g) => g && g.archived !== true);
  const claimed: { [id: string]: boolean } = {};
  const out: CollectionGym[] = [];

  catalog.gyms.forEach((entry) => {
    const hits = active.filter((g) => !claimed[gymIdOf(g)] && matchesEntry(entry, g));
    if (hits.length) {
      hits.forEach((g) => {
        claimed[gymIdOf(g)] = true;
        out.push(fromRegistered(catalog, g, entry));
      });
      return;
    }
    out.push(fromListed(entry));
  });

  active.forEach((g) => {
    if (claimed[gymIdOf(g)]) return;
    out.push(fromRegistered(catalog, g, null));
  });

  return out;
}

export function groupCollection(catalog: GymCatalog, gyms: CollectionGym[]): CollectionGroup[] {
  const known: { [id: string]: CatalogTask } = {};
  catalog.tasks.forEach((t) => { known[t.id] = t; });
  const order = catalog.tasks.map((t) => t.id);
  const buckets: { [id: string]: CollectionGym[] } = {};
  gyms.forEach((g) => {
    const id = known[g.task] ? g.task : 'other';
    if (!buckets[id]) buckets[id] = [];
    buckets[id].push(g);
  });
  const groups: CollectionGroup[] = [];
  order.forEach((id) => {
    if (!buckets[id] || !buckets[id].length) return;
    const t = known[id];
    groups.push({ id, label: t.label, description: t.description, gyms: buckets[id] });
  });
  if (buckets.other && buckets.other.length) {
    groups.push({
      id: 'other',
      label: 'Other',
      description: 'Registered gyms that do not yet have a task group.',
      gyms: buckets.other,
    });
  }
  return groups;
}

export function filterCollection(gyms: CollectionGym[], q: { robot?: string; task?: string; status?: string; q?: string }): CollectionGym[] {
  const needle = (q.q || '').trim().toLowerCase();
  return gyms.filter((g) => {
    if (q.robot && g.robots.indexOf(q.robot) === -1) return false;
    if (q.task && g.task !== q.task) return false;
    if (q.status && g.status !== q.status) return false;
    if (!needle) return true;
    const blob = [g.name, g.environment, g.objective, g.source, g.license, g.contributor, g.task_id]
      .concat(g.robots).join(' ').toLowerCase();
    return blob.indexOf(needle) !== -1;
  });
}

export function mountGymCollection(api: express.Router, db: () => any, skillsDir?: string) {
  const dir = () => skillsDir || defaultSkillsDir();
  api.get('/gym-collection/image', (req, res) => {
    const rel = req.query.path ? String(req.query.path) : '';
    const file = safeImagePath(rel, dir());
    if (!file) {
      res.status(400).json({ error: 'invalid image path' });
      return;
    }
    if (!fs.existsSync(file)) {
      res.status(404).json({ error: 'image not found' });
      return;
    }
    res.sendFile(file, { maxAge: '1h' }, (err: any) => {
      if (err && !res.headersSent) res.status(err.status || 404).json({ error: 'not found' });
    });
  });
  const collection = async () => {
    const catalog = loadCatalog(catalogPath(dir()));
    const registered = await db().collection('gyms').find({ archived: { $ne: true } }).toArray();
    return { catalog, merged: mergeCollection(catalog, registered) };
  };
  const findGym = async (id: string) => {
    const gym = (await collection()).merged.find((g) => g.id === id);
    if (!gym) throw new HttpError(404, `no gym ${id} in the collection`);
    return gym;
  };
  /** Clips recorded by training runs on the gym, newest run first. */
  const gymClips = async (gym: CollectionGym) => {
    if (!gym.gym_id) return [];
    const runs = await db().collection('jobs')
      .find({ gym_id: { $in: gymIdForms(gym.gym_id) }, job_type: 'TRAIN', 'videos.0': { $exists: true } }, { projection: { name: 1, videos: 1 } })
      .sort({ _id: -1 }).limit(MAX_COVER_RUNS).toArray();
    return runs.flatMap((j: any) => clipsOf(j).map((c) => ({ ...c, run_name: j.name || null })));
  };

  // Everything a gym's card can show: its stills, then clips of runs trained on it.
  api.get('/gym-collection/:id/covers', route(async (req) => {
    const gym = await findGym(String(req.params.id));
    const [clips, pin] = await Promise.all([gymClips(gym), db().collection(COVERS).findOne({ gym: gym.id })]);
    return { images: gym.images, clips, cover: coverFor(gym, pin) };
  }));

  // Pin the card's cover; body {image: url} or {run_id, iteration}.
  api.put('/gym-collection/:id/cover', route(async (req) => {
    const gym = await findGym(String(req.params.id));
    const body = req.body || {};
    let pin: any;
    if (body.image) {
      if (gym.images.indexOf(String(body.image)) === -1) throw new HttpError(400, `${gym.name} has no still ${body.image}`);
      pin = { kind: 'image', url: String(body.image), gif_url: null, run_id: null, iteration: null };
    } else if (body.run_id) {
      const iteration = body.iteration === null || body.iteration === undefined ? null : Number(body.iteration);
      const clip = (await gymClips(gym)).find((c) => c.run_id === String(body.run_id) && c.iteration === iteration);
      if (!clip) throw new HttpError(404, `no clip of run ${body.run_id} at iteration ${iteration} on ${gym.name}`);
      pin = { kind: 'clip', url: clip.url, gif_url: clip.gif_url, run_id: clip.run_id, iteration: clip.iteration };
    } else {
      throw new HttpError(400, 'image or run_id is required');
    }
    await db().collection(COVERS).updateOne({ gym: gym.id }, { $set: { gym: gym.id, ...pin, pinned_at: new Date() } }, { upsert: true });
    return { cover: coverFor(gym, pin) };
  }));

  // Back to the automatic cover (the first still).
  api.delete('/gym-collection/:id/cover', route(async (req) => {
    const r = await db().collection(COVERS).deleteOne({ gym: String(req.params.id) });
    return { ok: true, removed: r.deletedCount };
  }));

  api.get('/gym-collection', route(async (req) => {
    const { catalog, merged: all } = await collection();
    const pins: { [gym: string]: any } = {};
    (await db().collection(COVERS).find({}).toArray()).forEach((p: any) => { pins[String(p.gym)] = p; });
    const merged = all.map((g) => ({ ...g, cover: coverFor(g, pins[g.id]) }));
    const filtered = filterCollection(merged, {
      robot: req.query.robot ? String(req.query.robot) : undefined,
      task: req.query.task ? String(req.query.task) : undefined,
      status: req.query.status ? String(req.query.status) : undefined,
      q: req.query.q ? String(req.query.q) : undefined,
    });
    const groups = groupCollection(catalog, filtered);
    return {
      updated: catalog.updated || null,
      notes: catalog.notes || '',
      tasks: catalog.tasks,
      total: filtered.length,
      runnable: filtered.filter((g) => g.status === 'runnable').length,
      listed: filtered.filter((g) => g.status === 'listed').length,
      groups,
    };
  }));
}
