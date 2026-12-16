const { test } = require('node:test');
const assert = require('node:assert');
const { runLlmConformance } = require('./conformance.cjs');
const { createLlmClient } = require('../dist-test/index.cjs');
const { installFakeFetch } = require('../../../test-helpers/fake-fetch.cjs');
const fixtures = require('./fixtures/gemini/index.cjs');

runLlmConformance(test, {
  name: 'gemini',
  create: (c) => createLlmClient('gemini', c),
  fixtures,
  expectSeedInBody: true,
  forbidBodyKeys: [],
});

test('gemini: body carries the json schema config', async () => {
  const f = installFakeFetch([{ status: 200, body: fixtures.ok }]);
  try {
    await createLlmClient('gemini', { apiKey: 'k', model: 'm' }).complete({
      system: 'sys',
      prompt: 'p',
      jsonSchema: { type: 'object', properties: { answer: { type: 'string' } } },
    });
    const body = JSON.parse(f.calls[0].body);
    assert.equal(body.generationConfig.responseMimeType, 'application/json');
    assert.equal(body.generationConfig.responseJsonSchema.type, 'object');
    assert.equal(new URL(f.calls[0].url).origin, 'https://generativelanguage.googleapis.com');
  } finally { f.restore(); }
});

test('gemini: the provider model id is reported', async () => {
  const f = installFakeFetch([{ status: 200, body: fixtures.ok }]);
  try {
    const res = await createLlmClient('gemini', { apiKey: 'k', model: 'm' }).complete({ system: 's', prompt: 'p', jsonSchema: { type: 'object', properties: { answer: { type: 'string' } } } });
    assert.equal(res.model, 'gemini-test');
  } finally { f.restore(); }
});

test('gemini: reasoningEffort option is sent as thinkingConfig.thinkingLevel', async () => {
  const f = installFakeFetch([{ status: 200, body: fixtures.ok }]);
  try {
    await createLlmClient('gemini', { apiKey: 'k', model: 'm', options: { reasoningEffort: 'high' } }).complete({
      system: 's', prompt: 'p', jsonSchema: { type: 'object', properties: { answer: { type: 'string' } } },
    });
    assert.equal(JSON.parse(f.calls[0].body).generationConfig.thinkingConfig.thinkingLevel, 'HIGH');
  } finally { f.restore(); }
});

test('gemini: a provider-specific effort value passes through unchanged', async () => {
  const f = installFakeFetch([{ status: 200, body: fixtures.ok }]);
  try {
    await createLlmClient('gemini', { apiKey: 'k', model: 'm', options: { reasoningEffort: 'minimal' } }).complete({
      system: 's', prompt: 'p', jsonSchema: { type: 'object', properties: { answer: { type: 'string' } } },
    });
    assert.equal(JSON.parse(f.calls[0].body).generationConfig.thinkingConfig.thinkingLevel, 'MINIMAL');
  } finally { f.restore(); }
});

test('gemini: no reasoningEffort sends no thinkingConfig', async () => {
  const f = installFakeFetch([{ status: 200, body: fixtures.ok }]);
  try {
    await createLlmClient('gemini', { apiKey: 'k', model: 'm' }).complete({
      system: 's', prompt: 'p', jsonSchema: { type: 'object', properties: { answer: { type: 'string' } } },
    });
    assert.equal(JSON.parse(f.calls[0].body).generationConfig.thinkingConfig, undefined);
  } finally { f.restore(); }
});
