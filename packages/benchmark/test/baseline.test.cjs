const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { assertBaselineCurrent, baselineFile, compareRuns, configStamp, RELEASE_SUITES, selectionStamp, slimResults, GRADER_VERSION, SCHEMA_VERSION } = require('../dist-test/index.cjs');

const ONE = { mode: 'one-shot', tier: 'release' };
const cli = join(__dirname, '..', 'dist-test', 'cli.cjs');
const finding = { file: 'a.ts', startLine: 3, endLine: 4, title: 'T', claim: 'secret claim', evidence: 'evidence', category: 'correctness', severity: 'high' };
const cases = [
  { id: 'mined-a', kind: 'mined', bugs: [{ id: 'a.ts', file: 'a.ts', ranges: [{ startLine: 3, endLine: 4 }] }] },
  { id: 'clean-b', kind: 'clean', bugs: [] },
];
const suite = { version: 1, hash: 'h', tiers: { release: ['mined-a', 'clean-b'], smoke: ['clean-b'] } };
const entry = { name: 'm', llm: { provider: 'openai', model: 'x' }, decision: { provider: 'systemone', model: 'y' } };
const make = (over = {}) => {
  const ids = cases.map((c) => c.id);
  return {
    schemaVersion: SCHEMA_VERSION, graderVersion: GRADER_VERSION, suite: { version: 1, hash: 'h' }, runs: 2, cases: ids,
    selection: selectionStamp({ tier: 'release' }, ids),
    config: configStamp({ models: [entry], runs: 2, stages: 1, fix: 'reported' }),
    violations: [],
    results: [{
      model: 'm',
      score: { metrics: {} },
      stability: { report: {} },
      observations: ids.flatMap((caseId) => [0, 1].map((run) => ({
        caseId, run, status: run ? 'failed' : 'ok', error: 'provider said: boom', proposed: [finding], kept: [finding], uncertain: [], ms: 5,
        tokens: { llmIn: 1, llmOut: 2, decisionIn: 3 },
      }))),
    }],
    ...over,
  };
};

test('slimResults drops text, scores, stability and errors but compare still accepts it', () => {
  const full = make();
  const slim = slimResults(full);
  const text = JSON.stringify(slim);
  for (const gone of ['secret claim', 'evidence', 'boom', '"violations"', '"stability"', '"score"']) assert.ok(!text.includes(gone), gone);
  const o = slim.results[0].observations[0];
  assert.deepEqual(o.kept[0], { file: 'a.ts', startLine: 3, endLine: 4, category: 'correctness', severity: 'high' });
  assert.deepEqual(o.tokens, { llmIn: 1, llmOut: 2, decisionIn: 3 });
  assert.equal(o.status, 'ok');
  assert.equal(slim.results[0].observations[1].status, 'failed');
  const result = compareRuns(slim, full, cases, suite, 7);
  assert.equal(result.gateFailed, false);
  assert.deepEqual(compareRuns(slim, full, cases, suite, 7), compareRuns(full, full, cases, suite, 7));
});

test('slimResults refuses a run with gate violations or a broken file', () => {
  assert.throws(() => slimResults(make({ violations: ['keptRecall too low'] })), /gate violation/);
  assert.throws(() => slimResults({ runs: 1 }), /not a benchmark results file/);
});

test('assertBaselineCurrent accepts a matching release baseline', () => {
  assert.doesNotThrow(() => assertBaselineCurrent(slimResults(make()), suite, 2, ['m'], ONE));
});

test('assertBaselineCurrent names what is wrong', () => {
  const ok = slimResults(make());
  assert.throws(() => assertBaselineCurrent(ok, { ...suite, hash: 'other' }, 2, ['m'], ONE), /suite h, this checkout has other/);
  assert.throws(() => assertBaselineCurrent(ok, suite, 3, ['m'], ONE), /2 runs per case, the release run uses 3/);
  assert.throws(() => assertBaselineCurrent({ ...ok, graderVersion: GRADER_VERSION + 1 }, suite, 2, ['m'], ONE), /grader/);
  // compare matches entries by name, so a renamed entry must fail here, before the run is paid for.
  assert.throws(() => assertBaselineCurrent(ok, suite, 2, ['renamed'], ONE), /model entries m, the release run uses renamed/);
  const smoke = make({ selection: selectionStamp({ tier: 'smoke' }, ['mined-a', 'clean-b']) });
  assert.throws(() => assertBaselineCurrent(slimResults(smoke), suite, 2, ['m'], ONE), /whole 'release' tier/);
  assert.throws(() => assertBaselineCurrent(ok, { ...suite, tiers: { release: ['mined-a', 'clean-b', 'new'] } }, 2, ['m'], ONE), /differ from the 'release' tier/);
});

test('a baseline only stands for its own mode and tier', () => {
  const agentic = slimResults(make({ config: configStamp({ models: [entry], runs: 2, stages: 1, fix: 'reported', mode: 'lookup-pi' }) }));
  assert.doesNotThrow(() => assertBaselineCurrent(agentic, suite, 2, ['m'], { mode: 'lookup-pi', tier: 'release' }));
  assert.throws(() => assertBaselineCurrent(agentic, suite, 2, ['m'], ONE), /mode lookup-pi, expected one-shot/);
  assert.throws(() => assertBaselineCurrent(slimResults(make()), suite, 2, ['m'], { mode: 'lookup-pi', tier: 'release' }), /mode one-shot, expected lookup-pi/);
  assert.throws(() => assertBaselineCurrent(agentic, suite, 2, ['m'], { mode: 'lookup-pi', tier: 'smoke' }), /whole 'smoke' tier/);
});

test('the release workflow runs exactly the suites that have baselines', () => {
  const release = readFileSync(join(__dirname, '..', '..', '..', '.github', 'workflows', 'release.yml'), 'utf8');
  const run = [...release.matchAll(/- \{ mode: ([\w-]+), tier: ([\w-]+),/g)].map(([, mode, tier]) => ({ mode, tier }));
  assert.deepEqual(run, [...RELEASE_SUITES]);
  for (const s of RELEASE_SUITES) {
    const { config, selection } = JSON.parse(readFileSync(join(__dirname, '..', baselineFile(s)), 'utf8'));
    assert.deepEqual([config.variant.mode, selection.tier], [s.mode, s.tier], baselineFile(s));
  }
});

test('CLI writes and checks a baseline and refuses bad input', () => {
  const dir = mkdtempSync(join(tmpdir(), 'baseline-'));
  try {
    const run = (...args) => spawnSync(process.execPath, [cli, 'baseline', ...args], { encoding: 'utf8' });
    const results = join(dir, 'results.json');
    writeFileSync(results, JSON.stringify(make()));
    const out = join(dir, 'baseline.json');
    assert.equal(run('write', results, '--out', out).status, 0);
    assert.ok(!readFileSync(out, 'utf8').includes('secret claim'));
    assert.match(run('write', results, '--out', results).stderr, /overwrite the input/);
    assert.match(run('write', results).stderr, /needs --out/);
    assert.match(run('check', out).stderr, /--runs/);
    assert.match(run('check', join(dir, 'missing.json'), '--runs', '3').stderr, /cannot read/);
    // The fixture is not the real suite, so the check must refuse it.
    const checked = run('check', out, '--runs', '2');
    assert.equal(checked.status, 2);
    assert.match(checked.stderr, /baseline was measured on suite/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
