const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { compareRuns, renderComparison, configStamp, selectionStamp, loadCases, loadSuite, GRADER_VERSION, SCHEMA_VERSION } = require('../dist-test/index.cjs');

const loc = (file) => ({ file, startLine: 10, endLine: 10 });
const bug = (file) => ({ id: file, file, ranges: [{ startLine: 10, endLine: 10 }] });
const cases = [
  { id: 'mined-small', kind: 'mined', bugs: [bug('a.ts')] },
  { id: 'mined-large', kind: 'mined', bugs: ['b.ts', 'c.ts', 'd.ts'].map(bug) },
  { id: 'seeded', kind: 'seeded', bugs: [bug('e.ts')] },
  { id: 'clean', kind: 'clean', bugs: [] },
];
const suite = { version: 1, hash: 'fixture-hash' };
const entry = (name) => ({ name, llm: { provider: 'openai', model: 'x' }, decision: { provider: 'systemone', model: 'y' } });
const make = ({ selected = cases, version = suite, runs = 2, names = ['m'], keep = () => [], over = () => ({}) } = {}) => {
  const ids = selected.map((c) => c.id);
  return {
    schemaVersion: SCHEMA_VERSION,
    suite: version,
    graderVersion: GRADER_VERSION,
    runs,
    cases: ids,
    selection: selectionStamp({}, ids),
    config: configStamp({ models: names.map(entry), runs }),
    results: names.map((model) => ({
      model,
      observations: selected.flatMap((c) => Array.from({ length: runs }, (_, run) => {
        const kept = keep(c, run, model);
        return {
          caseId: c.id, run, status: 'ok', proposed: kept, kept, uncertain: [], ms: 10,
          tokens: { llmIn: 0, llmOut: 0, decisionIn: 0 }, ...over(c, run, model),
        };
      })),
    })),
  };
};
const compare = (a, b, seed) => compareRuns(a, b, cases, suite, seed);
const row = (comparison, metric, model = 'm') => comparison.models.find((m) => m.model === model).metrics.find((r) => r.metric === metric);
const gate = (comparison, metric) => comparison.models[0].gate.tests.find((t) => t.metric === metric);

const hits = (c) => c.bugs.map((b) => loc(b.file));

test('self comparison is paired, deterministic and includes counts and widths', () => {
  const run = make({ keep: (c, n) => n === 0 ? hits(c) : [] });
  const first = compare(run, run, 15);
  assert.deepEqual(first, compare(run, run, 15));
  assert.deepEqual(first.caseCounts, { mined: 2, seeded: 1, clean: 1 });
  assert.equal(first.resamples, 10000);
  for (const metric of ['keptRecall', 'cleanPassRate']) {
    assert.deepEqual(row(first, metric).ci, [0, 0]);
    assert.equal(row(first, metric).label, 'within noise');
    assert.equal(row(first, metric).samples, 10000);
  }
  assert.equal(first.gateFailed, false);
  const report = renderComparison(first);
  assert.match(report, /mined 2, seeded 1, clean 1/);
  assert.match(report, /95% CI \| Width/);
});

test('bootstrap holds strata and run clusters together and rescores pooled bug slots', () => {
  const baseline = make();
  const candidate = make({ keep: (c, run) => c.id === 'mined-large' && run === 0 ? hits(c) : [] });
  // Deliberately stale summary metrics don't enter the calculation.
  candidate.results[0].score = { metrics: { keptRecall: 1 } };
  const recall = row(compare(baseline, candidate), 'keptRecall');
  assert.equal(recall.delta, 3 / 10); // not the mean of case recalls
  // Both mined draws select the large case at the upper endpoint: six hits
  // over 14 slots, including both runs of the seeded case in every draw.
  assert.deepEqual(recall.ci, [0, 6 / 14]);
  assert.equal(recall.width, 6 / 14);
  assert.equal(recall.label, 'within noise');
});

test('both gated metrics can fail; lower-is-better regressions are informational', () => {
  const baseline = make({ runs: 4, keep: hits });
  const missed = compare(baseline, make({ runs: 4 }));
  assert.equal(row(missed, 'keptRecall').label, 'likely worse');
  assert.equal(missed.gateFailed, true);
  assert.equal(gate(missed, 'keptRecall').failure, 'worse');
  const cleanRegression = compare(baseline, make({ runs: 4, keep: (c) => c.kind === 'clean' ? [loc('x.ts')] : hits(c) }));
  assert.equal(gate(cleanRegression, 'cleanPassRate').failure, 'worse');
  assert.equal(row(cleanRegression, 'cleanPassRate').label, 'likely worse');
  assert.equal(cleanRegression.gateFailed, true);
  const slower = make({ runs: 4, keep: hits, over: () => ({ ms: 20 }) });
  const latency = compare(baseline, slower);
  assert.equal(row(latency, 'latency.p50Ms').label, 'likely worse');
  assert.equal(latency.gateFailed, false);
  assert.equal(row(compare(slower, baseline), 'latency.p50Ms').label, 'likely better');
  assert.equal(row(compare(make({ runs: 4 }), baseline), 'keptRecall').label, 'likely better');
});

test('losing a measurable gated metric fails the gate', () => {
  const baseline = make();
  for (const metric of ['keptRecall', 'cleanPassRate']) {
    const candidate = make({ over: (c) => (c.kind === 'clean') === (metric === 'cleanPassRate') ? { status: 'failed' } : {} });
    const result = compare(baseline, candidate);
    assert.equal(row(result, metric).candidate, null);
    assert.equal(row(result, metric).label, 'not measurable');
    assert.equal(gate(result, metric).failure, 'candidate not measurable');
    assert.equal(result.gateFailed, true);
    assert.match(renderComparison(result), /candidate missing; gate failed/);
    assert.equal(compare(candidate, candidate).gateFailed, false);
  }
});

test('failed runs count as misses even when the completed runs have unchanged quality', () => {
  const baseline = make({ runs: 5, keep: hits });
  const candidate = make({ runs: 5, keep: hits, over: (_c, run) => run < 4 ? { status: 'failed' } : {} });
  const result = compare(baseline, candidate);
  for (const metric of ['keptRecall', 'cleanPassRate']) {
    assert.equal(row(result, metric).baseline, 1);
    assert.equal(row(result, metric).candidate, 0.2);
    assert.equal(gate(result, metric).failure, 'worse');
  }
  assert.equal(row(result, 'failureRate').candidate, 0.8);
  assert.equal(result.gateFailed, true);
});

test('gate metrics retain full coverage when a draw contains only failed runs', () => {
  const selected = [cases[0], cases[1], cases[3], { ...cases[3], id: 'other-clean' }];
  const input = make({ selected, keep: hits });
  const candidate = make({ selected, keep: hits, over: (c) =>
    ['mined-large', 'other-clean'].includes(c.id) ? { status: 'failed' } : {},
  });
  const result = compareRuns(input, candidate, selected, suite);
  for (const metric of ['keptRecall', 'cleanPassRate']) {
    assert.equal(row(result, metric).samples, result.resamples);
    assert.equal(row(result, metric).lowCoverage, false);
    assert.deepEqual(row(result, metric).ci, [-1, 0]);
  }
  assert.ok(row(result, 'latency.p50Ms').samples < result.resamples);
});

test('cost and latency metrics are not measured when no run completes', () => {
  const result = compare(make(), make({ over: () => ({ status: 'failed' }) }));
  for (const metric of ['latency.p50Ms', 'latency.p95Ms', 'meanTokens.llmIn', 'meanTokens.llmOut', 'meanTokens.decisionIn', 'meanTokens.total', 'falsePositivesPerRun']) {
    assert.equal(row(result, metric).candidate, null);
    assert.equal(row(result, metric).samples, 0);
    assert.equal(row(result, metric).label, 'not measurable');
  }
});

test('intervals with many undefined resamples are marked low coverage', () => {
  const input = make({ keep: (c) => c.id === 'mined-large' ? hits(c) : [] });
  const result = compare(input, input);
  const precision = row(result, 'precision');
  assert.deepEqual(precision.ci, [0, 0]);
  assert.ok(precision.samples > 7000 && precision.samples < 8000);
  assert.equal(precision.lowCoverage, true);
  assert.equal(row(result, 'keptRecall').lowCoverage, false);
  assert.match(renderComparison(result), /\| precision \|.*within noise \(low coverage\)/);
});

test('entry names align reordered models and config differences are reported', () => {
  const baseline = make({ names: ['a', 'b'], keep: (c, _run, model) => model === 'a' ? hits(c) : [] });
  const candidate = make({ names: ['b', 'a'], keep: (c, _run, model) => model === 'a' ? hits(c) : [] });
  candidate.config.models[1].llm.resolved = ['x-2026-12'];
  candidate.config.models[1].thresholds = { ...candidate.config.models[1].thresholds, keep: 0.8 };
  candidate.gitCommit = 'another-commit';
  const result = compare(baseline, candidate);
  assert.equal(row(result, 'keptRecall', 'a').label, 'within noise');
  assert.equal(row(result, 'keptRecall', 'b').label, 'within noise');
  const report = renderComparison(result);
  assert.match(report, /gitCommit.*another-commit/);
  assert.match(report, /llm.*x-2026-12/);
  assert.match(report, /thresholds.*0\.8/);
  assert.match(report, /config hash also covers settings not shown individually/);
});

test('incompatible and incomplete inputs are refused', () => {
  const base = make();
  assert.throws(() => compare(base, make({ version: { ...suite, hash: 'different' } })), /suite hash mismatch between/);
  assert.throws(() => compareRuns(base, base, cases, { ...suite, hash: 'different' }), /suite hash mismatch with this checkout/);
  assert.throws(() => compare(base, { ...base, suite: undefined }), /missing suite hash/);
  assert.throws(() => compare(base, { ...base, selection: { ...base.selection, filters: { cases: 'x', kind: null } } }), /selection mismatch/);
  assert.throws(() => compare(base, { ...base, selection: undefined }), /selection stamp/);
  assert.throws(() => compare(base, { ...base, graderVersion: GRADER_VERSION + 1 }), /grader version mismatch/);
  const old = { ...base, graderVersion: GRADER_VERSION + 1 };
  assert.throws(() => compare(old, old), /regrade both runs/);
  assert.throws(() => compare(base, { ...base, config: { ...base.config, stages: 2 } }), /single-stage/);
  assert.throws(() => compare(base, make({ names: ['other'] })), /model names differ/);
  assert.throws(() => compare(base, { ...base, config: { ...base.config, hash: undefined } }), /missing or invalid config stamp/);
  assert.throws(() => compare(base, { ...base, config: { ...base.config, models: [{ name: 'm' }] } }), /invalid or duplicate model config stamps/);
  assert.throws(() => compare(base, { ...base, schemaVersion: 999 }), /unsupported results schema/);
  assert.throws(() => compare(base, {}, 0), /not a benchmark results file/);
  const missing = make();
  const observations = missing.results[0].observations;
  observations.pop();
  assert.throws(() => compare(base, missing), /one observation per case and run/);
  observations.push(observations[0]);
  assert.throws(() => compare(base, missing), /duplicate observation/);
});

test('CLI writes JSON and uses 0/1/2 for pass, regression and refusal without keys', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'benchmark-compare-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(__dirname, '..');
  const real = loadSuite(join(root, 'suite.json'));
  const selected = [loadCases(join(root, 'cases')).find((c) => c.kind === 'clean')];
  const baseline = join(dir, 'baseline.json');
  const candidate = join(dir, 'candidate.json');
  const out = join(dir, 'comparison.json');
  writeFileSync(baseline, JSON.stringify(make({ selected, version: real, runs: 4 })));
  writeFileSync(candidate, JSON.stringify(make({ selected, version: real, runs: 4, keep: () => [loc('x.ts')] })));
  const cli = (...args) => spawnSync(process.execPath, [join(root, 'dist-test', 'cli.cjs'), 'compare', ...args], { encoding: 'utf8', env: {} });
  const pass = cli(baseline, baseline, '--seed', '0');
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stdout, /seed 0/);
  const fail = cli(baseline, candidate, '--out', out);
  assert.equal(fail.status, 1, fail.stderr);
  assert.match(fail.stdout, /Regression gate: failed/);
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).gateFailed, true);
  writeFileSync(candidate, JSON.stringify(make({ selected, version: real, runs: 4, over: () => ({ status: 'failed' }) })));
  const failedRuns = cli(baseline, candidate, '--out', out);
  assert.equal(failedRuns.status, 1, failedRuns.stderr);
  assert.match(failedRuns.stdout, /candidate missing; gate failed/);
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).gateFailed, true);
  const refusal = cli(baseline, candidate, '--seed', '-1');
  assert.equal(refusal.status, 2);
  assert.match(refusal.stderr, /unsigned 32-bit integer/);
  const overwrite = cli(baseline, candidate, '--out', candidate);
  assert.equal(overwrite.status, 2);
  assert.match(overwrite.stderr, /overwrite an input/);
  const hardLink = join(dir, 'hard-link.json');
  const symlink = join(dir, 'symlink.json');
  linkSync(baseline, hardLink);
  symlinkSync(candidate, symlink);
  for (const path of [hardLink, symlink]) {
    const alias = cli(baseline, candidate, '--out', path);
    assert.equal(alias.status, 2);
    assert.match(alias.stderr, /overwrite an input/);
  }
  const incompatible = make({ selected, version: { ...real, hash: 'different' }, runs: 4 });
  writeFileSync(candidate, JSON.stringify(incompatible));
  const mismatch = cli(baseline, candidate);
  assert.equal(mismatch.status, 2);
  assert.match(mismatch.stderr, /suite hash mismatch/);
});

test('a different mode, prompt or tool set is named, not only a new hash', () => {
  const baseline = make();
  const candidate = make();
  delete baseline.config.variant;
  candidate.config = { ...candidate.config, promptHash: 'sha256:other', variant: { mode: 'lookup-pi', tools: ['search'], skills: [], label: null } };
  const report = renderComparison(compare(baseline, candidate));
  assert.match(report, /config\.mode: "one-shot" → "lookup-pi"/);
  assert.match(report, /config\.tools: \[\] → \["search"\]/);
  assert.match(report, /config\.promptHash: .*other/);
  assert.doesNotMatch(report, /config\.label/);
});

const spend = (tokens = {}, extra = () => ({})) => make({
  over: (c, run) => ({ tokens: { llmIn: 1000, llmOut: 1000, decisionIn: 1000, ...tokens }, ...extra(c, run) }),
});
const token = (comparison, name) => comparison.models[0].tokens.find((t) => t.metric === `meanTokens.${name}`);
const statuses = (comparison) => comparison.models[0].tokens.map((t) => t.status);

test('a rise in tokens per review warns without touching the gate', () => {
  const result = compare(spend(), spend({ llmOut: 2000 }));
  assert.equal(token(result, 'llmOut').status, 'rose');
  assert.equal(token(result, 'llmOut').change, 1);
  assert.equal(token(result, 'total').status, 'rose');
  assert.equal(token(result, 'llmIn').status, 'no warning');
  assert.equal(row(result, 'meanTokens.total').candidate, 4000);
  assert.equal(result.gateFailed, false);
  assert.match(renderComparison(result), /Tokens per review: ⚠️ WARNING, rose: llmIn \+0\.0%, \*\*llmOut \+100\.0%\*\*/);
});

test('each token count warns from its own threshold', () => {
  for (const [name, under, over] of [['llmIn', 1199, 1200], ['llmOut', 1349, 1350], ['decisionIn', 1149, 1150]]) {
    assert.equal(token(compare(spend(), spend({ [name]: under })), name).status, 'no warning');
    assert.equal(token(compare(spend(), spend({ [name]: over })), name).status, 'rose');
  }
  const all = (n) => spend({ llmIn: n, llmOut: n, decisionIn: n });
  assert.equal(token(compare(all(1000), all(1149)), 'total').status, 'no warning');
  assert.equal(token(compare(all(1000), all(1150)), 'total').status, 'rose');
});

test('no rise, a fall and a noisy rise do not warn', () => {
  for (const candidate of [spend(), spend({ llmIn: 500, llmOut: 500 })]) {
    assert.deepEqual(statuses(compare(spend(), candidate)), Array(4).fill('no warning'));
  }
  // One expensive case in four: a big mean rise, but resamples without it show none.
  const skewed = compare(spend(), spend({}, (c) => c.id === 'mined-small' ? { tokens: { llmIn: 1000, llmOut: 5000, decisionIn: 1000 } } : {}));
  assert.equal(token(skewed, 'llmOut').change, 1);
  assert.equal(token(skewed, 'llmOut').status, 'no warning');
});

test('missing token counts are unknown, never a missing increase', () => {
  const gap = spend({}, (c, run) => c.id === 'clean' && run === 0 ? { tokens: { llmIn: 0, llmOut: 1000, decisionIn: 1000 } } : {});
  for (const result of [compare(spend(), gap), compare(gap, spend())]) {
    assert.deepEqual(statuses(result), ['unknown', 'no warning', 'no warning', 'unknown']);
    assert.equal(row(result, 'meanTokens.total').label, 'not measurable');
    assert.match(renderComparison(result), /Tokens per review: unknown \(missing token counts or no completed run\): llmIn unknown/);
  }
  assert.match(renderComparison(compare(gap, spend({ llmOut: 2000 }))), /WARNING, rose \(some counts unknown\)/);
  assert.deepEqual(statuses(compare(spend(), spend({}, () => ({ status: 'failed' })))), Array(4).fill('unknown'));
});

test('failed runs do not count towards tokens per review', () => {
  const failing = spend({}, (_c, run) => run === 0 ? { status: 'failed', tokens: { llmIn: 0, llmOut: 0, decisionIn: 0 } } : {});
  assert.deepEqual(statuses(compare(spend(), failing)), Array(4).fill('no warning'));
});
