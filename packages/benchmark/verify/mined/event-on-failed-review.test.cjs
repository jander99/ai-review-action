const { test, mock } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runDeps, runWithDeps } = require('../dist/main.cjs');

test('a run with no findings produced only comments', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'event-verify-'));
  fs.writeFileSync(path.join(tmp, 'event.json'), JSON.stringify({ pull_request: { number: 1 }, repository: { name: 'r', owner: { login: 'o' } } }));
  fs.writeFileSync(path.join(tmp, 'output'), '');
  Object.assign(process.env, {
    'INPUT_PROMPTS': 'text:p', 'INPUT_LLM-PROVIDER': 'openai', 'INPUT_LLM-MODEL': 'm', 'INPUT_LLM-API-KEY': 'k',
    'INPUT_DECISION-PROVIDER': 'google', 'INPUT_DECISION-MODEL': 'm', 'INPUT_DECISION-API-KEY': 'k',
    'INPUT_GITHUB-TOKEN': 't', 'INPUT_REVIEW-EVENT': 'APPROVE', 'INPUT_POST-COMMENT': 'true',
    GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: path.join(tmp, 'event.json'),
    GITHUB_REPOSITORY: 'o/r', GITHUB_OUTPUT: path.join(tmp, 'output'),
  });
  mock.method(runDeps, 'runReviews', async () => ({
    status: 'no_findings_produced', review: 'r', kept: [], diff: '', headSha: 'a', failureReason: '', triage: '',
    reviewOutputPath: '', counts: { kept: 0, uncertain: 0, dropped: 0 }, verdict: null,
    usage: { llmInputTokens: 0, llmOutputTokens: 0, decisionInputTokens: 0 },
  }));
  const post = mock.method(runDeps, 'postReview', async () => ({ reviewUrl: '' }));
  for (const name of Object.keys(runDeps).filter((n) => !['runReviews', 'postReview'].includes(n))) {
    mock.method(runDeps, name, async () => ({}));
  }
  await runWithDeps(runDeps);
  assert.equal(post.mock.calls[0]?.arguments[0].event, 'COMMENT');
});
