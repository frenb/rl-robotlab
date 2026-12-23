import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { skillLines } from '../src/agent.js';
import { REPO_DIR } from '../src/config.js';

test('skills are listed from their SKILL.md front matter', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-'));
  fs.mkdirSync(path.join(dir, 'b-skill'));
  fs.writeFileSync(path.join(dir, 'b-skill', 'SKILL.md'), '---\nname: b-skill\ndescription: Does B. Use when B.\n---\n\n# B\n');
  fs.mkdirSync(path.join(dir, 'a-notes'));
  fs.writeFileSync(path.join(dir, 'README.md'), '# not a skill');
  assert.deepEqual(skillLines(dir), ['- **b-skill** (skills/b-skill/SKILL.md): Does B. Use when B.']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("all repo skills are listed with valid front matter", () => {
  const lines = skillLines();
  assert.ok(lines.some((l) => l.startsWith('- **analytic-gates** (skills/analytic-gates/SKILL.md): Ports Unity Goal-N race gates')));
  assert.ok(lines.some((l) => l.startsWith('- **import-robot** (skills/import-robot/SKILL.md): Adds a new mjlab robot')));
  assert.ok(lines.some((l) => l.startsWith('- **import-gym** (skills/import-gym/SKILL.md): Lists a gym in the lab collection')));
  assert.ok(lines.some((l) => l.startsWith('- **author-task** (skills/author-task/SKILL.md): Writes a first mjlab training task')));
  assert.ok(lines.some((l) => l.startsWith('- **develop-curriculum** (skills/develop-curriculum/SKILL.md): Designs, validates and launches')));
  assert.ok(lines.some((l) => l.startsWith('- **design-reward** (skills/design-reward/SKILL.md): Writes a reward design')));
  assert.ok(lines.some((l) => l.startsWith('- **change-ui** (skills/change-ui/SKILL.md): Plans, implements, builds and verifies')));
  assert.ok(lines.some((l) => l.startsWith('- **create-metric** (skills/create-metric/SKILL.md): Adds a new evaluation metric')));
  assert.ok(lines.some((l) => l.startsWith('- **create-skill** (skills/create-skill/SKILL.md): Creates a new Robot Lab skill')));
  assert.ok(lines.some((l) => l.startsWith('- **deploy-sentis-gym** (skills/deploy-sentis-gym/SKILL.md): Clones a Unity gym scene')));
  assert.ok(lines.some((l) => l.startsWith('- **improve-skill** (skills/improve-skill/SKILL.md): Diagnoses why an existing skill failed')));
});

test('.cursor/rules/skills.mdc stays in sync with skills/*/SKILL.md', () => {
  const mdc = fs.readFileSync(path.join(REPO_DIR, '.cursor', 'rules', 'skills.mdc'), 'utf8');
  const ruleLines = mdc.split(/\r?\n/).filter((l) => l.startsWith('- **'));
  assert.deepEqual(ruleLines, skillLines());
});
