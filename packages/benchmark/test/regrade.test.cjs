const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, writeFileSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { regrade, loadCases, loadSuite, readCaseEntries, assertSuite, GRADER_VERSION } = require('../dist-test/index.cjs');

const FIXTURE = join(__dirname, 'fixtures', 'regrade');
const suite = loadSuite(join(FIXTURE, 'suite.json'));
const cases = loadCases(join(FIXTURE, 'cases'));
const saved = () => JSON.parse(readFileSync(join(FIXTURE, 'results.json'), 'utf8'));
const run = (input, opts = {}) => regrade(input, cases, suite, { title: 't', ...opts });

test('an unchanged grader reproduces the committed scores', () => {
  assertSuite(suite, readCaseEntries(join(FIXTURE, 'cases')));
  const input = saved();
  // A grader change bumps the version; regenerate the fixture with it.
  assert.equal(input.graderVersion, GRADER_VERSION);
  const { results, report, warnings } = run(input);
  assert.deepEqual(results.results, input.results);
  assert.deepEqual(warnings, []);
  assert.equal(results.graderVersion, GRADER_VERSION);
  assert.equal(results.regradedFrom.graderVersion, input.graderVersion);
  assert.deepEqual(results.suite, input.suite);
  assert.match(report, new RegExp(`grader v${GRADER_VERSION}`));
  assert.match(report, /No provider was called/);
});

test('scores are recomputed, not copied', () => {
  const input = saved();
  const expected = input.results[0].score;
  input.results[0].score = { model: 'fake', metrics: {}, cases: [] };
  assert.deepEqual(run(input).results.results[0].score, expected);
});

test('findings without text are graded by location, with a warning, only for pre-v2 results', () => {
  const input = saved();
  input.schemaVersion = 1;
  const bare = ({ file, startLine, endLine }) => ({ file, startLine, endLine });
  for (const o of input.results[0].observations) {
    for (const k of ['proposed', 'kept', 'uncertain']) o[k] = o[k].map(bare);
  }
  const { results, report, warnings } = run(input);
  // Those results held no severities either; every other score is the same.
  const located = ({ metrics: { severities: _severities, ...metrics }, ...score }) => ({ ...score, metrics });
  assert.deepEqual(located(results.results[0].score), located(input.results[0].score));
  assert.match(warnings.join(), /location only/);
  assert.match(report, /\*\*Warning:\*\*.*location only/);
  input.schemaVersion = 2;
  assert.deepEqual(run(input).warnings, []);
});

test('results with no suite hash need the override', () => {
  const input = saved();
  delete input.suite;
  delete input.schemaVersion;
  delete input.graderVersion;
  assert.throws(() => run(input), /--allow-unhashed/);
  const { results, warnings } = run(input, { allowUnhashed: true });
  assert.match(warnings.join(), /No suite hash/);
  assert.equal(results.suite, undefined);
});

test('a different suite, staged runs and unknown shapes are refused', () => {
  const other = { ...saved(), suite: { version: 1, hash: `sha256:${'0'.repeat(64)}` } };
  assert.throws(() => run(other, { allowUnhashed: true }), /suite hash mismatch/);
  const staged = saved();
  staged.config = { ...staged.config, stages: 3 };
  assert.throws(() => run(staged), /staged results cannot be regraded/);
  const trajectories = saved();
  trajectories.results[0].trajectories = [];
  assert.throws(() => run(trajectories), /staged results cannot be regraded/);
  assert.throws(() => run({ ...saved(), schemaVersion: 99 }), /schema v99/);
  assert.throws(() => run({ ...saved(), cases: ['gone'] }), /does not have: gone/);
  assert.throws(() => run({}), /not a benchmark results file/);
});

test('the regrade command needs no API keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'regrade-'));
  const real = loadSuite(join(__dirname, '..', 'suite.json'));
  const input = join(dir, 'in.json');
  const out = join(dir, 'out.json');
  const report = join(dir, 'report.md');
  writeFileSync(input, JSON.stringify({ suite: { version: real.version, hash: real.hash }, runs: 1, cases: [loadCases(join(__dirname, '..', 'cases'))[0].id], results: [{ model: 'm', observations: [] }] }));
  const cli = (...args) => spawnSync(process.execPath, [join(__dirname, '..', 'dist-test', 'cli.cjs'), 'regrade', ...args], { encoding: 'utf8', env: {} });
  const ok = cli(input, '--out', out, '--report', report);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).graderVersion, GRADER_VERSION);
  assert.ok(existsSync(report));
  const overwrite = cli(input, '--out', input);
  assert.equal(overwrite.status, 2);
  assert.match(overwrite.stderr, /overwrite the input/);
  const overwriteReport = cli(input, '--report', input);
  assert.equal(overwriteReport.status, 2);
  assert.match(overwriteReport.stderr, /--report would overwrite the input/);
  const same = cli(input, '--out', out, '--report', out);
  assert.equal(same.status, 2);
  assert.match(same.stderr, /same file/);
});

test('observations missing their finding lists are rejected cleanly', () => {
  const input = saved();
  input.results[0].observations[0] = { ...input.results[0].observations[0], proposed: undefined };
  assert.throws(() => run(input), /not a benchmark results file/);
});

test('regraded results keep the original commit under regradedFrom and stamp the regrading checkout', () => {
  const input = { ...saved(), gitCommit: 'orig', gitDirty: false };
  const out = run(input, { git: { gitCommit: 'new', gitDirty: true } });
  assert.equal(out.results.gitCommit, 'new');
  assert.equal(out.results.regradedFrom.gitCommit, 'orig');
});
