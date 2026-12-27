const { test } = require('node:test');
const assert = require('node:assert');
const { mkdtempSync, writeFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  parseMatrix, selectionStamp, configHash, configStamp, gitState, resolvedFrom, canonicalJson, renderReport, reviewRequests,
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
  assert.deepEqual(c, { filters: { cases: null, kind: null }, caseIds: ['x'] });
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

test('the config hash still matches runs made with judge stability off', () => {
  const old = { models: [{ ...entry(), thresholds: { keep: 0.7, drop: 0.3, severity: 0.5 } }], runs: cfg().runs, stages: cfg().stages, fix: cfg().fix, maxFindings: null, stabilityRuns: null };
  assert.equal(configHash(cfg()), `sha256:${createHash('sha256').update(canonicalJson(old)).digest('hex')}`);
});

test('config stamp records resolved model ids without hashing them', () => {
  const stamp = configStamp(cfg(), { m: { llm: ['a-2026-01-01'], decision: ['b-2026-02-02'] } });
  assert.deepEqual(stamp.models[0].llm.resolved, ['a-2026-01-01']);
  assert.deepEqual(stamp.models[0].decision.resolved, ['b-2026-02-02']);
  assert.equal(stamp.hash, configHash(cfg()));
  assert.equal(stamp.maxFindings, null);
  assert.deepEqual(configStamp(cfg()).models[0].llm.resolved, []);
});

test('default thresholds are stamped and hashed as the ones in effect', () => {
  const effective = configStamp(cfg()).models[0].thresholds;
  assert.deepEqual(effective, { keep: 0.7, drop: 0.3, severity: 0.5 });
  assert.equal(configHash(cfg()), configHash(cfg({ thresholds: effective })));
});

test('resolved ids are gathered from every observation', () => {
  const o = (llm, decision) => ({ resolvedModels: { llm, decision } });
  assert.deepEqual(resolvedFrom([o(['b'], ['j1']), {}, o(['a', 'b'], ['j2'])]), { llm: ['a', 'b'], decision: ['j1', 'j2'] });
});

test('the report carries the suite, selection and config stamp', () => {
  const stamp = {
    schemaVersion: 1,
    suite: { version: 1, hash: 'sha256:abc' },
    selection: selectionStamp({ kind: 'mined' }, ['a']),
    config: configStamp(cfg()),
    gitCommit: 'deadbeef',
  };
  const md = renderReport({ title: 'T', runs: 1, cases: [], scores: [], violations: [], gated: false, stamp });
  assert.match(md, /Schema v1/);
  assert.match(md, /suite v1 \(sha256:abc\)/);
  assert.match(md, /kind mined/);
  assert.match(md, /→ 1 cases: a/);
  assert.match(md, new RegExp(configHash(cfg())));
  assert.match(md, /Commit deadbeef/);
});

test('git state marks uncommitted changes and is omitted outside a checkout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'benchmark-git-'));
  assert.equal(gitState(dir), undefined);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'f'), 'one');
  git('init', '-q');
  git('add', 'f');
  git('commit', '-qm', 'one', '--no-gpg-sign');
  assert.match(gitState(dir).gitCommit, /^[0-9a-f]{40}$/);
  assert.equal(gitState(dir).gitDirty, false);
  writeFileSync(join(dir, 'f'), 'two');
  assert.equal(gitState(dir).gitDirty, true);
});

test('the CLI gets past stamping when started outside a git checkout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'benchmark-cli-'));
  const models = join(dir, 'models.json');
  writeFileSync(models, JSON.stringify({ models: [entry()] }));
  const r = spawnSync(process.execPath, [join(__dirname, '..', 'dist-test', 'cli.cjs'), '--models', models, '--log-dir', join(dir, 'logs')], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /A is not set/);
});

test('config stamp records the reasoning effort and a prompt hash outside the config hash', () => {
  const stamp = configStamp(cfg({ llm: { ...entry().llm, options: { reasoningEffort: 'high' } } }));
  assert.equal(stamp.models[0].reasoningEffort, 'high');
  assert.match(stamp.promptHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(configStamp(cfg()).promptHash, stamp.promptHash);
});

test('mode changes the config hash and the prompt hash; one-shot keeps its old config hash', () => {
  const agentic = { ...cfg(), mode: 'lookup-pi' };
  assert.equal(configHash({ ...cfg(), mode: 'one-shot' }), configHash(cfg()));
  assert.notEqual(configHash(agentic), configHash(cfg()));
  assert.notEqual(configStamp(agentic).promptHash, configStamp(cfg()).promptHash);
});

test('the prompt hash covers the triage, proposer and judge requests', () => {
  const one = JSON.stringify(reviewRequests());
  for (const text of [/How risky is this change/, /support the claim, with evidence visible/, /Report only blocker or major issues/, /Report every issue you can support/, /Review this change for correctness bugs/, /How severe is this finding/]) assert.match(one, text);
  assert.doesNotMatch(one, /citedCode/);
  assert.match(JSON.stringify(reviewRequests('lookup-pi')), /citedCode/);
});
