/**
 * A failed model call as a short chat message. Credit, quota and billing
 * failures name the provider so the user can switch models; other errors stay
 * as the provider wrote them.
 */
export function modelFailure(message, model = '') {
  const text = String(message || '').trim();
  if (!text) return 'The model did not answer.';
  const who = providerName(model, text);
  if (isCreditFailure(text)) {
    return `${who} is out of credits. Switch to another model, or add credits, then send again.`;
  }
  if (isKeyFailure(text)) {
    return `${who}'s API key was rejected. Update the key in .env, then restart SMART-E.`;
  }
  return text;
}

export function isCreditFailure(text) {
  if (/usage limit for|usage limits will reset/i.test(text)) return false;
  return /out of credits?|credit balance|insufficient[_ ]quota|spending limit|quota exceeded|exceeded your current quota|resource_exhausted|billing|payment required|\b402\b|used all available credits/i.test(text);
}

function isKeyFailure(text) {
  return /api key has expired|invalid api key|incorrect api key|api key not valid|unauthorized|authentication/i.test(text);
}

function providerName(model, text) {
  const hay = `${model} ${text}`.toLowerCase();
  if (/claude|opus|sonnet|haiku|anthropic/.test(hay)) return 'Claude';
  if (/\bgpt-|openai|\bo[1-9]\b/.test(hay)) return 'OpenAI';
  if (/gemini|gemma|google/.test(hay)) return 'Google';
  if (/grok|xai/.test(hay)) return 'xAI';
  if (/cursor|composer/.test(hay)) return 'Cursor';
  return model ? model : 'This model';
}
