import fs from 'node:fs';
import path from 'node:path';
import { AGENT_DIR } from './config.js';

/**
 * Model details the providers' own lists leave out (OpenAI's gives only ids):
 * context and output limits, tool calling, reasoning, image input. From
 * models.dev, which uses the providers' own ids, with OpenRouter for models it
 * doesn't have yet. Refreshed every six hours; the last good copy is kept on
 * disk so an outage or a restart without network never loses it.
 */

const TTL_MS = 6 * 3600_000;
const FILE = path.join(AGENT_DIR, '.model-catalog.json');
const PROVIDERS = ['anthropic', 'openai', 'google', 'xai'];
const OPENROUTER_PREFIX = { anthropic: 'anthropic', openai: 'openai', google: 'google', xai: 'x-ai' };

/** An id with the spelling differences between catalogs evened out: 4.5 vs 4-5, dated and preview suffixes. */
export const looseId = (id) => String(id).toLowerCase()
  .replace(/^models\//, '')
  .replace(/-(preview|latest|exp|\d{8}|\d{4}-\d{2}-\d{2})$/, '')
  .replace(/(\d)[.-](\d)/g, '$1_$2');

const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);

function fromModelsDev(m) {
  const efforts = (m.reasoning_options || []).find((o) => o.type === 'effort')?.values;
  return {
    context: num(m.limit?.context),
    maxOutput: num(m.limit?.output),
    tools: typeof m.tool_call === 'boolean' ? m.tool_call : null,
    reasoning: typeof m.reasoning === 'boolean' ? m.reasoning : null,
    efforts: Array.isArray(efforts) ? efforts : null,
    images: Array.isArray(m.modalities?.input) ? m.modalities.input.includes('image') : null,
  };
}

function fromOpenRouter(m) {
  const params = m.supported_parameters || [];
  return {
    context: num(m.top_provider?.context_length) ?? num(m.context_length),
    maxOutput: num(m.top_provider?.max_completion_tokens),
    tools: params.length ? params.includes('tools') : null,
    reasoning: params.length ? params.includes('reasoning') || params.includes('reasoning_effort') : null,
    efforts: null,
    images: Array.isArray(m.architecture?.input_modalities) ? m.architecture.input_modalities.includes('image') : null,
  };
}

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${url} ${res.status}`);
  return res.json();
}

/** models.dev's api.json and OpenRouter's model list (either may be null) as `{ provider: { looseId: details } }`; models.dev wins. */
export function mergeCatalogs(modelsDev, openRouter) {
  const out = Object.fromEntries(PROVIDERS.map((p) => [p, {}]));
  for (const m of openRouter?.data || []) {
    const [prefix, id] = String(m.id).split('/');
    const p = PROVIDERS.find((x) => OPENROUTER_PREFIX[x] === prefix);
    if (p && id) out[p][looseId(id)] = { ...fromOpenRouter(m), source: 'openrouter' };
  }
  for (const p of PROVIDERS) {
    for (const m of Object.values(modelsDev?.[p]?.models || {})) out[p][looseId(m.id)] = { ...fromModelsDev(m), source: 'models.dev' };
  }
  return out;
}

async function download() {
  const [md, or] = await Promise.allSettled([getJson('https://models.dev/api.json'), getJson('https://openrouter.ai/api/v1/models')]);
  if (md.status === 'rejected' && or.status === 'rejected') throw new Error(`models.dev: ${md.reason.message}; OpenRouter: ${or.reason.message}`);
  return mergeCatalogs(md.value ?? null, or.value ?? null);
}

let state = null;
let refreshing = null;
export let catalogProblem = null;

function loadFile() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    return null;
  }
}

/** The catalog, refreshed when stale; on failure the last good copy (memory, then disk), else empty. */
export async function catalog() {
  state ??= loadFile();
  if (state && Date.now() - state.at < TTL_MS) return state.models;
  refreshing ??= download()
    .then((models) => {
      state = { at: Date.now(), models };
      catalogProblem = null;
      try { fs.writeFileSync(FILE, JSON.stringify(state)); } catch { /* the in-memory copy still works */ }
    })
    .catch((e) => { catalogProblem = e.message.slice(0, 200); })
    .finally(() => { refreshing = null; });
  await refreshing;
  return state?.models ?? {};
}

/** One model's details from the catalog, or null when neither catalog lists it. */
export function lookup(models, provider, id) {
  return models[provider]?.[looseId(id)] ?? null;
}
