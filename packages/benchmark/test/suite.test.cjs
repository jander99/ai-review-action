const { test } = require('node:test');
const assert = require('node:assert');
const { join } = require('node:path');
const { loadCases, suiteHash, readCaseEntries, loadSuite, assertSuite, openSuite, openSuiteOf, selectCases } = require('../dist-test/index.cjs');
const { parseArgs } = require('../dist-test/cli.cjs');

const { checkVersionBump } = require('../scripts/check-suite-version.cjs');
const ROOT = join(__dirname, '..');
const CASES = join(ROOT, 'cases');
const SUITE = join(ROOT, 'suite.json');
const ids = (list) => list.map((c) => c.id);

test('suite hash ignores file order and changes with an id or a byte', () => {
  const a = { id: 'a', bytes: 'one' };
  const b = { id: 'b', bytes: 'two' };
  assert.equal(suiteHash([a, b]), suiteHash([b, a]));
  assert.notEqual(suiteHash([a, b]), suiteHash([{ ...a, bytes: 'one!' }, b]));
  assert.notEqual(suiteHash([a, b]), suiteHash([{ ...a, id: 'z' }, b]));
});

test('committed suite.json matches the case files', () => {
  // Fails with "cases changed; bump the suite version" after a case edit.
  assertSuite(loadSuite(SUITE), readCaseEntries(CASES));
});

test('each suite opens by name, and a saved run finds its own by hash', () => {
  const main = openSuite(ROOT, 'main');
  const heldOut = openSuite(ROOT, 'held-out');
  assert.notEqual(main.suite.hash, heldOut.suite.hash);
  assert.deepEqual(openSuiteOf(ROOT, heldOut.suite.hash), heldOut);
  assert.deepEqual(openSuiteOf(ROOT, main.suite.hash), main);
  // Callers then refuse the mismatch.
  assert.deepEqual(openSuiteOf(ROOT, 'sha256:other'), main);
  assert.equal(parseArgs([]).suite, 'main');
  assert.equal(parseArgs(['--suite', 'held-out']).suite, 'held-out');
  assert.throws(() => parseArgs(['--suite', 'toString']), /suite must be one of main, held-out/);
});

test('a stale suite hash fails with the bump message', () => {
  const suite = loadSuite(SUITE);
  assert.throws(
    () => assertSuite({ ...suite, hash: 'sha256:0000' }, readCaseEntries(CASES)),
    /cases changed; bump the suite version/,
  );
});

test('a run covers every case unless a filter narrows it', () => {
  const cases = loadCases(CASES);
  assert.deepEqual(ids(selectCases(cases, {})), ids(cases));
  const text = cases.find((c) => c.kind === 'clean').id.slice(0, 8);
  const both = selectCases(cases, { cases: text, kind: 'clean' });
  assert.ok(both.length > 0);
  for (const c of both) assert.ok(c.kind === 'clean' && c.id.includes(text));
  assert.deepEqual(selectCases(cases, { cases: 'no-such-case' }), []);
});

test('options for removed parts are refused, not ignored', () => {
  for (const flag of ['--tier', '--external', '--stability-runs', '--no-stability', '--staged', '--stages', '--fix', '--confirm']) assert.throws(() => parseArgs([flag, '1']), new RegExp(`unknown option ${flag}`));
});

test('changed cases need a higher suite version', () => {
  const base = { version: 1, hash: 'a' };
  checkVersionBump(base, base);
  checkVersionBump(base, { version: 2, hash: 'b' });
  assert.throws(() => checkVersionBump(base, { version: 1, hash: 'b' }), /bump the suite version/);
  assert.throws(() => checkVersionBump({ version: 2, hash: 'a' }, base), /went down/);
});
