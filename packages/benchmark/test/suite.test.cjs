const { test } = require('node:test');
const assert = require('node:assert');
const { join } = require('node:path');
const { loadCases, suiteHash, readCaseEntries, readStabilityEntries, stabilityFixturesDir, loadSuite, assertSuite, selectCases } = require('../dist-test/index.cjs');
const { parseArgs } = require('../dist-test/cli.cjs');

const { checkVersionBump } = require('../scripts/check-suite-version.cjs');
const ROOT = join(__dirname, '..');
const CASES = join(ROOT, 'cases');
const SUITE = join(ROOT, 'suite.json');
const FIXTURES = stabilityFixturesDir(ROOT);
const ids = (list) => list.map((c) => c.id);

test('suite hash ignores file order and changes with an id or a byte', () => {
  const a = { id: 'a', bytes: 'one' };
  const b = { id: 'b', bytes: 'two' };
  assert.equal(suiteHash([a, b]), suiteHash([b, a]));
  assert.notEqual(suiteHash([a, b]), suiteHash([{ ...a, bytes: 'one!' }, b]));
  assert.notEqual(suiteHash([a, b]), suiteHash([{ ...a, id: 'z' }, b]));
});

test('committed suite.json matches the case files and every case is in a tier', () => {
  // Fails with "cases changed; bump the suite version" after a case edit.
  assertSuite(loadSuite(SUITE), readCaseEntries(CASES), readStabilityEntries(FIXTURES));
});

test('a stale suite hash fails with the bump message', () => {
  const suite = loadSuite(SUITE);
  assert.throws(
    () => assertSuite({ ...suite, hash: 'sha256:0000' }, readCaseEntries(CASES)),
    /cases changed; bump the suite version/,
  );
});

test('tiers must cover every case and name only existing cases', () => {
  const entries = readCaseEntries(CASES);
  const suite = loadSuite(SUITE);
  const all = entries.map((e) => e.id);
  assert.throws(
    () => assertSuite({ ...suite, tiers: { release: all.slice(1) } }, entries, readStabilityEntries(FIXTURES)),
    new RegExp(all[0]),
  );
  assert.throws(
    () => assertSuite({ ...suite, tiers: { release: [...all, 'no-such-case'] } }, entries, readStabilityEntries(FIXTURES)),
    /no-such-case/,
  );
});

test('selectCases intersects a tier with the case and kind filters', () => {
  const cases = loadCases(CASES);
  const suite = loadSuite(SUITE);
  const smoke = suite.tiers.smoke;
  assert.deepEqual(ids(selectCases(cases, suite, { tier: 'smoke' })), smoke);

  const text = smoke[0].slice(0, 8);
  const filtered = selectCases(cases, suite, { tier: 'smoke', cases: text });
  assert.ok(ids(filtered).includes(smoke[0]));
  for (const c of filtered) assert.ok(smoke.includes(c.id) && c.id.includes(text));

  const kind = cases.find((c) => c.id === smoke[0]).kind;
  const byKind = selectCases(cases, suite, { tier: 'smoke', kind });
  assert.ok(ids(byKind).includes(smoke[0]));
  for (const c of byKind) assert.ok(c.kind === kind && smoke.includes(c.id));

  assert.throws(() => selectCases(cases, suite, { tier: 'nope' }), /nope/);
});

test('parseArgs accepts --tier', () => {
  assert.equal(parseArgs(['--tier', 'smoke']).tier, 'smoke');
  assert.equal(parseArgs([]).tier, undefined);
});

test('changed cases need a higher suite version', () => {
  const base = { version: 1, hash: 'a' };
  checkVersionBump(base, base);
  checkVersionBump(base, { version: 2, hash: 'b' });
  assert.throws(() => checkVersionBump(base, { version: 1, hash: 'b' }), /bump the suite version/);
  assert.throws(() => checkVersionBump({ version: 2, hash: 'a' }, base), /went down/);
});
