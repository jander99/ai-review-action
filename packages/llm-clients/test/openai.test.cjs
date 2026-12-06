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

test('openai: reasoning that uses the whole budget is an invalid_output naming the budget', async () => {
  const f = installFakeFetch([{ status: 200, body: fixtures.budgetExhausted }]);
  try {
    await assert.rejects(
      createLlmClient('openai', { apiKey: 'k', model: 'm' }).complete({ system: 's', prompt: 'p', jsonSchema: { type: 'object' }, maxTokens: 100 }),
      (err) => err.kind === 'invalid_output' && /whole output budget \(100 tokens\)/.test(err.message) && /llm-max-output-tokens/.test(err.message),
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
