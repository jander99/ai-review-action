'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { ledgerRows, ledgerKey, loadCases, scoreMetrics, GRADER_VERSION } = require('../dist-test/index.cjs');

const ROOT = join(__dirname, '..');
const baseline = require('../baseline.json');
const cases = loadCases(join(ROOT, 'cases'));
const rows = () => ledgerRows(baseline, cases, baseline.suite.hash, GRADER_VERSION);
const sum = (list, key) => list.reduce((n, row) => n + row[key], 0);

test('ledger rows sum to the same ratios the scorer reports', () => {
  const all = rows();
  const metrics = scoreMetrics(new Map(cases.map((c) => [c.id, c])), baseline.results[0].observations);
  assert.equal(all.length, baseline.results[0].observations.length);
  assert.equal(new Set(all.map(ledgerKey)).size, all.length);
  const ok = all.filter((r) => r.status === 'ok');
  assert.equal(sum(ok, 'keptHits') / sum(ok, 'bugs'), metrics.keptRecall);
  assert.equal(sum(ok, 'proposedHits') / sum(ok, 'bugs'), metrics.proposedRecall);
  assert.equal(sum(ok, 'surfacedHits') / sum(ok, 'bugs'), metrics.surfacedRecall);
  assert.equal(1 - sum(ok, 'keptFalse') / sum(ok, 'kept'), metrics.precision);
});

test('a result from another suite or grader is refused', () => {
  assert.throws(() => ledgerRows(baseline, cases, 'sha256:other', GRADER_VERSION), /run on suite/);
  assert.throws(() => ledgerRows(baseline, cases, baseline.suite.hash, GRADER_VERSION + 1), /graded by grader/);
});

test('metrics append adds each trial once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
  const ledger = join(dir, 'trials.jsonl');
  const append = () => execFileSync(process.execPath, [join(ROOT, 'dist-test', 'cli.cjs'), 'metrics', 'append', join(ROOT, 'baseline.json'), '--ledger', ledger], { encoding: 'utf8' });
  try {
    assert.match(append(), new RegExp(`added ${rows().length} of ${rows().length}`));
    assert.match(append(), /added 0 of/);
    assert.equal(readFileSync(ledger, 'utf8').trim().split('\n').length, rows().length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
