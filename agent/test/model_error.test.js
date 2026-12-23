import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelFailure } from '../src/model_error.js';

test('credit and quota failures name the provider', () => {
  assert.equal(
    modelFailure("You've hit your usage limit for Opus. Switch to a different model or set a Spend Limit to continue with Opus.", 'claude-opus-5-5'),
    "You've hit your usage limit for Opus. Switch to a different model or set a Spend Limit to continue with Opus.",
  );
  assert.match(modelFailure('Anthropic API 400: credit balance is too low', 'claude-sonnet'), /^Claude is out of credits\./);
  assert.match(modelFailure('429 insufficient_quota', 'gpt-5'), /^OpenAI is out of credits\./);
  assert.match(modelFailure('403 Your team has used all available credits or reached its monthly spending limit', 'grok-4'), /^xAI is out of credits\./);
  assert.match(modelFailure('RESOURCE_EXHAUSTED: quota exceeded', 'gemini-2.5-pro'), /^Google is out of credits\./);
});

test('a rejected key is named, and other errors stay unchanged', () => {
  assert.match(modelFailure('401 Your API key has expired. Create a new API key to continue.', 'gpt-5'), /^OpenAI's API key was rejected\./);
  assert.equal(modelFailure('tool timed out', 'claude-opus-5-5'), 'tool timed out');
});
