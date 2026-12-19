import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileStore, importFiles, newSession } from '../src/sessions.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-'));

test('a saved chat comes back without the sign-in token', async () => {
  const store = fileStore(tmp());
  const s = { ...newSession(), title: 'hi', labToken: 'secret', messages: [{ role: 'user', content: 'x' }] };
  await store.save(s);
  const back = await store.load(s.id);
  assert.equal(back.title, 'hi');
  assert.equal(back.labToken, undefined);
  assert.deepEqual((await store.list()).map((r) => r.id), [s.id]);
  await store.delete(s.id);
  await assert.rejects(store.load(s.id), (e) => e.status === 404);
  await assert.rejects(store.load('../etc'), (e) => e.status === 400);
});

test('old chat files are imported once and moved aside', async () => {
  const dir = tmp();
  const a = newSession();
  const b = { ...newSession(), id: `${newSession().id}b` };
  fs.writeFileSync(path.join(dir, `${a.id}.json`), JSON.stringify(a));
  fs.writeFileSync(path.join(dir, `${b.id}.json`), JSON.stringify(b));
  const saved = new Map([[b.id, b]]);
  const store = { has: async (id) => saved.has(id), save: async (s) => { saved.set(s.id, s); } };
  assert.equal(await importFiles(store, dir), 1);
  assert.ok(saved.has(a.id));
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.json')), []);
  assert.equal(fs.readdirSync(path.join(dir, 'imported')).length, 2);
  assert.equal(await importFiles(store, dir), 0);
  assert.equal(await importFiles(store, path.join(dir, 'missing')), 0);
});
