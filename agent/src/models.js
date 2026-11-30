import { catalog, lookup, looseId } from './catalog.js';
import { config } from './config.js';
import { cursorCatalog } from './cursor.js';
import { effortOption, providerModels } from './openai.js';

const TTL_MS = 10 * 60_000;
/** What the context meter assumes for a Cursor model whose catalog entry doesn't give its context size. */
const UNKNOWN_CONTEXT = 200_000;
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_LABEL = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };
const PROVIDERS = [
  [/^claude/, 'Anthropic'], [/^gpt|^o\d|^chatgpt/, 'OpenAI'], [/^gemini|^gemma/, 'Google'], [/^grok/, 'xAI'], [/^composer/, 'Cursor'],
  [/^kimi/, 'Moonshot'], [/^glm/, 'Z.ai'], [/^deepseek/, 'DeepSeek'], [/^muse/, 'Meta'],
];
let cache = null;
let fetchedAt = 0;

const fallback = (id) => ({ id, name: id, context: 200_000, maxOutput: 32_000, thinking: null, efforts: [], web: false, images: true });

/** The maker a model is grouped under in the picker. */
export const providerOf = (id) => PROVIDERS.find(([re]) => re.test(id))?.[1] ?? (id === 'default' ? 'Auto' : 'Other');

/** One /v1/models entry as what the panel and the request builder need. */
export function describe(m) {
  const c = m.capabilities || {};
  const types = c.thinking?.types || {};
  return {
    id: m.id,
    name: m.display_name || m.id,
    context: m.max_input_tokens || 200_000,
    maxOutput: m.max_tokens || 32_000,
    thinking: types.adaptive?.supported ? 'adaptive' : types.enabled?.supported ? 'enabled' : null,
    efforts: c.effort?.supported ? EFFORTS.filter((e) => c.effort[e]?.supported) : [],
    web: Boolean(c.server_tools?.web_search?.supported),
    images: c.image_input ? Boolean(c.image_input.supported) : true,
  };
}

/** A model the bridge runs on the Anthropic API, with its effort levels as the one option. */
export function fromAnthropic(info) {
  const options = info.efforts.length
    ? [{
      id: 'effort', label: 'Effort', kind: 'select',
      values: info.efforts.map((e) => ({ value: e, label: EFFORT_LABEL[e] ?? e })),
      default: info.efforts.includes('medium') ? 'medium' : info.efforts.at(-1),
    }]
    : [];
  return { ...info, engine: 'anthropic', provider: providerOf(info.id), options };
}

const tokens = (v) => {
  const m = /^(\d+(?:\.\d+)?)([km])$/i.exec(v || '');
  return m ? Math.round(Number(m[1]) * (m[2].toLowerCase() === 'm' ? 1_000_000 : 1_000)) : null;
};

/** The catalog's default variant, or when that needs Max Mode, the non-Max variant sharing the most settings with it. */
function defaultVariant(variants) {
  const preset = variants.find((v) => v.isDefault) ?? variants[0];
  if (!preset?.isMaxMode) return preset;
  const shared = (v) => v.params.filter((p) => preset.params.some((q) => q.id === p.id && q.value === p.value)).length;
  return variants.filter((v) => !v.isMaxMode).reduce((best, v) => (!best || shared(v) > shared(best) ? v : best), null) ?? preset;
}

/**
 * A Cursor catalog entry as a picker model: each parameter becomes an option
 * (true/false ones as toggles), defaulting to the catalog's default variant
 * unless that needs Max Mode; a value is marked `max` when every variant using
 * it needs Max Mode.
 */
export function fromCursor(m) {
  const variants = m.variants ?? [];
  const preset = defaultVariant(variants);
  const options = (m.parameters ?? []).map((p) => {
    const values = p.values.map((v) => {
      const using = variants.filter((x) => x.params.some((q) => q.id === p.id && q.value === v.value));
      return { value: v.value, label: v.displayName ?? v.value, ...(using.length && using.every((x) => x.isMaxMode) ? { max: true } : {}) };
    });
    const toggle = values.length === 2 && values.every((v) => v.value === 'true' || v.value === 'false');
    return {
      id: p.id,
      label: p.displayName ?? p.id,
      kind: toggle ? 'toggle' : 'select',
      values,
      default: preset?.params.find((q) => q.id === p.id)?.value ?? values[0]?.value,
    };
  });
  const ctx = options.find((o) => o.id === 'context');
  return {
    id: m.id,
    name: m.displayName || m.id,
    description: m.description,
    provider: providerOf(m.id),
    engine: 'cursor',
    context: tokens(ctx?.default),
    maxOutput: null,
    thinking: null,
    efforts: [],
    web: true,
    images: true,
    options,
  };
}

async function anthropicModels() {
  if (!config.anthropicKey) return [];
  const res = await fetch('https://api.anthropic.com/v1/models?limit=100', {
    headers: { 'x-api-key': config.anthropicKey, 'anthropic-version': '2023-06-01' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`models ${res.status}`);
  const { data } = await res.json();
  return data.filter((m) => (m.lifecycle ?? 'active') === 'active').map(describe);
}

/**
 * A direct model with the gaps in its provider's listing filled from the catalog:
 * context and output limits, image input, and (for OpenAI, whose list says
 * nothing) whether it reasons. What the provider itself reports wins.
 */
export function enrich(m, entry) {
  if (!entry) return { ...m, images: m.images ?? true };
  const out = {
    ...m,
    context: m.context ?? entry.context,
    maxOutput: m.maxOutput ?? entry.maxOutput,
    images: m.images ?? entry.images ?? true,
  };
  if (m.engine === 'openai' && m.api === 'openai' && entry.reasoning != null) out.options = effortOption(entry.reasoning);
  return out;
}

let lastClaude = [];

/**
 * Every model the picker offers, cached for ten minutes. The providers' own
 * lists decide what's offered and those models run on their keys (Anthropic,
 * OpenAI, Google, xAI), with details from the model catalog; a model the
 * catalog says can't call tools is left out, since the chat runs on tools.
 * Cursor is the last resort: its models are added only when no direct key
 * offers them, and only those run through @cursor/sdk.
 */
export async function listModels() {
  if (cache && Date.now() - fetchedAt < TTL_MS) return cache;
  const [claude, others, known] = await Promise.all([
    anthropicModels().then((l) => (lastClaude = l)).catch(() => lastClaude),
    providerModels(),
    catalog(),
  ]);
  const direct = [...claude.map(fromAnthropic), ...others]
    .map((m) => enrich(m, lookup(known, m.engine === 'anthropic' ? 'anthropic' : m.api, m.id)))
    .filter((m) => lookup(known, m.engine === 'anthropic' ? 'anthropic' : m.api, m.id)?.tools !== false);
  const taken = new Set(direct.map((m) => looseId(m.id)));
  const viaCursor = (await cursorCatalog()).filter((m) => !taken.has(looseId(m.id))).map(fromCursor);
  const list = [...direct, ...viaCursor];
  if (!list.length) return cache ?? (config.anthropicKey ? [fromAnthropic(fallback(config.model))] : []);
  cache = list;
  fetchedAt = Date.now();
  return cache;
}

/** The model to use when a chat hasn't picked one: AGENT_MODEL if offered, else the first direct model, else Cursor's Auto. */
export async function defaultModel() {
  const list = await listModels();
  return (list.find((m) => m.id === config.model) ?? list.find((m) => m.engine !== 'cursor') ?? list.find((m) => m.id === 'default') ?? list[0])?.id ?? config.model;
}

/** `id` if it's still offered (or nothing is listed to check against), else the default: a chat whose model went away keeps working. */
export async function resolveModel(id) {
  const list = await listModels();
  return id && (!list.length || list.some((m) => m.id === id)) ? id : defaultModel();
}

export async function modelInfo(id) {
  return (await listModels()).find((m) => m.id === id) ?? fromAnthropic(fallback(id));
}

/** The chosen option values for a Cursor model, falling back to its defaults, as an SDK model selection. */
export function cursorSelection(info, chosen = {}) {
  const params = info.options.map((o) => ({
    id: o.id,
    value: o.values.some((v) => v.value === chosen[o.id]) ? chosen[o.id] : o.default,
  })).filter((p) => p.value != null);
  const ctx = tokens(params.find((p) => p.id === 'context')?.value);
  return { selection: { id: info.id, ...(params.length ? { params } : {}) }, context: ctx ?? info.context ?? UNKNOWN_CONTEXT };
}

const OUTPUT_TOKENS = { low: 8_000, medium: 16_000, high: 32_000, xhigh: 48_000, max: 64_000 };

/** max_tokens, thinking and output_config for one request at the chosen effort (or the nearest the model offers). */
export function requestParams(info, effort) {
  const e = info.efforts.includes(effort) ? effort : info.efforts.includes('medium') ? 'medium' : info.efforts.at(-1);
  const maxTokens = Math.min(info.maxOutput, Math.max(config.maxTokens, OUTPUT_TOKENS[e] ?? 16_000));
  const thinking = info.thinking === 'adaptive'
    ? { type: 'adaptive', display: 'summarized' }
    : info.thinking === 'enabled' ? { type: 'enabled', budget_tokens: Math.max(1024, Math.floor(maxTokens / 2)) } : undefined;
  return { effort: e ?? null, maxTokens, thinking, outputConfig: e ? { effort: e } : undefined };
}
