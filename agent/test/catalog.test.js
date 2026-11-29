import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lookup, looseId, mergeCatalogs } from '../src/catalog.js';
import { enrich } from '../src/models.js';

const modelsDev = {
  openai: { models: { 'gpt-5.5': { id: 'gpt-5.5', tool_call: true, reasoning: true, limit: { context: 400000, output: 128000 }, modalities: { input: ['text', 'image'] } } } },
  anthropic: { models: { 'claude-opus-5-5': { id: 'claude-opus-5-5', tool_call: true, limit: { context: 1000000, output: 128000 } } } },
};
const openRouter = {
  data: [
    { id: 'openai/gpt-5.5', context_length: 1, supported_parameters: ['tools'] },
    { id: 'openai/gpt-9-chat', context_length: 128000, supported_parameters: ['temperature'], architecture: { input_modalities: ['text'] } },
    { id: 'x-ai/grok-5', top_provider: { context_length: 2000000, max_completion_tokens: 30000 }, supported_parameters: ['tools', 'reasoning'] },
    { id: 'meta-llama/llama-5', context_length: 1 },
  ],
};

test('ids match across spellings: dots and dashes, dated and preview suffixes', () => {
  assert.equal(looseId('claude-opus-5.5'), looseId('claude-opus-5-5'));
  assert.equal(looseId('models/gemini-3.1-pro-preview'), looseId('gemini-3.1-pro'));
  assert.equal(looseId('claude-sonnet-4-5-20250929'), looseId('claude-sonnet-4-5'));
  assert.notEqual(looseId('gpt-5'), looseId('gpt-5.5'));
});

test('models.dev wins over OpenRouter; OpenRouter fills models.dev gaps; other makers are dropped', () => {
  const c = mergeCatalogs(modelsDev, openRouter);
  assert.deepEqual(Object.keys(c), ['anthropic', 'openai', 'google', 'xai']);
  assert.equal(lookup(c, 'openai', 'gpt-5.5').source, 'models.dev');
  assert.equal(lookup(c, 'openai', 'gpt-5.5').context, 400000);
  assert.equal(lookup(c, 'anthropic', 'claude-opus-5.5').maxOutput, 128000);
  assert.deepEqual(lookup(c, 'xai', 'grok-5'), { context: 2000000, maxOutput: 30000, tools: true, reasoning: true, efforts: null, images: null, source: 'openrouter' });
  assert.equal(lookup(c, 'openai', 'gpt-9-chat').tools, false);
  assert.equal(lookup(c, 'openai', 'gpt-404'), null);
  assert.deepEqual(mergeCatalogs(null, null).openai, {});
});

test('the catalog fills what a provider leaves out, and the provider wins where it says', () => {
  const c = mergeCatalogs(modelsDev, openRouter);
  const gpt = { id: 'gpt-5.5', engine: 'openai', api: 'openai', context: null, maxOutput: null, images: null, options: [] };
  const filled = enrich(gpt, lookup(c, 'openai', 'gpt-5.5'));
  assert.deepEqual([filled.context, filled.maxOutput, filled.images], [400000, 128000, true]);
  assert.equal(filled.options[0].id, 'effort');
  const google = { id: 'gemini-x', engine: 'openai', api: 'google', context: 1048576, maxOutput: null, images: false, options: [] };
  assert.deepEqual(enrich(google, { context: 5, maxOutput: 65536, images: true, reasoning: true }), { ...google, maxOutput: 65536 });
  assert.equal(enrich({ id: 'x', images: null }, null).images, true);
});
