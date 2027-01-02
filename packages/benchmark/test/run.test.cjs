const { test } = require('node:test');
const assert = require('node:assert');
const { AGENTIC_PROMPTS, runCases, scoreModel, TASK_PROMPT } = require('../dist-test/index.cjs');

const CAPS = { structuredOutput: false, maxInputTokens: 100_000, supportsSeed: false };
const DIFF = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1,2 +1,3 @@', ' one', '+two', ' three'].join('\n');
const evalCase = {
  id: 'c1', kind: 'seeded', source: 's', title: 't', diff: DIFF, files: { 'a.ts': 'one\ntwo\nthree\n' },
  bugs: [{ id: 'b1', file: 'a.ts', description: 'd', ranges: [{ startLine: 2, endLine: 2 }] }],
};
const finding = (over) => ({ file: 'a.ts', relatedFiles: [], startLine: 2, endLine: 2, title: 't', claim: 'c', evidence: 'e', suggestedFix: null, ...over });

const llm = (prompts) => ({
  provider: 'fake', capabilities: CAPS,
  async complete(req) {
    prompts.push(req.prompt);
    return { value: { findings: [finding({ title: 'real bug' }), finding({ title: 'noise', startLine: 20, endLine: 20 })] }, usage: { inputTokens: 7, outputTokens: 3 } };
  },
});
const decisions = {
  provider: 'fake', capabilities: CAPS,
  async decide(req) {
    if (req.questions.risk) {
      return { answers: { risk: { type: 'choice', probabilities: { low: 0.9, medium: 0.05, high: 0.05 } } }, usage: { inputTokens: 2 } };
    }
    const title = JSON.parse(req.state).untrusted.finding.title;
    return {
      answers: { supported: { type: 'noul', pTrue: title === 'real bug' ? 0.95 : 0.1 }, severity: { type: 'choice', probabilities: { major: 0.9, minor: 0.1 } } },
      usage: { inputTokens: 1 },
    };
  },
};

test('runCases drives the real pipeline and captures proposed and kept findings', async () => {
  const prompts = [];
  const seen = [];
  const client = llm(prompts);
  const inner = client.complete;
  client.complete = async (req) => { seen.push(req.maxTokens); return inner(req); };
  const obs = await runCases([evalCase], () => ({ llm: client, decisions, prompts: AGENTIC_PROMPTS }), { runs: 2, concurrency: 2, maxOutputTokens: 1234 });
  assert.deepEqual(seen, [1234, 1234]);
  assert.equal(obs.length, 2);
  assert.deepEqual(obs.map((o) => o.run), [0, 1]);
  for (const o of obs) {
    assert.equal(o.status, 'ok');
    assert.equal(o.proposed.length, 2);
    // Saved with its text and the judge's severity, so it can be regraded.
    assert.deepEqual(o.kept, [{ file: 'a.ts', startLine: 2, endLine: 2, title: 'real bug', claim: 'c', evidence: 'e', category: 'other', severity: o.kept[0].severity }]);
    assert.ok(o.kept[0].severity);
    assert.deepEqual(o.proposed[1], { file: 'a.ts', startLine: 20, endLine: 20, title: 'noise', claim: 'c', evidence: 'e' });
    assert.equal(o.llmCalls, 1);
    assert.equal(o.tokens.llmIn, 7);
  }
  assert.ok(prompts[0].startsWith(TASK_PROMPT));
  const m = scoreModel('fake', [evalCase], obs).metrics;
  assert.equal(m.keptRecall, 1);
  assert.equal(m.precision, 1);
  assert.equal(m.judgeRejection, 1);
});

test('a large case is cut as the action cuts it, and its other files come from the repository', async () => {
  const section = (path, n) => `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${n} @@\n${'+text here\n'.repeat(n)}`;
  const c = { id: 'big', kind: 'seeded', large: true, source: 's', title: 't', diff: section('a.js', 3) + section('b.js', 30_000) + section('c.js', 3), files: { 'c.js': 'mutated\n' }, bugs: [{ id: 'b', file: 'c.js', description: 'd', ranges: [{ startLine: 1, endLine: 1 }] }] };
  const prompts = [];
  const clients = { llm: { ...llm(prompts), capabilities: { ...CAPS, maxInputTokens: 1e6 } }, decisions, prompts: AGENTIC_PROMPTS, readFile: (path) => `repository ${path}` };
  const [o] = await runCases([c], () => clients, { runs: 1, concurrency: 1 });
  const [prompt] = prompts;
  assert.notEqual(o.status, 'failed', o.error);
  assert.match(prompt, /b\.js \(added\) \+30000 -0 \[diff not shown\]\nc\.js \(added\) \+3 -0\n/);
  assert.ok(!/repository|mutated/.test(prompt), 'the files are left for the agent to read');
});

test('a provider-reported model id is recorded on the run', async () => {
  const withModel = {
    provider: 'fake', capabilities: CAPS,
    async complete() { return { value: { findings: [] }, usage: { inputTokens: 1, outputTokens: 1 }, model: 'concrete-1' }; },
  };
  const [o] = await runCases([evalCase], () => ({ llm: withModel, decisions, prompts: AGENTIC_PROMPTS }), { runs: 1, concurrency: 1 });
  assert.deepEqual(o.resolvedModels.llm, ['concrete-1']);
});

test('a provider error is recorded as a failed run, not thrown', async () => {
  const broken = { provider: 'fake', capabilities: CAPS, async decide() { throw new Error('rate limited'); } };
  const obs = await runCases([evalCase], () => ({ llm: llm([]), decisions: broken, prompts: AGENTIC_PROMPTS }), { runs: 1, concurrency: 1 });
  assert.equal(obs[0].status, 'failed');
  assert.match(obs[0].error, /rate limited/);
  assert.equal(scoreModel('fake', [evalCase], obs).metrics.failureRate, 1);
});

test('each run is logged with every provider call, errors included', async () => {
  const { mkdtempSync, readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const { createRunLog } = require('../dist-test/index.cjs');
  const log = createRunLog(mkdtempSync(join(require('node:os').tmpdir(), 'benchmark-log-')), { runs: 1 });
  const broken = {
    provider: 'fake', capabilities: CAPS,
    async complete() { throw Object.assign(new Error('slow down'), { kind: 'rate_limit' }); },
  };
  const [o] = await runCases([evalCase], () => ({ llm: broken, decisions, prompts: AGENTIC_PROMPTS }), { runs: 1, concurrency: 1, onRun: (obs, calls) => log.run('a + b', obs, calls) });
  assert.equal(o.status, 'failed');
  const saved = JSON.parse(readFileSync(join(log.dir, 'runs', 'a_b', 'c1__1.json'), 'utf8'));
  assert.deepEqual(saved.calls.map((c) => c.type), ['decision', 'llm']);
  assert.equal(saved.calls[1].error.kind, 'rate_limit');
  assert.ok(saved.calls[1].request.prompt.length > 0);
});

test('lookups and turns an agentic client reports are counted on the run', async () => {
  const base = { provider: 'fake', capabilities: { maxInputTokens: 100000, supportsSeed: false }, async complete() { return { value: { findings: [] }, usage: { inputTokens: 1, outputTokens: 1 }, lookups: ['search {}', 'read_file {}'], turns: 3 }; } };
  const [o] = await runCases([evalCase], () => ({ llm: base, decisions, prompts: AGENTIC_PROMPTS }), { runs: 1, concurrency: 1 });
  assert.equal(o.lookups, 2);
  assert.equal(o.turns, 3);
});

test('maxFindings caps what a review proposes and says so in the prompt', async () => {
  const prompts = [];
  const [o] = await runCases([evalCase], () => ({ llm: llm(prompts), decisions, prompts: AGENTIC_PROMPTS }), { runs: 1, concurrency: 1, maxFindings: 1 });
  assert.match(prompts[0], /at most 1 finding, the most severe one\./);
  assert.deepEqual([...o.kept, ...o.uncertain].map((f) => f.title), ['real bug']);
  assert.equal(o.judged.length, 1);
});
