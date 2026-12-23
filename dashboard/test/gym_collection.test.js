const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { loadCatalog, mergeCollection, groupCollection, filterCollection } = require('../build/api/gym_collection');

const catalogFile = path.resolve(__dirname, '../../skills/import-gym/catalog.json');

test('catalog lists task groups and described gyms', () => {
  const catalog = loadCatalog(catalogFile);
  assert.ok(catalog.tasks.length >= 8);
  assert.ok(catalog.tasks.some((t) => t.id === 'drive'));
  assert.ok(catalog.tasks.some((t) => t.id === 'parkour'));
  assert.ok(catalog.gyms.length >= 10);
  catalog.gyms.forEach((g) => {
    assert.ok(g.environment, g.id + ' needs an environment description');
    assert.ok(g.objective, g.id + ' needs a task description');
    assert.ok(catalog.tasks.some((t) => t.id === g.task), g.id + ' task must be a catalog group');
  });
});

test('merge overlays catalog copy onto registered gyms and keeps listed gyms', () => {
  const catalog = loadCatalog(catalogFile);
  const registered = [
    {
      _id: 'car-w',
      name: 'W-course v1',
      robot: 'roboracer',
      description: 'A w shaped course for medium difficulty driving',
    },
    {
      _id: 'go1:Mjlab-Velocity-Flat-Unitree-Go1',
      name: 'Unitree Go1 · Velocity · flat',
      robot: 'go1',
      task_id: 'Mjlab-Velocity-Flat-Unitree-Go1',
      skill: 'Velocity',
      terrain: 'flat',
      description: 'mjlab task Mjlab-Velocity-Flat-Unitree-Go1',
    },
  ];
  const merged = mergeCollection(catalog, registered);
  const w = merged.find((g) => g.gym_id === 'car-w');
  assert.ok(w);
  assert.strictEqual(w.task, 'drive');
  assert.strictEqual(w.status, 'runnable');
  assert.match(w.environment, /w shaped course/i);
  assert.ok(w.objective);

  const go1 = merged.find((g) => g.gym_id === 'go1:Mjlab-Velocity-Flat-Unitree-Go1');
  assert.ok(go1);
  assert.strictEqual(go1.task, 'velocity');
  assert.notStrictEqual(go1.environment, 'mjlab task Mjlab-Velocity-Flat-Unitree-Go1');
  assert.match(go1.objective, /speed|command|yaw/i);

  const listed = merged.find((g) => g.catalog_id === 'catalog:automata-parkour');
  assert.ok(listed);
  assert.strictEqual(listed.status, 'listed');
  assert.strictEqual(listed.task, 'parkour');
});

test('HumanoidBench stairs keeps four preview images', () => {
  const catalog = loadCatalog(catalogFile);
  const stairs = catalog.gyms.find((g) => g.id === 'catalog:humanoidbench-stairs');
  assert.ok(stairs);
  assert.deepStrictEqual(stairs.images, [
    'humanoidbench-stairs/start.png',
    'humanoidbench-stairs/lane.png',
    'humanoidbench-stairs/climb.png',
    'humanoidbench-stairs/top.png',
  ]);
  const imageRoot = path.resolve(__dirname, '../../skills/import-gym/images');
  stairs.images.forEach((rel) => {
    assert.ok(fs.existsSync(path.join(imageRoot, rel)), rel);
  });
  const listed = mergeCollection(catalog, []).find((g) => g.catalog_id === 'catalog:humanoidbench-stairs');
  assert.ok(listed);
  assert.strictEqual(listed.images.length, 4);
  assert.match(listed.images[0], /\/api\/v1\/gym-collection\/image\?path=/);

  const runnable = mergeCollection(catalog, [{
    _id: 'g1:Mjlab-Stairs-Flat-Unitree-G1',
    name: 'Unitree G1 · Stairs · rough',
    robot: 'g1',
    task_id: 'Mjlab-Stairs-Flat-Unitree-G1',
    skill: 'Stairs',
    terrain: 'rough',
    description: 'mjlab task Mjlab-Stairs-Flat-Unitree-G1',
  }]).find((g) => g.gym_id === 'g1:Mjlab-Stairs-Flat-Unitree-G1');
  assert.ok(runnable);
  assert.strictEqual(runnable.name, 'HumanoidBench stairs');
  assert.strictEqual(runnable.status, 'runnable');
  assert.strictEqual(runnable.task, 'parkour');
  assert.strictEqual(runnable.catalog_id, 'catalog:humanoidbench-stairs');
  assert.strictEqual(runnable.images.length, 4);
  assert.match(runnable.environment, /pyramid stair/i);
});

test('safe image paths stay inside the catalog image folder', () => {
  const { safeImagePath } = require('../build/api/gym_collection');
  const skills = path.resolve(__dirname, '../../skills');
  assert.ok(safeImagePath('humanoidbench-stairs/start.png', skills));
  assert.strictEqual(safeImagePath('../catalog.json', skills), null);
  assert.strictEqual(safeImagePath('humanoidbench-stairs/../../catalog.json', skills), null);
  assert.strictEqual(safeImagePath('humanoidbench-stairs/start.exe', skills), null);
});

test('groups split by task and filters keep robot and status', () => {
  const catalog = loadCatalog(catalogFile);
  const merged = mergeCollection(catalog, [
    { _id: 'car-w', name: 'wCourse demo', robot: 'roboracer', description: '' },
  ]);
  const groups = groupCollection(catalog, merged);
  assert.ok(groups.some((g) => g.id === 'drive' && g.gyms.some((x) => x.gym_id === 'car-w')));
  assert.ok(groups.some((g) => g.id === 'parkour'));
  const driveOnly = filterCollection(merged, { task: 'drive', status: 'runnable', robot: 'roboracer' });
  assert.ok(driveOnly.every((g) => g.task === 'drive' && g.status === 'runnable' && g.robots.indexOf('roboracer') !== -1));
  assert.ok(fs.existsSync(catalogFile));
});

test('a card shows its pinned cover, else its first still', () => {
  const { coverFor } = require('../build/api/gym_collection');
  const gym = { images: ['/a.png', '/b.png'] };
  assert.deepEqual(coverFor(gym, null), { kind: 'image', url: '/a.png', gif_url: null, run_id: null, iteration: null, pinned: false });
  assert.equal(coverFor(gym, { kind: 'image', url: '/b.png' }).url, '/b.png');
  assert.equal(coverFor(gym, { kind: 'image', url: '/b.png' }).pinned, true);
  // A pinned still the catalog no longer lists falls back to the first one.
  assert.equal(coverFor(gym, { kind: 'image', url: '/gone.png' }).url, '/a.png');
  const clip = coverFor({ images: [] }, { kind: 'clip', url: '/v.mp4', gif_url: '/v.gif', run_id: 'r1', iteration: 300 });
  assert.deepEqual(clip, { kind: 'clip', url: '/v.mp4', gif_url: '/v.gif', run_id: 'r1', iteration: 300, pinned: true });
  assert.equal(coverFor({ images: [] }, null), null);
});
