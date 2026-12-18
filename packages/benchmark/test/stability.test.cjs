const { test } = require('node:test');
const assert = require('node:assert');
const { join } = require('node:path');
const {
  summarizeStability, runStability, measureStability, judgeCalls, loadStabilityFixtures, readStabilityEntries, stabilityFixturesDir,
  renderReport, renderStability, parseMatrix, checkGate, checkStabilityGate, loadSuite, assertSuite, readCaseEntries, suiteHash, createRunLog,
} = require('../dist-test/index.cjs');
const { parseArgs, stabilityRunsFor } = require('../dist-test/cli.cjs');
const { mkdtempSync, readFileSync, readdirSync } = require('node:fs');
const { tmpdir } = require('node:os');

const ROOT = join(__dirname, '..');
const fixtures = loadStabilityFixtures(stabilityFixturesDir(ROOT));
const THRESHOLDS = { keep: 0.7, drop: 0.3, severity: 0.5 };

test('summarizeStability counts flips, uncertainty and failures', () => {
  const runs = [
    { fixture: 'a', findingId: 'F1', pSupported: 0.8, verdict: 'keep' },
    { fixture: 'a', findingId: 'F1', pSupported: 0.2, verdict: 'drop' },
    { fixture: 'a', findingId: 'F2', pSupported: 0.5, verdict: 'uncertain' },
    { fixture: 'a', findingId: 'F2', pSupported: 0.5, verdict: 'uncertain' },
  ];
  const failures = [{ fixture: 'a', findingId: 'F3', message: 'rate limited' }];
  const expected = { 'a/F1': 'supported', 'a/F2': 'borderline', 'a/F3': 'unsupported' };
  const r = summarizeStability({ runs, failures, expected, runsPerFinding: 2 });
  assert.equal(r.keepDropFlipRate, 0.5); // F3 has no verdicts, so it is not in the denominator
  assert.equal(r.uncertainRate, 0.5);
  assert.equal(r.calls, 5);
  assert.equal(r.failed, 1);
  assert.equal(r.byExpected.supported.keep, 1);
  assert.equal(r.byExpected.borderline.uncertain, 2);
  const [f1, , f3] = r.findings;
  assert.deepEqual({ mean: f1.pSupported.mean, min: f1.pSupported.min, max: f1.pSupported.max }, { mean: 0.5, min: 0.2, max: 0.8 });
  assert.ok(Math.abs(f1.pSupported.sd - 0.3) < 1e-9, `sd ${f1.pSupported.sd}`);
  assert.equal(f3.pSupported, null);
  assert.equal(f3.failed, 1);
});

test('with nothing judged the rates are null, not zero', () => {
  const r = summarizeStability({ runs: [], failures: [{ fixture: 'a', findingId: 'F', message: 'x' }], expected: { 'a/F': 'supported' }, runsPerFinding: 1 });
  assert.equal(r.keepDropFlipRate, null);
  assert.equal(r.uncertainRate, null);
});

test('the fixtures are ten commits of three findings, self-contained', () => {
  assert.equal(fixtures.length, 10);
  for (const f of fixtures) {
    assert.equal(f.findings.length, 3);
    assert.ok(f.diff.length > 0 && Object.keys(f.files).length > 0);
    for (const finding of f.findings) assert.ok(['supported', 'unsupported', 'borderline'].includes(finding.expected));
  }
  assert.equal(judgeCalls(fixtures, 20), 600);
});

const decisions = (answer) => ({
  provider: 'fake',
  capabilities: {},
  calls: 0,
  async decide(req) {
    this.calls += 1;
    return answer(req, this.calls);
  },
});
const judged = (pTrue) => ({ answers: { supported: { type: 'noul', pTrue }, severity: { type: 'choice', probabilities: { major: 1 } } }, usage: { inputTokens: 1 } });

test('runStability judges every finding the requested number of times', async () => {
  const client = decisions(() => judged(0.95));
  const out = await runStability(client, fixtures.slice(0, 2), { runs: 3, pool: 2, thresholds: THRESHOLDS });
  assert.equal(client.calls, 2 * 3 * 3);
  assert.equal(out.runs.length, 18);
  assert.equal(out.failures.length, 0);
  assert.ok(out.runs.every((r) => r.verdict === 'keep'));
  assert.equal(Object.keys(out.expected).length, 6);
});

test('failed judge calls are counted and reported, not dropped', async () => {
  const client = decisions((_req, n) => {
    if (n % 2 === 0) throw new Error('rate limited');
    return judged(0.95);
  });
  const result = await measureStability(client, fixtures.slice(0, 1), { runs: 2, pool: 1, thresholds: THRESHOLDS });
  assert.equal(result.report.calls, 6);
  assert.equal(result.report.failed, 3);
  assert.equal(result.failures[0].message, 'rate limited');
  assert.equal(result.runs.length + result.failures.length, 6);
  assert.match(renderStability([{ model: 'm', report: result.report }]).join('\n'), /Failed judge calls:\*\* m 3 of 6/);
});

test('a flipping judge shows up as a keep/drop flip', async () => {
  const client = decisions((_req, n) => judged(n % 2 ? 0.95 : 0.05));
  const result = await measureStability(client, fixtures.slice(0, 1), { runs: 2, pool: 1, thresholds: THRESHOLDS });
  assert.ok(result.report.keepDropFlipRate > 0);
});

test('fixtures feed the suite hash', () => {
  const casesDir = join(ROOT, 'cases');
  const suite = loadSuite(join(ROOT, 'suite.json'));
  const entries = readStabilityEntries(stabilityFixturesDir(ROOT));
  assert.equal(entries.length, 10);
  assert.ok(entries.every((e) => e.id.startsWith('stability/')));
  assertSuite(suite, readCaseEntries(casesDir), entries);
  const changed = entries.map((e, i) => (i === 0 ? { ...e, bytes: Buffer.concat([e.bytes, Buffer.from(' ')]) } : e));
  assert.throws(() => assertSuite(suite, readCaseEntries(casesDir), changed), /bump the suite version/);
  assert.throws(() => assertSuite(suite, readCaseEntries(casesDir)), /bump the suite version/);
  assert.notEqual(suiteHash([...readCaseEntries(casesDir)]), suite.hash);
});

test('stability options: repeat count defaults, pool, retries and the off switch', () => {
  assert.equal(stabilityRunsFor(parseArgs([])), 3);
  assert.equal(stabilityRunsFor(parseArgs(['--tier', 'release'])), 20);
  assert.equal(stabilityRunsFor(parseArgs(['--tier', 'release', '--stability-runs', '5'])), 5);
  const a = parseArgs(['--stability-pool', '2', '--stability-max-retries', '4']);
  assert.equal(a.stabilityPool, 2);
  assert.equal(a.stabilityMaxRetries, 4);
  assert.equal(a.stability, true);
  assert.equal(parseArgs(['--no-stability']).stability, false);
  assert.throws(() => parseArgs(['--stability-runs', '0']), /positive integer/);
});

const model = (gate) => ({ name: 'm', llm: { provider: 'p', model: 'x', apiKeyEnv: 'K' }, decision: { provider: 'p', model: 'y', apiKeyEnv: 'K' }, gate });

test('a flip-rate limit needs the repeat count it was set for', () => {
  assert.throws(() => parseMatrix({ models: [model({ max: { keepDropFlipRate: 0.1 } })] }), /stabilityRuns is required/);
  assert.throws(() => parseMatrix({ models: [model({ min: { keepDropFlipRate: 0.1 }, stabilityRuns: 3 })] }), /not a gateable metric/);
  const [entry] = parseMatrix({ models: [model({ max: { keepDropFlipRate: 0.1 }, stabilityRuns: 20 })] }).models;
  assert.deepEqual(checkStabilityGate(entry, { runs: 20, keepDropFlipRate: 0.05, calls: 600, failed: 0 }), []);
  assert.equal(checkStabilityGate(entry, { runs: 20, keepDropFlipRate: 0.2, calls: 600, failed: 0 })[0].metric, 'keepDropFlipRate');
  assert.equal(checkStabilityGate(entry, { runs: 20, keepDropFlipRate: null, calls: 600, failed: 0 })[0].metric, 'keepDropFlipRate');
  const wrong = checkStabilityGate(entry, { runs: 3, keepDropFlipRate: 0, calls: 90, failed: 0 });
  assert.deepEqual(wrong.map((v) => [v.metric, v.bound, v.limit, v.actual]), [['stabilityRuns', 'equal', 20, 3]]);
  assert.equal(checkStabilityGate(entry, undefined)[0].actual, null);
  assert.deepEqual(checkStabilityGate(parseMatrix({ models: [model(undefined)] }).models[0], undefined), []);
  // the review gate leaves the flip rate to the stability gate
  assert.deepEqual(checkGate(entry, { metrics: {} }), []);
});

test('the report has a Judge stability section and prints gate failures', () => {
  const report = summarizeStability({
    runs: [{ fixture: 'a', findingId: 'F1', pSupported: 0.9, verdict: 'keep' }],
    failures: [],
    expected: { 'a/F1': 'supported' },
    runsPerFinding: 1,
  });
  const text = renderStability([{ model: 'm', report }]).join('\n');
  assert.match(text, /### Judge stability/);
  assert.match(text, /\| m \| 1 \| 1 \| 1 \| 0 \| 0% \| 0% \|/);
  assert.match(text, /\| m \| supported \| 1 \(100%\)/);
  assert.equal(typeof renderReport, 'function');
});

test('the run log writes nested files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stability-log-'));
  const log = createRunLog(dir, {});
  log.file('stability/m.json', '{}\n');
  assert.equal(readFileSync(join(dir, 'stability', 'm.json'), 'utf8'), '{}\n');
});

test('a repeat-count gate failure says which count to run with', () => {
  const text = renderReport({
    title: 't', runs: 1, cases: [], scores: [], gated: true,
    violations: [{ model: 'm', metric: 'stabilityRuns', bound: 'equal', limit: 20, actual: 3 }],
  });
  assert.match(text, /m: judge stability ran 3 repeats, but the flip-rate limit holds only for 20; run with --stability-runs 20/);
  const off = renderReport({ title: 't', runs: 1, cases: [], scores: [], gated: true, violations: [{ model: 'm', metric: 'stabilityRuns', bound: 'equal', limit: 20, actual: null }] });
  assert.match(off, /judge stability was off or did not finish/);
});

test('the gate fails when too many judge calls failed, however steady the verdicts', () => {
  const [entry] = parseMatrix({ models: [model({ max: { keepDropFlipRate: 0.1 }, stabilityRuns: 20 })] }).models;
  assert.deepEqual(checkStabilityGate(entry, { runs: 20, keepDropFlipRate: 0, calls: 600, failed: 30 }), []);
  const v = checkStabilityGate(entry, { runs: 20, keepDropFlipRate: 0, calls: 600, failed: 450 });
  assert.deepEqual(v.map((x) => x.metric), ['stabilityFailureRate']);
  assert.equal(v[0].actual, 0.75);
});

test('a bad fixture is rejected before any judge call', () => {
  const { mkdtempSync: mk, writeFileSync: w } = require('node:fs');
  const good = JSON.parse(readFileSync(join(stabilityFixturesDir(ROOT), readdirSync(stabilityFixturesDir(ROOT))[0]), 'utf8'));
  const load = (over) => {
    const dir = mk(join(tmpdir(), 'fixture-'));
    w(join(dir, 'x.json'), JSON.stringify({ ...good, ...over }));
    return () => loadStabilityFixtures(dir);
  };
  assert.doesNotThrow(load({}));
  assert.throws(load({ findings: [{ ...good.findings[0], expected: 'borderlne' }] }), /expected must be one of/);
  assert.throws(load({ findings: [good.findings[0], good.findings[0]] }), /duplicated/);
  assert.throws(load({ sha: 'a/b' }), /without '\/'/);
  assert.throws(load({ diff: '' }), /diff must be/);
  assert.throws(load({ files: { 'a.ts': 1 } }), /files must map/);
});
