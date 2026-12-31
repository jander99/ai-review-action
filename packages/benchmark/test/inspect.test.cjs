/** Reading call logs: what a run records of an agentic review, and the summary and conversation made from it. */
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { AGENTIC_PROMPTS, createRunLog, lookupsOf, renderSummary, renderTrial, runCase, withTranscript } = require('../dist-test/index.cjs');
const { parseInspectArgs } = require('../dist-test/cli.cjs');

const CAPS = { structuredOutput: false, maxInputTokens: 100_000, supportsSeed: false };
const evalCase = {
  id: 'c1', kind: 'seeded', source: 's', title: 't', files: { 'a.ts': 'one\ntwo\nthree\n' },
  diff: ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1,2 +1,3 @@', ' one', '+two', ' three'].join('\n'),
  bugs: [{ id: 'b1', file: 'a.ts', description: 'd', ranges: [{ startLine: 2, endLine: 2 }] }],
};
const cases = new Map([['c1', evalCase]]);
const finding = { file: 'a.ts', relatedFiles: [], startLine: 2, endLine: 2, title: 'Bad two', claim: 'c', evidence: 'e', suggestedFix: null, category: 'security' };
const usage = (inputTokens, cachedInputTokens) => ({ inputTokens, outputTokens: 10, cachedInputTokens, reasoningTokens: 4 });
const call = (id, name, args) => ({ id, name, arguments: args });
const transcript = {
  tools: [],
  messages: [
    { role: 'system', text: 'SYSTEM' },
    { role: 'user', text: 'PROMPT' },
    { role: 'assistant', reasoning: 'thinking it over', toolCalls: [call('1', 'search', { text: 'two' }), call('2', 'read_file', { path: 'c.ts' })], usage: usage(100, 0), stopReason: 'toolUse' },
    { role: 'tool', id: '1', name: 'search', text: 'b.ts:1:two\u001b[31m' },
    { role: 'tool', id: '2', name: 'read_file', text: `1: ${'x'.repeat(5000)}` },
    { role: 'assistant', toolCalls: [call('3', 'report_findings', { findings: [finding] })], usage: usage(300, 80), stopReason: 'toolUse' },
  ],
};
const decisions = (p) => ({
  provider: 'fake', capabilities: CAPS,
  async decide(req) {
    if (req.questions.risk) return { answers: { risk: { type: 'choice', probabilities: { low: 0.9, medium: 0.05, high: 0.05 } } }, usage: { inputTokens: 2 } };
    return { answers: { supported: { type: 'noul', pTrue: p }, severity: { type: 'choice', probabilities: { major: 0.6, minor: 0.4 } } }, usage: { inputTokens: 5 } };
  },
});
const agent = async () => ({ value: { findings: [finding] }, usage: usage(400, 80), lookups: ['search {}'], turns: 2, cites: [[{ file: 'b.ts', startLine: 1, endLine: 1 }]], transcript });
async function record(complete = agent, p = 0.6) {
  const calls = [];
  const observation = await runCase(evalCase, 0, { llm: { provider: 'fake', capabilities: CAPS, complete }, decisions: decisions(p), prompts: AGENTIC_PROMPTS }, { keep: 0.7, drop: 0.3, severity: 0.5 }, undefined, calls);
  return JSON.parse(JSON.stringify({ observation, calls }));
}
const failing = async () => { throw withTranscript(new Error('provider down'), transcript); };

test('the transcript is saved once per proposer call, also when it failed', async () => {
  const ok = (await record()).calls.find((c) => c.type === 'llm');
  assert.deepEqual(ok.transcript, transcript);
  assert.equal(ok.response.transcript, undefined);
  assert.equal(ok.response.turns, 2);
  const bad = (await record(failing)).calls.find((c) => c.type === 'llm');
  assert.deepEqual(bad.transcript, transcript);
  assert.equal(bad.error.message, 'provider down');
});

test('a lookup counts as cited when it showed a cited file', async () => {
  const llm = (await record()).calls.find((c) => c.type === 'llm');
  assert.deepEqual(lookupsOf(llm).map((l) => [l.name, l.argument, l.cited]), [['search', 'two', true], ['read_file', 'c.ts', false]]);
});

test('the summary counts tokens by stage and turn, and where bugs were lost', async () => {
  const text = renderSummary([{ model: 'm', saved: await record() }, { model: 'm', saved: await record(agent, 0.9) }], cases);
  assert.match(text, /## m: 2 reviews/);
  assert.match(text, /\| Proposer input \| 400 \| 800 \|/);
  assert.match(text, /\| Judge input \| 7 \| 14 \|/);
  assert.match(text, /\| 2 \| 2 \| 300 \| 220 \| 10 \| 4 \|/, 'turn 2, new input without the cached part');
  assert.match(text, /\| search \| 2 \| 15 \| 2 \(100%\) \|/);
  assert.match(text, /\| c1 \/ b1 \| 2 \| 0 \| 1 \| 0\.60 \|/, 'the judge lost it once');
  assert.doesNotMatch(text, /Failed reviews|no known bug/);
});

test('a failed review still counts what it spent', async () => {
  const text = renderSummary([{ model: 'm', source: 'run-a', saved: await record(failing) }], cases);
  assert.match(text, /run-a c1 run 1: .*provider down.* \(400 in, 20 out\)/);
  assert.match(text, /\| c1 \/ b1 \| 1 \| 1 \| 0 \| – \|/);
});

test('a title cannot break its table row', async () => {
  const stray = { ...finding, startLine: 90, endLine: 90, title: 'a \\| b | c' };
  const saved = await record();
  const text = renderSummary([{ model: 'm', saved: { ...saved, observation: { ...saved.observation, kept: [stray] } } }], cases);
  assert.ok(text.includes('a \\\\\\| b \\| c |'), text);
});

test('one review reads as a conversation, cut short unless --full', async () => {
  const trial = { model: 'm', saved: await record() };
  const text = renderTrial(trial);
  for (const part of ['## Triage', 'SYSTEM', 'PROMPT', '### Turn 1', 'thinking it over', '→ search', '← read_file', '## Judge: Bad two', '- Uncertain: 1']) assert.ok(text.includes(part), part);
  assert.ok(text.indexOf('### Turn 1') < text.indexOf('← search') && text.indexOf('← search') < text.indexOf('### Turn 2'));
  assert.ok(!text.includes('\u001b'), 'no terminal control characters');
  assert.match(text, /more characters; --full/);
  assert.ok(renderTrial(trial, { full: true }).includes('x'.repeat(5000)));
});

test('logs from before transcripts say what is missing', async () => {
  const saved = await record(async () => ({ ...(await agent()), transcript: undefined }));
  assert.match(renderTrial({ model: 'm', saved }), /before transcripts were saved/);
  assert.match(renderSummary([{ model: 'm', saved }], cases), /before transcripts were saved/);
});

test('options are checked', () => {
  assert.deepEqual(parseInspectArgs(['a', 'b']), { dirs: ['a', 'b'], run: 1, full: false });
  assert.equal(parseInspectArgs(['a', '--case', 'c1', '--run', '2', '--full']).run, 2);
  assert.throws(() => parseInspectArgs([]), /needs the log directory/);
  assert.throws(() => parseInspectArgs(['a', 'b', '--case', 'c1']), /one log directory/);
  assert.throws(() => parseInspectArgs(['a', './a']), /given twice/);
  assert.throws(() => parseInspectArgs(['a', '--run', '2']), /needs --case/);
});

test('the command reads a log directory without keys', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inspect-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { observation, calls } = await record();
  createRunLog(dir, { args: { runs: 1 }, suite: { version: 0, hash: 'other' }, models: [{ name: 'm + j' }] }).run('m + j', observation, calls);
  const run = (...args) => spawnSync(process.execPath, [join(__dirname, '..', 'dist-test', 'cli.cjs'), 'inspect', dir, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  const all = run();
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /### Agent turns/);
  assert.match(all.stdout, /No bug tables/);
  assert.match(run('--case', 'c1').stdout, /# c1 run 1, m \+ j: ok/);
  const missing = run('--case', 'nope');
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /no log of nope run 1/);
  assert.match(run('--out', join(dir, 'results.json')).stderr, /choose another file/);
});
