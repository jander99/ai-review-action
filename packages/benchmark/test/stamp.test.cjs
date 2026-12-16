const { test } = require('node:test');
const assert = require('node:assert');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  parseMatrix, selectionStamp, configHash, configStamp, gitCommit, canonicalJson, renderReport,
} = require('../dist-test/index.cjs');

const entry = (over = {}) => ({
  name: 'm',
  llm: { provider: 'openai', model: 'a-latest', apiKeyEnv: 'A' },
  decision: { provider: 'systemone', model: 'b-latest', apiKeyEnv: 'B' },
  ...over,
});
const matrix = (m) => parseMatrix({ models: [m] }).models;
const cfg = (over = {}) => ({ models: matrix(entry(over)), runs: 3, stages: 1, fix: 'reported', maxFindings: undefined });

test('canonical JSON sorts keys so equal configs hash equally', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } }), canonicalJson({ a: { c: [3, { e: 5, f: 4 }], d: 2 }, b: 1 }));
});

test('selection stamps differ when only a filter differs', () => {
  const a = selectionStamp({ cases: 'mined' }, ['x']);
  const b = selectionStamp({ kind: 'mined' }, ['x']);
  const c = selectionStamp({}, ['x']);
  assert.notDeepEqual(a, b);
  assert.notDeepEqual(a, c);
  assert.deepEqual(c, { tier: null, filters: { cases: null, kind: null }, caseIds: ['x'] });
  assert.equal(selectionStamp({ tier: 'smoke' }, ['x']).tier, 'smoke');
});

test('config hash leaves out gate limits but sees everything that changes results', () => {
  const gated = (min) => cfg({ gate: { min: { keptRecall: min } } });
  assert.equal(configHash(gated(0.1)), configHash(gated(0.9)));
  assert.notEqual(configHash(cfg()), configHash({ ...cfg(), runs: 2 }));
  assert.notEqual(configHash(cfg()), configHash({ ...cfg(), stages: 2 }));
  assert.notEqual(configHash(cfg()), configHash({ ...cfg(), maxFindings: 5 }));
  assert.notEqual(configHash(cfg()), configHash({ ...cfg(), fix: 'none' }));
  assert.notEqual(configHash(cfg()), configHash({ ...cfg(), models: matrix(entry({ thresholds: { keep: 0.9 } })) }));
  assert.notEqual(configHash(cfg()), configHash({ ...cfg(), models: matrix(entry({ maxOutputTokens: 1234 })) }));
});

test('config stamp records resolved model ids without hashing them', () => {
  const stamp = configStamp(cfg(), { m: ['a-2026-01-01'] });
  assert.deepEqual(stamp.models[0].llm.resolved, ['a-2026-01-01']);
  assert.equal(stamp.hash, configHash(cfg()));
  assert.equal(stamp.maxFindings, null);
  assert.deepEqual(configStamp(cfg()).models[0].llm.resolved, []);
});

test('the report carries the suite, selection and config stamp', () => {
  const stamp = {
    schemaVersion: 1,
    suite: { version: 1, hash: 'sha256:abc' },
    selection: selectionStamp({ tier: 'smoke' }, ['a']),
    config: configStamp(cfg()),
    gitCommit: 'deadbeef',
  };
  const md = renderReport({ title: 'T', runs: 1, cases: [], scores: [], violations: [], gated: false, stamp });
  assert.match(md, /Schema v1/);
  assert.match(md, /suite v1 \(sha256:abc\)/);
  assert.match(md, /tier smoke/);
  assert.match(md, /→ 1 cases: a/);
  assert.match(md, new RegExp(configHash(cfg())));
  assert.match(md, /Commit deadbeef/);
});

test('git commit is recorded inside a checkout and omitted outside one', () => {
  assert.match(gitCommit(join(__dirname, '..')) ?? '', /^[0-9a-f]{7,40}$/);
  const dir = mkdtempSync(join(tmpdir(), 'benchmark-nogit-'));
  assert.equal(gitCommit(dir), undefined);
});

test('the CLI starts outside a git checkout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'benchmark-cli-'));
  const r = spawnSync(process.execPath, [join(__dirname, '..', 'dist-test', 'cli.cjs'), '--models', join(dir, 'missing.json')], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 2, r.stderr);
  assert.ok(!/git/i.test(r.stderr), r.stderr);
});
