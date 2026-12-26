'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { configStamp, ledgerRows, ledgerKey, loadCases, scoreMetrics, selectionStamp, GRADER_VERSION, SCHEMA_VERSION } = require('../dist-test/index.cjs');

const ROOT = join(__dirname, '..');
const suite = require('../suite.json');
const cases = loadCases(join(ROOT, 'cases'));
const at = (bug) => ({ file: bug.file, startLine: bug.ranges[0].startLine, endLine: bug.ranges[0].endLine });
const noise = { file: 'not-a-file', startLine: 1, endLine: 1 };
/** A result over the current suite, so a suite or grader change needs no new baseline to test. */
const saved = {
  schemaVersion: SCHEMA_VERSION, graderVersion: GRADER_VERSION, generatedAt: '2026-01-01T00:00:00.000Z', gitCommit: 'c', gitDirty: false,
  suite: { version: suite.version, hash: suite.hash }, runs: 3, cases: cases.map((c) => c.id), selection: selectionStamp({}, cases.map((c) => c.id)),
  config: configStamp({ models: [{ name: 'm', llm: { provider: 'openai', model: 'x' }, decision: { provider: 'systemone', model: 'y' } }], runs: 3, stages: 1, fix: 'reported' }),
  results: [{
    model: 'm',
    observations: cases.flatMap((c, i) => [0, 1, 2].map((run) => {
      const hits = c.bugs.map(at);
      const failed = run === 2 && i % 7 === 0;
      return {
        caseId: c.id, run, status: failed ? 'failed' : 'ok', ms: 5, llmCalls: 1, tokens: { llmIn: 1, llmOut: 2, decisionIn: 3 },
        proposed: failed ? [] : [...hits, noise],
        kept: failed ? [] : run === 0 ? hits : i % 5 === 0 ? [noise] : [],
        uncertain: failed || run === 0 ? [] : hits,
      };
    })),
  }],
};
const rows = () => ledgerRows(saved, cases, saved.suite.hash, GRADER_VERSION);
const sum = (list, key) => list.reduce((n, row) => n + row[key], 0);

test('ledger rows sum to the same ratios the scorer reports', () => {
  const all = rows();
  const metrics = scoreMetrics(new Map(cases.map((c) => [c.id, c])), saved.results[0].observations);
  assert.equal(all.length, saved.results[0].observations.length);
  assert.equal(new Set(all.map(ledgerKey)).size, all.length);
  const ok = all.filter((r) => r.status === 'ok');
  assert.equal(sum(ok, 'keptHits') / sum(ok, 'bugs'), metrics.keptRecall);
  assert.equal(sum(ok, 'proposedHits') / sum(ok, 'bugs'), metrics.proposedRecall);
  assert.equal(sum(ok, 'surfacedHits') / sum(ok, 'bugs'), metrics.surfacedRecall);
  assert.equal(1 - sum(ok, 'keptFalse') / sum(ok, 'kept'), metrics.precision);
});

test('a result from another suite or grader is refused', () => {
  assert.throws(() => ledgerRows(saved, cases, 'sha256:other', GRADER_VERSION), /run on suite/);
  assert.throws(() => ledgerRows(saved, cases, saved.suite.hash, GRADER_VERSION + 1), /graded by grader/);
});

test('metrics append adds each trial once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
  const ledger = join(dir, 'trials.jsonl');
  const input = join(dir, 'results.json');
  writeFileSync(input, JSON.stringify(saved));
  const append = () => execFileSync(process.execPath, [join(ROOT, 'dist-test', 'cli.cjs'), 'metrics', 'append', input, '--ledger', ledger], { encoding: 'utf8' });
  try {
    assert.match(append(), new RegExp(`added ${rows().length} of ${rows().length}`));
    assert.match(append(), /added 0 of/);
    assert.equal(readFileSync(ledger, 'utf8').trim().split('\n').length, rows().length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
