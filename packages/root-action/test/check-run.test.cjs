'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { postCheckRun } = require(path.join(__dirname, '../../../dist/main.cjs'));

const OPTIONS = {
  token: 't',
  review: 'body',
  name: 'ai-review',
  conclusion: 'neutral',
  detailsUrl: '',
  headSha: 'abc123',
  owner: 'owner',
  repo: 'repo',
};

/** An octokit whose checks API records calls; `existing` is what listForRef returns. */
function fakeOctokit({ existing = [], failWith } = {}) {
  const calls = [];
  const write = (method) => async (params) => {
    calls.push({ method, params });
    if (failWith) throw new Error(failWith);
    return { data: { html_url: `http://example.test/${method}` } };
  };
  return {
    calls,
    factory: () => ({
      rest: {
        checks: {
          listForRef: async () => ({ data: { check_runs: existing } }),
          create: write('create'),
          update: write('update'),
        },
      },
    }),
  };
}

test('no earlier run -> creates a check run on the head commit', async () => {
  const fake = fakeOctokit();
  const result = await postCheckRun(OPTIONS, fake.factory);

  assert.equal(result.checkRunUrl, 'http://example.test/create');
  assert.equal(fake.calls[0].params.head_sha, 'abc123');
  assert.equal(fake.calls[0].params.external_id, 'ai-review-action:ai-review');
});

test('a re-run updates the check run this action created', async () => {
  const fake = fakeOctokit({ existing: [{ id: 7, external_id: 'ai-review-action:ai-review' }] });
  const result = await postCheckRun(OPTIONS, fake.factory);

  assert.equal(result.checkRunUrl, 'http://example.test/update');
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].params.check_run_id, 7);
});

test('a same-named check from someone else is left alone', async () => {
  const fake = fakeOctokit({ existing: [{ id: 7, external_id: '' }] });
  await postCheckRun(OPTIONS, fake.factory);

  assert.equal(fake.calls[0].method, 'create');
});

test('a token without checks: write reports the error instead of throwing', async () => {
  const fake = fakeOctokit({ failWith: 'Resource not accessible by integration' });
  const result = await postCheckRun(OPTIONS, fake.factory);

  assert.equal(result.checkRunUrl, '');
  assert.match(result.error, /not accessible/);
});
