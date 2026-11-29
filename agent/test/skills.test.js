import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { skillLines } from '../src/agent.js';

test('skills are listed from their SKILL.md front matter', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-'));
  fs.mkdirSync(path.join(dir, 'b-skill'));
  fs.writeFileSync(path.join(dir, 'b-skill', 'SKILL.md'), '---\nname: b-skill\ndescription: Does B. Use when B.\n---\n\n# B\n');
  fs.mkdirSync(path.join(dir, 'a-notes'));
  fs.writeFileSync(path.join(dir, 'README.md'), '# not a skill');
  assert.deepEqual(skillLines(dir), ['- **b-skill** (skills/b-skill/SKILL.md): Does B. Use when B.']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the repo's import-robot skill is listed", () => {
  assert.ok(skillLines().some((l) => l.startsWith('- **import-robot** (skills/import-robot/SKILL.md): Adds a new mjlab robot')));
});
