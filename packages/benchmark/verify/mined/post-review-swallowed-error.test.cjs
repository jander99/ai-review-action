const { test } = require('node:test');
const assert = require('node:assert');
const { postReview } = require('../dist-test/index.cjs');

test('a non-422 createReview error reaches the caller', async () => {
  const fail = async () => { throw Object.assign(new Error('boom'), { status: 500 }); };
  const octokit = { rest: { pulls: { createReview: fail } } };
  await assert.rejects(postReview(
    { token: 't', postComment: true, body: 'b', findings: [], diff: '', commitSha: 'a', event: 'COMMENT', maxChars: 1000 },
    { owner: 'o', repo: 'r', pullNumber: 1 },
    () => octokit,
  ), /boom/);
});
