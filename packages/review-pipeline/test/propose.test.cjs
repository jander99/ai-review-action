const { test } = require('node:test');
const assert = require('node:assert');
const { proposeFindings, buildProposerPrompt } = require('../dist-test/index.cjs');

const CAPS = { structuredOutput: true, maxInputTokens: 100_000, supportsSeed: false };

const ASK = { system: 'SYSTEM', prompt: 'PROMPT' };

const DIFF = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1,2 +1,3 @@', ' one', '+two', ' three'].join('\n');
const diffFiles = () => [{ path: 'a.ts', status: 'modified', text: DIFF, hunks: [] }];

const finding = (over) => ({
  file: 'a.ts', relatedFiles: [], startLine: 2, endLine: 2, title: 't', claim: 'c', evidence: 'a.ts:2', suggestedFix: null, ...over,
});

const fake = (responses) => {
  const calls = [];
  return {
    calls,
    provider: 'fake',
    capabilities: CAPS,
    async complete(req) {
      calls.push(req);
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  };
};

const ok = (findings, inputTokens = 10, outputTokens = 5) => ({
  value: { findings },
  usage: { inputTokens, outputTokens },
});

const ctx = () => ({ diff: DIFF, diffTruncated: false, files: [], notes: [] });
const triage = () => ({ depth: 'detailed', line: 'Scrutinize: high risk.', reasons: ['high risk'] });

test('asks once, with the system prompt given, and reports the usage', async () => {
  const llm = fake([ok([finding()])]);
  const result = await proposeFindings(llm, ASK, { files: diffFiles() }, 'detailed', () => {});
  assert.equal(llm.calls.length, 1);
  assert.deepEqual([llm.calls[0].system, llm.calls[0].prompt], ['SYSTEM', 'PROMPT']);
  assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 5 });
});

test('a client error is passed on, not retried', async () => {
  const llm = fake([new Error('denied'), ok([finding()])]);
  await assert.rejects(() => proposeFindings(llm, ASK, { files: diffFiles() }, 'detailed', () => {}), /denied/);
  assert.equal(llm.calls.length, 1);
});

test('drops findings outside the diff', async () => {
  const llm = fake([ok([finding({ file: 'zzz.ts' }), finding({ startLine: 2, endLine: 2 })])]);
  const result = await proposeFindings(llm, ASK, { files: diffFiles() }, 'detailed', () => {});
  assert.deepEqual(result.findings.map((f) => f.file), ['a.ts']);
});

test('light depth caps at five findings', async () => {
  const many = Array.from({ length: 8 }, (_, n) => finding({ title: `t${n}`, startLine: 2, endLine: 2 }));
  const llm = fake([ok(many)]);
  const result = await proposeFindings(llm, ASK, { files: diffFiles() }, 'light', () => {});
  assert.equal(result.findings.length, 5);
});

test('repo instructions are fenced as untrusted', () => {
  const prompt = buildProposerPrompt(ctx(), { taskPrompt: 'T', repoInstructions: [{ path: 'AGENTS.md', text: 'do x' }], triage: triage() });
  assert.match(prompt, /<untrusted_repo_instructions>[\s\S]*do x[\s\S]*<\/untrusted_repo_instructions>/);
});

test('prompt shows the diff with new-side line numbers', () => {
  const prompt = buildProposerPrompt(ctx(), { taskPrompt: 'T', repoInstructions: [], triage: triage() });
  assert.match(prompt, /<untrusted_diff>[\s\S]* {4}1 {2}one\n {4}2 \+two\n {4}3 {2}three[\s\S]*<\/untrusted_diff>/);
});

test('truncation keeps the model-ordered findings, then sorts by path', async () => {
  const items = ['z.ts', 'a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'].map((f, i) => finding({ file: f, title: `t${i}` }));
  const files = ['z.ts', 'a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'].map((path) => ({ path, status: 'modified', text: DIFF, hunks: [] }));
  const llm = fake([{ value: { findings: items }, usage: { inputTokens: 1, outputTokens: 1 } }]);
  const out = await proposeFindings(llm, ASK, { files }, 'light', () => {});
  assert.deepEqual(out.findings.map((f) => f.file), ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'z.ts']);
});

test('output budget defaults to PROPOSER_MAX_TOKENS and can be overridden', async () => {
  const { PROPOSER_MAX_TOKENS } = require('../dist-test/index.cjs');
  assert.equal(PROPOSER_MAX_TOKENS, 64000);
  const byDefault = fake([ok([finding()])]);
  await proposeFindings(byDefault, ASK, { files: diffFiles() }, 'detailed', () => {});
  assert.equal(byDefault.calls[0].maxTokens, PROPOSER_MAX_TOKENS);
  const custom = fake([ok([finding()])]);
  await proposeFindings(custom, ASK, { files: diffFiles() }, 'detailed', () => {}, 4096);
  assert.equal(custom.calls[0].maxTokens, 4096);
});
