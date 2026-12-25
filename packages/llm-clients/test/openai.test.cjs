const { test } = require('node:test');
const assert = require('node:assert');
const { runLlmConformance } = require('./conformance.cjs');
const { createLlmClient } = require('../dist-test/index.cjs');
const { installFakeFetch } = require('../../../test-helpers/fake-fetch.cjs');
const fixtures = require('./fixtures/openai/index.cjs');

runLlmConformance(test, {
  name: 'openai',
  create: (c) => createLlmClient('openai', c),
  fixtures,
  expectSeedInBody: false,
  forbidBodyKeys: ['seed'],
});

test('openai: body sets store false and strict JSON schema format', async () => {
  const f = installFakeFetch([{ status: 200, body: fixtures.ok }]);
  try {
    await createLlmClient('openai', { apiKey: 'k', model: 'm' }).complete({
      system: 'sys',
      prompt: 'p',
      jsonSchema: { type: 'object', properties: { answer: { type: 'string' } } },
    });
    const body = JSON.parse(f.calls[0].body);
    assert.equal(body.store, false);
    assert.equal(body.text.format.type, 'json_schema');
    assert.equal(body.text.format.strict, true);
    assert.equal(f.calls[0].url, 'https://api.openai.com/v1/responses');
  } finally { f.restore(); }
});

test('openai: completed-at-cap with empty text (SubQ) names the budget', async () => {
  const f = installFakeFetch([{ status: 200, body: fixtures.budgetExhausted }]);
  try {
    await assert.rejects(
      createLlmClient('openai', { apiKey: 'k', model: 'm' }).complete({ system: 's', prompt: 'p', jsonSchema: { type: 'object' }, maxTokens: 100 }),
      (err) => err.kind === 'output_budget' && /whole output budget \(100 tokens\)/.test(err.message) && /llm-max-output-tokens/.test(err.message),
    );
  } finally { f.restore(); }
});

test('openai: reasoningEffort option is sent as reasoning.effort', async () => {
  const f = installFakeFetch([{ status: 200, body: fixtures.ok }]);
  try {
    await createLlmClient('openai', { apiKey: 'k', model: 'm', options: { reasoningEffort: 'low' } }).complete({
      system: 's', prompt: 'p', jsonSchema: { type: 'object', properties: { answer: { type: 'string' } } }, maxTokens: 32768,
    });
    const body = JSON.parse(f.calls[0].body);
    assert.deepEqual(body.reasoning, { effort: 'low' });
    assert.equal(body.max_output_tokens, 32768);
  } finally { f.restore(); }
});

test('openai: a provider-specific effort value passes through unchanged', async () => {
  const f = installFakeFetch([{ status: 200, body: fixtures.ok }]);
  try {
    await createLlmClient('openai', { apiKey: 'k', model: 'm', options: { reasoningEffort: 'max' } }).complete({
      system: 's', prompt: 'p', jsonSchema: { type: 'object', properties: { answer: { type: 'string' } } },
    });
    assert.deepEqual(JSON.parse(f.calls[0].body).reasoning, { effort: 'max' });
  } finally { f.restore(); }
});

test('openai: no reasoningEffort sends no reasoning field', async () => {
  const f = installFakeFetch([{ status: 200, body: fixtures.ok }]);
  try {
    await createLlmClient('openai', { apiKey: 'k', model: 'm' }).complete({
      system: 's', prompt: 'p', jsonSchema: { type: 'object', properties: { answer: { type: 'string' } } },
    });
    assert.equal(JSON.parse(f.calls[0].body).reasoning, undefined);
  } finally { f.restore(); }
});

const emptyReply = async (body, maxTokens) => {
  const f = installFakeFetch([{ status: 200, body }]);
  try {
    return await createLlmClient('openai', { apiKey: 'k', model: 'm', options: { maxRetries: 0 } })
      .complete({ system: 's', prompt: 'p', jsonSchema: { type: 'object' }, maxTokens })
      .then(() => null, (err) => err);
  } finally { f.restore(); }
};

test('openai: native max_output_tokens stop names the echoed cap', async () => {
  const err = await emptyReply(fixtures.incompleteMaxTokens, 1000);
  assert.equal(err.kind, 'output_budget');
  assert.match(err.message, /whole output budget \(64 tokens\)/);
});

test('openai: content_filter stop is a refusal, not a budget problem', async () => {
  const err = await emptyReply(fixtures.incompleteContentFilter, 1000);
  assert.equal(err.kind, 'refusal');
  assert.match(err.message, /stopped before answering \(content_filter\)/);
  assert.doesNotMatch(err.message, /budget/);
});

test('openai: empty completed reply under the cap stays a non-JSON error', async () => {
  const err = await emptyReply(fixtures.budgetExhausted, 1000);
  assert.equal(err.kind, 'invalid_output');
  assert.match(err.message, /non-JSON/);
});

test('openai: requests a stream', async () => {
  const f = installFakeFetch([{ status: 200, body: fixtures.ok }]);
  try {
    await createLlmClient('openai', { apiKey: 'k', model: 'm' }).complete({ system: 's', prompt: 'p', jsonSchema: { type: 'object', properties: { answer: { type: 'string' } } } });
    assert.equal(JSON.parse(f.calls[0].body).stream, true);
  } finally { f.restore(); }
});

test('openai: the provider model id is reported', async () => {
  const f = installFakeFetch([{ status: 200, body: fixtures.ok }]);
  try {
    const res = await createLlmClient('openai', { apiKey: 'k', model: 'm' }).complete({ system: 's', prompt: 'p', jsonSchema: { type: 'object', properties: { answer: { type: 'string' } } } });
    assert.equal(res.model, 'gpt-test');
  } finally { f.restore(); }
});

test('openai: text that only arrived as deltas is used', async () => {
  const f = installFakeFetch([{ status: 200, body: fixtures.okDeltasOnly }]);
  try {
    const res = await createLlmClient('openai', { apiKey: 'k', model: 'm' }).complete({ system: 's', prompt: 'p', jsonSchema: { type: 'object', properties: { answer: { type: 'string' } } } });
    assert.deepEqual(res.value, { answer: 'yes' });
    assert.equal(res.usage.inputTokens, 12);
  } finally { f.restore(); }
});

test('openai: a failed response is transient and names the error', async () => {
  const f = installFakeFetch([{ status: 200, body: fixtures.failed }]);
  try {
    await assert.rejects(
      createLlmClient('openai', { apiKey: 'k', model: 'm', options: { maxRetries: 0 } }).complete({ system: 's', prompt: 'p', jsonSchema: { type: 'object' } }),
      (err) => err.kind === 'transient' && /model crashed/.test(err.message),
    );
  } finally { f.restore(); }
});

test('openai: JSON cut off at the cap is output_budget, not invalid output', async () => {
  const err = await emptyReply(fixtures.truncatedAtCap, 1000);
  assert.equal(err.kind, 'output_budget');
  assert.match(err.message, /mid-answer/);
});

test('openai: reasoning and cached tokens are reported when the provider sends them', async () => {
  const f = installFakeFetch([{ status: 200, body: fixtures.okDetailed }]);
  try {
    const res = await createLlmClient('openai', { apiKey: 'k', model: 'm' }).complete({ system: 's', prompt: 'p', jsonSchema: { type: 'object', properties: { answer: { type: 'string' } } } });
    assert.equal(res.usage.reasoningTokens, 4);
    assert.equal(res.usage.cachedInputTokens, 3);
  } finally { f.restore(); }
});
