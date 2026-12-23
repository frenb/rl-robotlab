import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';

const ID_RE = /^[a-z0-9-]{8,64}$/;
/** Set again from the request on every turn; the lab's sign-in token is never stored. */
const TRANSIENT = ['labToken'];

const checkId = (id) => {
  if (!ID_RE.test(id)) throw Object.assign(new Error('bad session id'), { status: 400 });
  return id;
};
const notFound = () => Object.assign(new Error('no such session'), { status: 404 });
const stored = (session) => JSON.stringify(session, (k, v) => (TRANSIENT.includes(k) ? undefined : v));
const summary = (s) => ({
  id: s.id,
  title: s.title || 'Untitled',
  created: s.created,
  updated: s.updated,
  ...(s.archived ? { archived: true } : {}),
});

export function newSession() {
  const now = new Date().toISOString();
  const id = `${now.slice(0, 10)}-${crypto.randomBytes(4).toString('hex')}`;
  return { id, title: '', created: now, updated: now, model: config.model, usage: {}, messages: [] };
}

/** One JSON file per chat in agent/.sessions (AGENT_SESSION_STORE=files: tests, or no Mongo). */
export function fileStore(dir) {
  const file = (id) => path.join(dir, `${checkId(id)}.json`);
  return {
    async load(id) {
      try {
        return JSON.parse(await fs.readFile(file(id), 'utf8'));
      } catch (e) {
        if (e.code === 'ENOENT') throw notFound();
        throw e;
      }
    },
    /** Written to a temp file first so a full disk can't leave a half-written session. */
    async save(session) {
      await fs.mkdir(dir, { recursive: true });
      const target = file(session.id);
      await fs.writeFile(`${target}.tmp`, stored(session));
      await fs.rename(`${target}.tmp`, target);
    },
    async delete(id) {
      await fs.rm(file(id), { force: true });
    },
    async list() {
      let names = [];
      try {
        names = await fs.readdir(dir);
      } catch {
        return [];
      }
      const out = [];
      for (const name of names.filter((n) => n.endsWith('.json'))) {
        try {
          out.push(summary(JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'))));
        } catch { /* skip unreadable */ }
      }
      return out;
    },
  };
}

/**
 * Chats in the lab's Mongo: `agent_sessions` holds what the chat list shows, and the
 * whole chat is a GridFS file (bucket `agent_session_bodies`), since tool results with
 * images take a long chat past Mongo's 16 MB document limit.
 */
export function mongoStore(db) {
  const meta = db.collection('agent_sessions');
  return (async () => {
    const { GridFSBucket } = await import('mongodb');
    const bucket = new GridFSBucket(db, { bucketName: 'agent_session_bodies' });
    await meta.createIndex({ updated: -1 });

    const removeFiles = async (id, keep) => {
      for (const f of await bucket.find({ filename: id }).toArray()) {
        if (!keep || !f._id.equals(keep)) await bucket.delete(f._id).catch(() => {});
      }
    };
    return {
      async load(id) {
        const m = await meta.findOne({ _id: checkId(id) });
        if (!m) throw notFound();
        const chunks = [];
        for await (const c of bucket.openDownloadStream(m.file_id)) chunks.push(c);
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
      },
      /** The new body is written before the list entry points at it, then older bodies go. */
      async save(session) {
        const id = checkId(session.id);
        const body = Buffer.from(stored(session));
        const up = bucket.openUploadStream(id);
        await new Promise((resolve, reject) => {
          up.once('finish', resolve).once('error', reject);
          up.end(body);
        });
        await meta.updateOne({ _id: id }, {
          $set: { ...summary(session), archived: !!session.archived, file_id: up.id, bytes: body.length },
        }, { upsert: true });
        await removeFiles(id, up.id);
      },
      async delete(id) {
        await meta.deleteOne({ _id: checkId(id) });
        await removeFiles(id);
      },
      async list() {
        const rows = await meta.find({}, { projection: { file_id: 0, bytes: 0 } }).sort({ updated: -1 }).toArray();
        return rows.map(summary);
      },
      has: async (id) => !!(await meta.findOne({ _id: id }, { projection: { _id: 1 } })),
    };
  })();
}

/** Moves chats saved as files before the Mongo store into it, once: each file goes to imported/ after. */
export async function importFiles(store, dir) {
  let names;
  try {
    names = (await fs.readdir(dir)).filter((n) => n.endsWith('.json'));
  } catch {
    return 0;
  }
  if (!names.length) return 0;
  const done = path.join(dir, 'imported');
  await fs.mkdir(done, { recursive: true });
  let count = 0;
  for (const name of names) {
    const src = path.join(dir, name);
    try {
      const session = JSON.parse(await fs.readFile(src, 'utf8'));
      if (!ID_RE.test(session.id || '')) continue;
      if (!(await store.has(session.id))) {
        await store.save({ ...session, updated: session.updated || session.created });
        count++;
      }
      await fs.rename(src, path.join(done, name));
    } catch (e) {
      console.warn(`could not import chat ${name}: ${e.message}`);
    }
  }
  return count;
}

let storePromise = null;

async function openStore() {
  if (config.sessionStore === 'files') return fileStore(config.sessionsDir);
  const { MongoClient } = await import('mongodb');
  const client = new MongoClient(config.mongoUrl, { directConnection: true, serverSelectionTimeoutMS: 10000 });
  await client.connect();
  const store = await mongoStore(client.db(config.databaseName));
  const imported = await importFiles(store, config.sessionsDir);
  if (imported) console.log(`Imported ${imported} chat(s) from ${config.sessionsDir} into Mongo; the files are in imported/`);
  return store;
}

/** The store, connected on first use; a failed connect is retried on the next call. */
function store() {
  if (!storePromise) {
    storePromise = openStore().catch((e) => {
      storePromise = null;
      throw Object.assign(new Error(`chat storage (Mongo) is unavailable: ${e.message}`), { status: 503 });
    });
  }
  return storePromise;
}

export const loadSession = async (id) => (await store()).load(id);

export async function saveSession(session) {
  session.updated = new Date().toISOString();
  await (await store()).save(session);
}

export const deleteSession = async (id) => (await store()).delete(id);

export async function listSessions() {
  const rows = await (await store()).list();
  return rows.sort((a, b) => (a.updated < b.updated ? 1 : -1));
}

/** Connects (and imports old files) at startup, so the first page load doesn't wait. */
export const openSessions = () => store();
