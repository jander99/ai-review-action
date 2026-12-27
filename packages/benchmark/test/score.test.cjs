const { test } = require('node:test');
const assert = require('node:assert');
const { matchesBug, scoreModel, checkGate, parseMatrix, renderReport } = require('../dist-test/index.cjs');

const bug = (over = {}) => ({ id: 'b1', file: 'a.ts', description: 'd', ranges: [{ startLine: 10, endLine: 12 }], ...over });
const loc = (startLine, endLine = startLine, file = 'a.ts') => ({ file, startLine, endLine });
const bugCase = { id: 'bug', kind: 'mined', source: 's', title: 't', diff: 'x', files: {}, bugs: [bug()] };
const cleanCase = { id: 'clean', kind: 'clean', source: 's', title: 't', diff: 'x', files: {}, bugs: [] };
const obs = (caseId, over = {}) => ({
  caseId, run: 0, status: 'ok', proposed: [], kept: [], uncertain: [], ms: 100, llmCalls: 1,
  tokens: { llmIn: 10, llmOut: 5, decisionIn: 20 }, ...over,
});

test('matchesBug: same file within slack', () => {
  assert.equal(matchesBug(loc(13), bug()), true);
  assert.equal(matchesBug(loc(15), bug()), true, '3 lines of slack');
  assert.equal(matchesBug(loc(16), bug()), false);
  assert.equal(matchesBug(loc(1, 7), bug()), true);
  assert.equal(matchesBug(loc(11, 11, 'b.ts'), bug()), false, 'other file');
});

test('scoreModel: recall, precision, F1 and judge split', () => {
  const s = scoreModel('m', [bugCase, cleanCase], [
    // Proposed and kept the bug, plus one kept false positive.
    obs('bug', { proposed: [loc(11), loc(40)], kept: [loc(11), loc(40)] }),
    // Proposed the bug but the judge dropped it; dropped the noise too.
    obs('bug', { run: 1, proposed: [loc(11), loc(50)], kept: [], uncertain: [loc(11)] }),
    // Clean case: one run passes, one keeps a false positive.
    obs('clean', { proposed: [loc(1)], kept: [] }),
    obs('clean', { run: 1, proposed: [loc(1)], kept: [loc(1)] }),
  ]);
  const m = s.metrics;
  assert.equal(m.proposedRecall, 1);
  assert.equal(m.keptRecall, 0.5);
  assert.equal(m.surfacedRecall, 1);
  assert.equal(m.precision, 1 / 3);
  assert.ok(Math.abs(m.f1 - 0.4) < 1e-9);
  assert.equal(m.judgeRetention, 0.5);
  // 4 proposed false (40, 50, 1, 1); 2 kept (40, 1) → judge dropped half.
  assert.equal(m.judgeRejection, 0.5);
  assert.equal(m.cleanPassRate, 0.5);
  assert.equal(m.falsePositivesPerRun, 0.5);
  assert.equal(m.failureRate, 0);
  assert.deepEqual(m.meanTokens, { llmIn: 10, llmOut: 5, decisionIn: 20 });
  assert.deepEqual(s.cases.find((c) => c.caseId === 'bug').bugKeptRate, { b1: 0.5 });
});

test('scoreModel: failed and no-findings runs are misses', () => {
  const s = scoreModel('m', [bugCase, cleanCase], [
    obs('bug', { status: 'failed', error: 'boom' }),
    obs('clean', { status: 'no_findings_produced' }),
    obs('bug', { run: 1, proposed: [loc(10)], kept: [loc(10)] }),
  ]);
  assert.equal(s.metrics.failureRate, 2 / 3);
  assert.equal(s.metrics.keptRecall, 0.5);
  assert.equal(s.metrics.proposedRecall, 0.5);
  assert.equal(s.metrics.precision, 1, 'precision describes the reviews that were produced');
  assert.ok(Math.abs(s.metrics.f1 - 2 / 3) < 1e-9, 'f1 uses the same recall');
  assert.equal(s.metrics.cleanPassRate, 0, 'a clean case that never completed is not a pass');
  assert.deepEqual(s.cases.find((c) => c.caseId === 'bug').bugKeptRate, { b1: 0.5 });
  assert.equal(s.cases.find((c) => c.caseId === 'clean').failed, 1);
});

test('scoreModel: repeats of one bug count once and are reported apart', () => {
  const s = scoreModel('m', [bugCase], [obs('bug', { proposed: [loc(10), loc(11), loc(12), loc(40)], kept: [loc(10), loc(11), loc(12), loc(40)] })]);
  assert.equal(s.metrics.precision, 0.5, 'one bug, one false finding');
  assert.equal(s.metrics.duplicatesPerRun, 2);
  assert.equal(s.metrics.falsePositivesPerRun, 1);
});

test('scoreModel: recall by kind and severity of kept findings', () => {
  const seeded = { ...bugCase, id: 'seeded', kind: 'seeded' };
  const s = scoreModel('m', [bugCase, seeded, cleanCase], [
    obs('bug', { proposed: [loc(10)], uncertain: [loc(10)] }),
    obs('seeded', { proposed: [loc(10)], kept: [{ ...loc(10), severity: 'Critical' }, { ...loc(40), severity: 'Warning' }] }),
    obs('clean'),
  ]);
  assert.deepEqual(s.metrics.recallByKind, {
    mined: { bugs: 1, proposed: 1, surfaced: 1, kept: 0 },
    seeded: { bugs: 1, proposed: 1, surfaced: 1, kept: 1 },
  });
  assert.deepEqual(s.metrics.severities, { onBug: { Critical: 1 }, other: { Warning: 1 } });
  const md = renderReport({ title: 't', runs: 1, cases: [bugCase, seeded, cleanCase], scores: [s], violations: [], gated: false });
  assert.match(md, /\| m \| mined \| 1 \| 100% \| 100% \| 0% \|/);
  assert.match(md, /on a known bug: Critical 1; other: Warning 1/);
});

test('scoreModel: nothing kept gives null precision, not zero', () => {
  const s = scoreModel('m', [bugCase], [obs('bug')]);
  assert.equal(s.metrics.precision, null);
  assert.equal(s.metrics.f1, null);
  assert.equal(s.metrics.keptRecall, 0);
  assert.equal(s.metrics.judgeRetention, null);
});

const entry = (gate) => ({
  name: 'm',
  llm: { provider: 'openai', model: 'x', apiKeyEnv: 'K' },
  decision: { provider: 'systemone', model: 'y', apiKeyEnv: 'K2' },
  gate,
});

test('parseMatrix: validates entries and gate metrics', () => {
  assert.equal(parseMatrix({ models: [entry({ min: { keptRecall: 0.5 } })] }).models.length, 1);
  assert.throws(() => parseMatrix({ models: [] }), /non-empty array/);
  assert.throws(() => parseMatrix({ models: [entry(), entry()] }), /duplicated/);
  assert.throws(() => parseMatrix({ models: [{ ...entry(), llm: { provider: 'openai' } }] }), /llm.model/);
  assert.throws(() => parseMatrix({ models: [entry({ min: { latency: 1 } })] }), /not a gateable metric/);
  assert.throws(() => parseMatrix({ models: [{ ...entry(), maxOutputTokens: 0 }] }), /maxOutputTokens/);
  assert.throws(() => parseMatrix({ models: [{ ...entry(), llm: { ...entry().llm, timeoutSeconds: 1.5 } }] }), /timeoutSeconds/);
});

test('the committed models.json parses', () => {
  const matrix = parseMatrix(require('../models.json'));
  assert.ok(matrix.models.length > 0);
});

test('checkGate: min, max and unmeasured metrics', () => {
  const s = scoreModel('m', [bugCase], [obs('bug', { status: 'failed' }), obs('bug', { run: 1 })]);
  const v = checkGate(entry({ min: { keptRecall: 0.5, precision: 0.1 }, max: { failureRate: 0.2 } }), s);
  assert.deepEqual(v.map((x) => `${x.metric}:${x.bound}`).sort(), ['failureRate:max', 'keptRecall:min', 'precision:min']);
  assert.equal(v.find((x) => x.metric === 'precision').actual, null);
  assert.deepEqual(checkGate(entry(), s), []);
});

test('renderReport: summary row, gate result and per-case details', () => {
  const s = scoreModel('model-a', [bugCase, cleanCase], [obs('bug', { proposed: [loc(10)], kept: [loc(10)] }), obs('clean')]);
  const md = renderReport({ title: 'Eval v1.2.3', runs: 1, cases: [bugCase, cleanCase], scores: [s], violations: [], gated: true });
  assert.match(md, /^## Eval v1\.2\.3/);
  assert.match(md, /2 cases \(1 mined, 0 seeded, 1 clean\), 1 known bugs, 1 run per case/);
  assert.match(md, /\| model-a \| 100% \| 100% \| 100% \| 100% \| 100% \| 100% \|/);
  assert.match(md, /\*\*Gate: passed\.\*\*/);
  assert.match(md, /<details><summary>model-a: per case<\/summary>/);
  const failed = renderReport({ title: 't', runs: 1, cases: [bugCase], scores: [s], gated: true,
    violations: [{ model: 'model-a', metric: 'keptRecall', bound: 'min', limit: 0.5, actual: 0.25 }] });
  assert.match(failed, /Gate: failed[\s\S]*model-a: keptRecall 0\.25 < min 0\.5/);
  assert.doesNotMatch(renderReport({ title: 't', runs: 1, cases: [], scores: [], violations: [], gated: false }), /Gate/);
});
