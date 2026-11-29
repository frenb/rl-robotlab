import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { designPlugin } from '../src/tools/designs.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'designs-'));
const plugin = (dir, listing) => {
  fs.mkdirSync(path.join(root, 'rl_agent', dir), { recursive: true });
  fs.writeFileSync(path.join(root, 'rl_agent', dir, 'reward_design.py'), '');
  fs.writeFileSync(path.join(root, 'rl_agent', dir, 'list_tasks.py'), listing);
};
plugin('dog', 'import reward_design\nREGISTER_MODULES = ("dog.tasks", "dog.extra")\n');
plugin('openbeni', 'import mjlab.tasks  # noqa: F401\nimport beni_rl  # noqa: F401 - registers Beni-* tasks\n');
plugin('duck', 'import mjlab.tasks  # noqa: F401 - registers mjlab\'s and the fork\'s tasks\n');
plugin('go1', 'from mjlab_core.task_listing import print_listing\nREGISTER_MODULES = ()\n');

assert.deepEqual(designPlugin('dog', root), { dir: 'dog', register: ['dog.tasks', 'dog.extra'], image: 'beni_trainer' });
assert.deepEqual(designPlugin('openbeni', root).register, ['beni_rl']);
assert.deepEqual(designPlugin('microduck', root), { dir: 'duck', register: ['mjlab.tasks'], image: 'duck_trainer' });
assert.deepEqual(designPlugin('go1', root).register, []);
assert.throws(() => designPlugin('cat', root), /no reward_design\.py/);
fs.rmSync(root, { recursive: true, force: true });
console.log('design plugin: ok');
