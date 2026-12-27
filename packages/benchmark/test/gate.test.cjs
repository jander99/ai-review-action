const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  assertBaselineCurrent, compareRuns, configStamp, ledgerRows, loadCases, loadSuite, poolResults, regrade, renderComparison, selectionStamp,
  GRADER_VERSION, SCHEMA_VERSION,
} = require('../dist-test/index.cjs');

const root = join(__dirname, '..');
const loc = (file) => ({ file, startLine: 10, endLine: 10 });
const bugCase = (id, files = [`${id}.ts`]) => ({ id, kind: 'mined', bugs: files.map((file) => ({ id: file, file, ranges: [{ startLine: 10, endLine: 10 }] })) });
const clean = (id) => ({ id, kind: 'clean', bugs: [] });
const cases = [
  ...Array.from({ length: 20 }, (_, i) => bugCase(`bug-${i}`)),
  ...Array.from({ length: 11 }, (_, i) => clean(`clean-${i}`)),
];
const suite = { version: 1, hash: 'h', tiers: { release: cases.map((c) => c.id) } };
const entry = { name: 'm', llm: { provider: 'openai', model: 'x' }, decision: { provider: 'systemone', model: 'y' } };

const hits = (c) => c.bugs.map((b) => loc(b.file));
/** Every bug caught, every clean case quiet, but for one bug that varies. */
const usual = (c, run) => c.id === 'bug-19' && run % 3 === 0 ? [] : hits(c);
/** Loses three always-caught bugs and breaks two clean cases. */
const worse = (c, run) => ['bug-0', 'bug-1', 'bug-2'].includes(c.id) ? [] : ['clean-0', 'clean-1'].includes(c.id) ? [loc('x.ts')] : usual(c, run);

let made = 0;
/** A fresh run: its times differ from every other one made here. */
const make = ({ selected = cases, version = suite, runs = 3, keep = usual, resolved, over = () => ({}), ...extra } = {}) => {
  const ids = selected.map((c) => c.id);
  const stamp = configStamp({ models: [entry], runs, stages: 1, fix: 'reported' }, resolved);
  made += 1;
  return {
    schemaVersion: SCHEMA_VERSION, graderVersion: GRADER_VERSION, generatedAt: `2026-01-01T00:00:00.${made}Z`, gitCommit: 'abc', gitDirty: false,
    suite: { version: version.version, hash: version.hash }, runs, cases: ids, selection: selectionStamp({ tier: 'release' }, ids), config: stamp,
    results: [{
      model: 'm',
      observations: selected.flatMap((c) => Array.from({ length: runs }, (_, run) => {
        const kept = keep(c, run);
        return { caseId: c.id, run, status: 'ok', proposed: kept, kept, uncertain: [], ms: made * 1000 + run, llmCalls: 1, tokens: { llmIn: 0, llmOut: 0, decisionIn: 0 }, ...over(c, run) };
      })),
    }],
    ...extra,
  };
};
const pool = (n, options) => poolResults(Array.from({ length: n }, () => make(options)));
const gate = (a, b, selected = cases) => compareRuns(a, b, selected, suite).models[0].gate;
const failures = (g) => g.tests.filter((t) => t.failure).map((t) => t.metric);

test('losing three always-caught bugs and breaking two clean cases fails the gate', () => {
  for (const baseline of [make(), pool(3)]) {
    const result = compareRuns(baseline, make({ keep: worse }), cases, suite);
    assert.equal(result.gateFailed, true);
    assert.deepEqual(failures(result.models[0].gate), ['keptRecall', 'cleanPassRate']);
    // The case bootstrap, which used to gate, calls both within noise.
    for (const metric of ['keptRecall', 'cleanPassRate']) {
      assert.equal(result.models[0].metrics.find((r) => r.metric === metric).label, 'within noise');
    }
  }
  const pooled = compareRuns(pool(3), make({ keep: worse }), cases, suite);
  assert.deepEqual(pooled.models[0].gate.brokenCleanCases, ['clean-0', 'clean-1']);
  const report = renderComparison(pooled);
  assert.match(report, /Runs per case: baseline 9, candidate 3/);
  assert.match(report, /Gate keptRecall: p = .*gate failed/);
  assert.match(report, /broken clean cases: clean-0, clean-1; gate failed/);
  assert.match(report, /estimate the change on new code and do not gate/);
});

test('identical runs pass, with any seed and the same p-values every time', () => {
  const baseline = pool(3);
  const candidate = make();
  const result = compareRuns(baseline, candidate, cases, suite, 1);
  assert.equal(result.gateFailed, false);
  assert.deepEqual(result.models[0].gate.brokenCleanCases, []);
  assert.deepEqual(result.models[0].gate, compareRuns(baseline, candidate, cases, suite, 2).models[0].gate);
  assert.equal(gate(candidate, candidate).tests.some((t) => t.failure), false);
});

test('the p-value is the exact share of shuffles of whole runs, for unequal run counts', () => {
  const two = [bugCase('two', ['a.ts', 'b.ts'])];
  // The baseline catches both bugs in every run; the candidate misses both in its 2.
  const candidate = make({ selected: two, runs: 2, keep: () => [] });
  const recall = (runs) => gate(make({ selected: two, runs, keep: hits }), candidate, two).tests[0];
  // Runs move whole, so 8 + 2 runs give 1 of C(10, 2) = 45 shuffles, not 1 of C(20, 4).
  assert.ok(Math.abs(recall(8).pValue - 1 / 45) < 1e-12);
  assert.equal(recall(8).failure, 'worse');
  assert.ok(Math.abs(recall(9).pValue - 1 / 55) < 1e-12);
  // 1 of C(8, 2) = 28 shuffles cannot reach 0.025.
  assert.deepEqual([recall(6).pValue, recall(6).failure], [null, null]);
});

test('too few runs for significance are not measurable, not a failure', () => {
  const selected = [bugCase('only'), clean('quiet')];
  const result = compareRuns(make({ selected, runs: 1, keep: hits }), make({ selected, runs: 1, keep: (c) => c.bugs.length ? [] : [loc('x.ts')] }), selected, suite);
  assert.deepEqual(result.models[0].gate.tests.map((t) => [t.pValue, t.failure]), [[null, null], [null, null]]);
  assert.equal(result.models[0].gate.brokenCleanCases, null);
  assert.equal(result.gateFailed, false);
  assert.match(renderComparison(result), /Gate keptRecall: not measurable/);
});

test('one clean case that always passed fails the gate only when it fails twice, with enough baseline runs', () => {
  const breaking = (runs) => (c, run) => c.id === 'clean-3' && run < runs ? [loc('x.ts')] : usual(c, run);
  const baseline = pool(3);
  assert.deepEqual(gate(baseline, make({ keep: breaking(1) })).brokenCleanCases, []);
  const result = compareRuns(baseline, make({ keep: breaking(2) }), cases, suite);
  assert.deepEqual(result.models[0].gate.brokenCleanCases, ['clean-3']);
  assert.deepEqual(failures(result.models[0].gate), []);
  assert.equal(result.gateFailed, true);
  // A failed run is a miss here too.
  assert.deepEqual(gate(baseline, make({ over: (c, run) => c.id === 'clean-3' && run < 2 ? { status: 'failed' } : {} })).brokenCleanCases, ['clean-3']);
  // Failed once in the baseline: it did not always pass.
  const flaky = poolResults([make({ keep: breaking(1) }), make(), make()]);
  assert.deepEqual(gate(flaky, make({ keep: breaking(3) })).brokenCleanCases, []);
  // Too few baseline runs for this candidate: 3 candidate runs need 9.
  assert.equal(gate(pool(2), make({ keep: breaking(2) })).brokenCleanCases, null);
  assert.equal(gate(baseline, pool(2, { keep: breaking(2) })).brokenCleanCases, null);
  assert.match(renderComparison(compareRuns(pool(2), make(), cases, suite)), /broken clean cases: not measurable \(needs 9\+ baseline runs\)/);
});

test('a pool renumbers runs, and reads like any other baseline', () => {
  const inputs = [make(), make(), make()];
  const pooled = poolResults(inputs);
  assert.equal(pooled.runs, 9);
  assert.equal(pooled.config.runs, 9);
  assert.equal(pooled.config.hash, inputs[0].config.hash);
  assert.deepEqual(pooled.pooledFrom, inputs.map((r) => r.generatedAt));
  assert.equal(pooled.results[0].observations.length, 9 * cases.length);
  assert.doesNotThrow(() => assertBaselineCurrent(pooled, suite, 3, ['m'], { mode: 'one-shot', tier: 'release' }));
  assert.throws(() => assertBaselineCurrent(make(), suite, 4, ['m'], { mode: 'one-shot', tier: 'release' }), /3 runs per case, the release run uses 4/);
  // A pool can grow, and survives a regrade.
  assert.equal(poolResults([pooled, make()]).runs, 12);
  const regraded = regrade(pooled, cases, suite, { title: 't' }).results;
  assert.deepEqual(regraded.pooledFrom, pooled.pooledFrom);
  assert.throws(() => ledgerRows(pooled, cases, suite.hash, GRADER_VERSION), /pools several runs/);
});

test('pooling refuses runs that are not repeats of one config', () => {
  const base = make();
  const refuses = (other, reason) => assert.throws(() => poolResults([base, other]), reason);
  assert.throws(() => poolResults([base]), /at least two/);
  refuses(make({ version: { ...suite, hash: 'other' } }), /differs from input 1 in suite hash/);
  refuses(make({ graderVersion: GRADER_VERSION + 1 }), /grader version/);
  refuses(make({ selected: cases.slice(1) }), /tier or case selection/);
  refuses({ ...make(), selection: selectionStamp({ tier: 'smoke' }, base.cases) }, /tier or case selection/);
  refuses(make({ resolved: { m: { llm: ['x-2'], decision: [] } } }), /resolved models/);
  refuses(make({ runs: 2 }), /config/);
  refuses({ ...make(), config: { ...base.config, promptHash: 'sha256:other' } }, /in config/);
  refuses(make({ gitCommit: 'def' }), /git commit/);
  refuses(make({ replayedFrom: {} }), /replays saved proposals/);
  refuses(make({ thresholdsFrom: {} }), /new thresholds/);
  refuses(make({ violations: ['low recall'] }), /gate violation/);
  refuses(base, /repeats a run/);
  refuses({ ...base, generatedAt: 'later' }, /repeats a run/);
  refuses(regrade(base, cases, suite, { title: 't' }).results, /repeats a run/);
  assert.throws(() => poolResults([poolResults([base, make()]), base]), /repeats a run/);
});

test('CLI pools runs into a baseline that compare reads', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'benchmark-pool-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const version = loadSuite(join(root, 'suite.json'));
  const selected = loadCases(join(root, 'cases')).filter((c) => c.kind === 'clean').slice(0, 6);
  const write = (name, value) => {
    writeFileSync(join(dir, name), JSON.stringify(value));
    return join(dir, name);
  };
  const first = write('a.json', make({ selected, version, keep: () => [] }));
  const second = write('b.json', make({ selected, version, keep: () => [] }));
  const candidate = write('c.json', make({ selected, version, keep: () => [loc('x.ts')] }));
  const out = join(dir, 'pooled.json');
  const cli = (...args) => spawnSync(process.execPath, [join(root, 'dist-test', 'cli.cjs'), ...args], { encoding: 'utf8', env: {} });
  const pooled = cli('baseline', 'pool', first, second, '--out', out);
  assert.equal(pooled.status, 0, pooled.stderr);
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).runs, 6);
  assert.match(cli('baseline', 'pool', first, second).stderr, /needs --out/);
  assert.match(cli('baseline', 'pool', first, '--out', out).stderr, /usage/);
  assert.match(cli('baseline', 'pool', first, second, '--out', second).stderr, /overwrite/);
  assert.match(cli('baseline', 'pool', first, first, '--out', out).stderr, /repeats a run/);
  const compared = cli('compare', out, candidate);
  assert.equal(compared.status, 1, compared.stderr);
  assert.match(compared.stdout, /Regression gate: failed/);
});
