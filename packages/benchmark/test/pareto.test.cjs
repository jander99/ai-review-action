'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { historyRuns, historyReport, paretoProfiles, paretoReport, paretoChart, trialCost } = require('../dist-test/index.cjs');

const prices = { m: { input: 1, cachedInput: 0.1, output: 10 }, j: { input: 2 } };
const row = (over = {}) => ({
  runId: 'r', suite: 'sha256:aaaaaa', grader: 1, llmModel: 'm', effort: 'low', promptHash: null, decisionModel: 'j',
  thresholds: { keep: 0.7, drop: 0.3, severity: 0.5 }, maxOutputTokens: null, caseId: 'c', kind: 'mined', status: 'ok', ms: 1000,
  llmIn: 1000, llmOut: 100, llmCachedIn: null, decisionIn: 500, bugs: 2, proposedHits: 1, keptHits: 1, kept: 2, keptFalse: 1, ...over,
});

test('cost bills cached input at its rate and is unknown without a price', () => {
  assert.equal(trialCost(row({ llmCachedIn: 600 }), prices), (400 + 60 + 1000 + 1000) / 1e6);
  assert.ok(Number.isNaN(trialCost(row({ llmModel: 'other' }), prices)));
});

test('a dominated profile is off the frontier, trade-offs stay on it', () => {
  const rows = [
    row(),
    row({ effort: 'high', keptHits: 2, llmOut: 1000 }),
    row({ effort: 'max', keptHits: 1, llmOut: 5000 }),
  ];
  const profiles = paretoProfiles(rows, 'costPerTrial', 'keptRecall', prices);
  const on = Object.fromEntries(profiles.map((p) => [p.name.split(' ')[1], p.onFrontier]));
  assert.deepEqual(on, { low: true, high: true, max: false });
  assert.equal(profiles[0].values.keptRecall.value, 1);
});

test('ratios are of sums, and suites are never compared with each other', () => {
  const rows = [row({ caseId: 'a', bugs: 1, keptHits: 1 }), row({ caseId: 'b', bugs: 3, keptHits: 0 }), row({ suite: 'sha256:bbbbbb', keptHits: 2 })];
  const profiles = paretoProfiles(rows, 'costPerTrial', 'keptRecall', prices);
  assert.equal(profiles.length, 2);
  assert.ok(profiles.every((p) => p.onFrontier));
  assert.equal(profiles[0].values.keptRecall.value, 0.25);
  assert.match(paretoReport(profiles, 'costPerTrial', 'keptRecall'), /★/);
  assert.match(paretoChart(profiles, 'costPerTrial', 'keptRecall'), /<svg/);
});

test('variants are kept apart, and rows without one are one-shot', () => {
  const rows = [row(), row({ mode: 'one-shot', tools: [], skills: [], label: null }), row({ mode: 'agent', tools: ['search'] })];
  const names = paretoProfiles(rows, 'costPerTrial', 'keptRecall', prices).map((p) => `${p.trials} ${p.name}`);
  assert.equal(names.length, 2);
  assert.ok(names.some((n) => n.startsWith('2 ') && n.includes('one-shot')));
  assert.ok(names.some((n) => n.includes('agent +search')));
});

test('history orders runs and pairs cases to judge each change', () => {
  const run = (runId, generatedAt, keptHits, extra = {}) => ['a', 'b', 'c'].map((caseId) => row({ runId, generatedAt, gitCommit: runId, caseId, keptHits, ...extra }));
  const runs = historyRuns([...run('three', '2026-03', 1, { label: 'x' }), ...run('one', '2026-01', 1), ...run('two', '2026-02', 2)], 'keptRecall', prices);
  assert.deepEqual(runs.map((r) => r.commit), ['one', 'two', 'three']);
  assert.deepEqual(runs.map((r) => r.change && r.change.verdict), [null, 'better', 'worse']);
  assert.equal(runs[1].change.value, 0.5);
  assert.match(historyReport(runs, 'keptRecall'), /\+0\.5 \[0\.5, 0\.5\] better/);
});

test('a label cannot break the report table', () => {
  const report = paretoReport(paretoProfiles([row({ label: 'a|b\\c\nd' })], 'costPerTrial', 'keptRecall', prices), 'costPerTrial', 'keptRecall');
  assert.ok(report.includes('"a\\|b\\\\c d"'));
});

test('runs over the same cases share history across suite versions', () => {
  const run = (runId, suite, hash, tier = 'release') => ['a', 'b'].map((caseId) => row({ runId, generatedAt: runId, suite, caseId, caseHash: hash + caseId, tier }));
  const same = historyRuns([...run('1', 'sha256:aaaaaa', 'h'), ...run('2', 'sha256:bbbbbb', 'h')], 'keptRecall', prices);
  assert.equal(same[0].group, same[1].group);
  assert.ok(same[1].change);
  const edited = historyRuns([...run('1', 'sha256:aaaaaa', 'h'), ...run('2', 'sha256:aaaaaa', 'other')], 'keptRecall', prices);
  assert.notEqual(edited[0].group, edited[1].group);
  assert.equal(edited[1].change, null);
});
