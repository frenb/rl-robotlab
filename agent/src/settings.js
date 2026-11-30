import fs from 'node:fs';
import { config } from './config.js';

const MAX_INSTRUCTIONS = 20_000;

/** The user's standing settings: custom instructions added to every chat's system prompt. */
export function loadSettings() {
  try {
    const s = JSON.parse(fs.readFileSync(config.settingsFile, 'utf8'));
    return { instructions: typeof s.instructions === 'string' ? s.instructions : '' };
  } catch {
    return { instructions: '' };
  }
}

export function saveSettings({ instructions }) {
  if (typeof instructions !== 'string') throw Object.assign(new Error('instructions must be text'), { status: 400 });
  if (instructions.length > MAX_INSTRUCTIONS) throw Object.assign(new Error(`instructions are limited to ${MAX_INSTRUCTIONS} characters`), { status: 413 });
  const s = { instructions: instructions.trim() };
  fs.writeFileSync(`${config.settingsFile}.tmp`, JSON.stringify(s, null, 2));
  fs.renameSync(`${config.settingsFile}.tmp`, config.settingsFile);
  return s;
}
