import { config } from './config.js';

/**
 * Direct engines for providers with an OpenAI-style chat completions API:
 * OpenAI, xAI and Google (through its OpenAI-compatible endpoint). The chat
 * history stays in the Anthropic block format; it's converted per request,
 * and replies come back as Anthropic blocks, so a chat can switch engines.
 */
export const PROVIDERS = {
  openai: { label: 'OpenAI', base: 'https://api.openai.com/v1', key: () => config.openaiKey },
  xai: { label: 'xAI', base: 'https://api.x.ai/v1', key: () => config.xaiKey },
  google: { label: 'Google', base: 'https://generativelanguage.googleapis.com/v1beta/openai', key: () => config.googleKey },
};

const TTL_MS = 10 * 60_000;
const RETRYABLE = new Set([408, 429, 500, 502, 503, 529]);
const EFFORTS = ['low', 'medium', 'high'];
const EFFORT_LABEL = { low: 'Low', medium: 'Medium', high: 'High' };
const cache = {};
export const providerProblems = {};
/** Models that refused reasoning_effort once; later requests leave it out. */
const noEffort = new Set();

const OPENAI_SKIP = /audio|realtime|tts|transcribe|whisper|image|dall-e|embedding|moderation|search|instruct|codex|-pro\b|deep-research|computer-use|babbage|davinci|gpt-3\.5|^gpt-4(?!\.|o)|-\d{4}-\d{2}-\d{2}$/;
const GOOGLE_SKIP = /tts|image|banana|lyria|transcribe|computer-use|antigravity|deep-research|robotics|omni|embedding|aqa|customtools|-latest$/;
const XAI_SKIP = /image|imagine|video/;

/** The effort picker for a direct model that reasons, or none. */
export const effortOption = (reasoning) => (reasoning
  ? [{ id: 'effort', label: 'Effort', kind: 'select', values: EFFORTS.map((e) => ({ value: e, label: EFFORT_LABEL[e] })), default: 'medium' }]
  : []);

// images and context stay null when the provider's list doesn't say; the model catalog fills them in.
const model = (api, { id, name, context = null, reasoning = false, images = null }) => ({
  id, name, provider: PROVIDERS[api].label, engine: 'openai', api,
  context, maxOutput: null, thinking: null, efforts: [], web: false, images, options: effortOption(reasoning),
});

/** The human part of a provider's error body (each nests it differently). */
function errorMessage(text) {
  try {
    const j = JSON.parse(text);
    const e = (Array.isArray(j) ? j[0] : j) ?? {};
    const m = e.error?.message ?? (typeof e.error === 'string' ? e.error : null) ?? e.message;
    if (m) return String(m).slice(0, 500);
  } catch { /* not JSON */ }
  return text.slice(0, 500);
}

async function getJson(url, headers) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${res.status} ${errorMessage(await res.text())}`);
  return res.json();
}

const LISTERS = {
  async openai(key) {
    const { data } = await getJson(`${PROVIDERS.openai.base}/models`, { authorization: `Bearer ${key}` });
    return data
      .filter((m) => /^(gpt-|o\d|chatgpt-)/.test(m.id) && !OPENAI_SKIP.test(m.id))
      .sort((a, b) => b.created - a.created)
      .map((m) => model('openai', { id: m.id, name: m.id.replace(/^gpt-/, 'GPT-'), reasoning: /^(o\d|gpt-5)/.test(m.id) }));
  },
  async xai(key) {
    const { models } = await getJson(`${PROVIDERS.xai.base}/language-models`, { authorization: `Bearer ${key}` });
    return models
      .filter((m) => !XAI_SKIP.test(m.id) && (m.output_modalities ?? ['text']).includes('text'))
      .sort((a, b) => (b.created ?? 0) - (a.created ?? 0))
      .map((m) => model('xai', {
        id: m.id,
        name: m.id.replace(/^grok-/, 'Grok ').replace(/-/g, ' '),
        images: (m.input_modalities ?? ['text']).includes('image'),
      }));
  },
  async google(key) {
    const { models } = await getJson(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=${encodeURIComponent(key)}`, {});
    return models
      .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
      .map((m) => ({ ...m, id: m.name.replace(/^models\//, '') }))
      .filter((m) => /^(gemini|gemma)/.test(m.id) && !GOOGLE_SKIP.test(m.id))
      .reverse()
      .map((m) => model('google', { id: m.id, name: m.displayName || m.id, context: m.inputTokenLimit ?? null, reasoning: Boolean(m.thinking) }));
  },
};

/** Every chat model from the providers that have a key, cached per provider for ten minutes. */
export async function providerModels() {
  const lists = await Promise.all(Object.keys(PROVIDERS).map(async (api) => {
    const key = PROVIDERS[api].key();
    if (!key) return [];
    const hit = cache[api];
    if (hit && Date.now() - hit.at < TTL_MS) return hit.models;
    try {
      const models = await LISTERS[api](key);
      cache[api] = { at: Date.now(), models };
      delete providerProblems[api];
      return models;
    } catch (e) {
      providerProblems[api] = e.message.split('\n')[0].slice(0, 200);
      return hit?.models ?? [];
    }
  }));
  return lists.flat();
}

/** JSON Schema with the keywords Gemini's endpoint rejects removed. */
export function cleanSchema(schema) {
  if (Array.isArray(schema)) return schema.map(cleanSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (['$schema', 'additionalProperties', 'default', 'examples', 'title', 'patternProperties', 'const', '$ref', '$defs'].includes(k)) continue;
    out[k] = k === 'properties' ? Object.fromEntries(Object.entries(v).map(([p, s]) => [p, cleanSchema(s)])) : cleanSchema(v);
  }
  return out;
}

/** MCP tool listings as chat-completions function tools. */
export function toChatTools(tools, api) {
  return tools.map((t) => {
    const { $schema, ...schema } = t.inputSchema || {};
    const parameters = { type: 'object', properties: {}, ...schema };
    return {
      type: 'function',
      function: {
        name: t.name,
        description: [t.title, t.description].filter(Boolean).join(': ').slice(0, 4000),
        parameters: api === 'google' ? cleanSchema(parameters) : parameters,
      },
    };
  });
}

const resultText = (c) => (typeof c === 'string' ? c : c.filter((p) => p.type === 'text').map((p) => p.text).join('\n'));
const dataUrl = (src) => `data:${src.media_type};base64,${src.data}`;

/**
 * The stored Anthropic-format history as chat-completions messages: tool
 * results become `tool` messages (their images follow in a user message),
 * thinking and Anthropic-only server tool blocks are dropped.
 */
export function toChatMessages(system, messages, callMeta = {}) {
  const out = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'assistant') {
      const text = m.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
      const calls = m.content.filter((b) => b.type === 'tool_use').map((b) => ({
        id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
        ...(callMeta[b.id] ? { extra_content: callMeta[b.id] } : {}),
      }));
      if (text || calls.length) out.push({ role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    const parts = [];
    const pictures = [];
    for (const b of m.content) {
      if (b.type === 'tool_result') {
        out.push({ role: 'tool', tool_call_id: b.tool_use_id, content: resultText(b.content) || (b.is_error ? 'Error.' : '(no output)') });
        if (Array.isArray(b.content)) for (const p of b.content) if (p.type === 'image') pictures.push({ type: 'image_url', image_url: { url: dataUrl(p.source) } });
      } else if (b.type === 'text') parts.push({ type: 'text', text: b.text });
      else if (b.type === 'image') parts.push({ type: 'image_url', image_url: { url: dataUrl(b.source) } });
    }
    if (pictures.length) out.push({ role: 'user', content: [{ type: 'text', text: 'Images returned by the tool calls above:' }, ...pictures] });
    if (parts.length) out.push({ role: 'user', content: parts.every((p) => p.type === 'text') ? parts.map((p) => p.text).join('\n\n') : parts });
  }
  return out;
}

/** A provider's tool-call id in the form the Anthropic API accepts too. */
const safeId = (id, i) => (id && /^[a-zA-Z0-9_-]+$/.test(id) ? id : `call_${String(id || '').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(-40)}_${Date.now().toString(36)}${i}`);

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason ?? new Error('aborted')); }, { once: true });
});

async function post(api, body, signal) {
  const p = PROVIDERS[api];
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${p.base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${p.key()}` },
      body: JSON.stringify(body),
      signal,
    });
    if (res.ok) return res;
    const text = await res.text();
    if (RETRYABLE.has(res.status) && attempt < 3) {
      await sleep(Math.min(Number(res.headers.get('retry-after')) * 1000 || 2000 * 2 ** attempt, 30_000), signal);
      continue;
    }
    const message = errorMessage(text);
    throw Object.assign(new Error(`${p.label} API ${res.status}: ${message}`), { status: res.status, body: message });
  }
}

/**
 * One streamed chat-completions call. Resolves like the Anthropic streamer:
 * `content` as Anthropic blocks, `stop_reason` (tool_use, max_tokens or
 * end_turn) and `usage` with Anthropic field names, plus `callMeta`: provider
 * data a tool call must carry when it's sent back (Gemini's thought signatures).
 */
export async function streamChat({ api, model: id, system, messages, tools, effort, callMeta, signal, onText, onThinking }) {
  const body = {
    model: id,
    messages: toChatMessages(system, messages, callMeta),
    stream: true,
    stream_options: { include_usage: true },
    ...(tools?.length ? { tools: toChatTools(tools, api) } : {}),
  };
  const key = `${api}:${id}`;
  let res;
  if (effort && !noEffort.has(key)) {
    try {
      res = await post(api, { ...body, reasoning_effort: effort }, signal);
    } catch (e) {
      if (e.status !== 400 || !/reasoning/i.test(e.body || '')) throw e;
      noEffort.add(key);
    }
  }
  res ??= await post(api, body, signal);

  let text = '';
  const calls = [];
  let finish = null;
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let cut;
    while ((cut = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, cut).trim();
      buf = buf.slice(cut + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;
      const ev = JSON.parse(data);
      if (ev.error) throw new Error(`${PROVIDERS[api].label} stream error: ${ev.error.message || JSON.stringify(ev.error)}`);
      if (ev.usage) {
        const cached = ev.usage.prompt_tokens_details?.cached_tokens || 0;
        usage.input_tokens = (ev.usage.prompt_tokens || 0) - cached;
        usage.cache_read_input_tokens = cached;
        usage.output_tokens = Math.max(ev.usage.completion_tokens || 0, (ev.usage.total_tokens || 0) - (ev.usage.prompt_tokens || 0));
      }
      for (const choice of ev.choices ?? []) {
        const d = choice.delta ?? {};
        const thought = d.reasoning_content ?? d.reasoning;
        if (typeof thought === 'string' && thought) onThinking?.(thought);
        if (typeof d.content === 'string' && d.content) {
          text += d.content;
          onText?.(d.content);
        }
        for (const [n, tc] of (d.tool_calls ?? []).entries()) {
          const i = tc.index ?? calls.length + n;
          const c = (calls[i] ||= { id: '', name: '', args: '', extra: null });
          if (tc.id) c.id = tc.id;
          if (tc.function?.name) c.name += tc.function.name;
          if (tc.function?.arguments) c.args += tc.function.arguments;
          if (tc.extra_content) c.extra = tc.extra_content;
        }
        if (choice.finish_reason) finish = choice.finish_reason;
      }
    }
  }

  const content = text ? [{ type: 'text', text }] : [];
  const meta = {};
  calls.filter(Boolean).forEach((c, i) => {
    let input = {};
    try {
      input = c.args ? JSON.parse(c.args) : {};
    } catch { input = { _unparsed: c.args }; }
    const toolId = safeId(c.id, i);
    if (c.extra) meta[toolId] = c.extra;
    content.push({ type: 'tool_use', id: toolId, name: c.name, input });
  });
  const stop = content.some((b) => b.type === 'tool_use') ? 'tool_use' : finish === 'length' ? 'max_tokens' : 'end_turn';
  return { content, stop_reason: stop, usage, callMeta: meta };
}
