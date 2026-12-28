const { test } = require('node:test');
const assert = require('node:assert');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { loadCases, validateCase } = require('../dist-test/index.cjs');
const { parseUnifiedDiff } = require('../../review-contract/dist/index.cjs');

const main = loadCases(join(__dirname, '..', 'cases'));
const heldOut = loadCases(join(__dirname, '..', 'heldout', 'cases'));
const cases = [...main, ...heldOut];

test('committed cases load, and every kind is present', () => {
  const kinds = new Set(main.map((c) => c.kind));
  assert.deepEqual([...kinds].sort(), ['clean', 'mined', 'seeded']);
  assert.equal(new Set(cases.map((c) => c.id)).size, cases.length, 'ids are unique');
});

for (const c of cases) {
  test(`case ${c.id}: diff parses and covers every bug`, () => {
    const files = parseUnifiedDiff(c.diff);
    assert.ok(files.length > 0, 'diff has files');
    for (const bug of c.bugs) {
      const f = files.find((d) => d.path === bug.file);
      assert.ok(f, `${bug.file} is in the parsed diff`);
      const text = c.files[bug.file].split('\n');
      for (const r of bug.ranges) {
        for (let n = r.startLine; n <= r.endLine; n++) assert.ok(text[n - 1] !== undefined, `line ${n} exists`);
      }
    }
  });
}

test('mined cases do not leak the fix side', () => {
  for (const c of cases.filter((x) => x.kind === 'mined')) {
    const removed = c.diff.split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---'));
    assert.deepEqual(removed, [], c.id);
  }
});

const base = { id: 'x', kind: 'mined', source: 's', title: 't', diff: 'diff --git a/a.ts b/a.ts\n', files: { 'a.ts': 'one\ntwo\n' } };
const bug = (over = {}) => ({ id: 'b', file: 'a.ts', description: 'd', ranges: [{ startLine: 1, endLine: 2 }], ...over });

test('validateCase rejects cases that cannot be scored', () => {
  assert.ok(validateCase({ ...base, bugs: [bug()] }));
  assert.throws(() => validateCase({ ...base, bugs: [] }), /needs at least one bug/);
  assert.throws(() => validateCase({ ...base, kind: 'clean', bugs: [bug()] }), /clean case has no bugs/);
  assert.throws(() => validateCase({ ...base, bugs: [bug({ file: 'b.ts' })] }), /not in files/);
  assert.throws(() => validateCase({ ...base, bugs: [bug({ ranges: [{ startLine: 2, endLine: 9 }] })] }), /outside a\.ts/);
  assert.throws(() => validateCase({ ...base, bugs: [bug(), bug()] }), /duplicated/);
  assert.throws(() => validateCase({ ...base, kind: 'other', bugs: [] }), /kind must be/);
});

test('held-out cases share no repository with the main suite', () => {
  const used = new Set(main.map((c) => c.origin?.repo));
  assert.ok(heldOut.length > 0);
  for (const c of heldOut) assert.ok(c.origin && !used.has(c.origin.repo), c.id);
});

test('cases from other repositories name their origin and stay small', () => {
  const external = cases.filter((c) => c.origin);
  assert.ok(external.length > 0, 'there are cases from other repositories');
  for (const c of external) {
    assert.match(c.origin.sha, /^[0-9a-f]{40}$/, c.id);
    assert.ok(c.origin.licenseFile, `${c.id}: names its license file`);
    if (c.origin.notice !== undefined) assert.ok(c.origin.notice.trim(), `${c.id}: notice is not blank`);
  }
});

test('validateCase checks origin', () => {
  const origin = { repo: 'a/b', sha: 'a'.repeat(40), license: 'MIT', licenseFile: 'LICENSE', notice: 'Copyright (c) A' };
  const ok = { ...base, kind: 'seeded', bugs: [bug()], origin };
  assert.ok(validateCase(ok));
  assert.throws(() => validateCase({ ...ok, origin: { ...origin, license: 'GPL-3.0' } }), /origin.license/);
  assert.throws(() => validateCase({ ...ok, origin: { ...origin, sha: 'main' } }), /origin.sha/);
  assert.throws(() => validateCase({ ...ok, origin: { ...origin, notice: ' ' } }), /origin.notice/);
  assert.throws(() => validateCase({ ...ok, origin: { ...origin, licenseFile: '' } }), /origin.licenseFile/);
  assert.ok(validateCase({ ...ok, origin: { repo: 'a/b', sha: 'a'.repeat(40), license: 'MIT', licenseFile: 'LICENSE' } }), 'a notice is optional');
  assert.throws(() => validateCase({ ...ok, origin: { ...origin, repo: 'nope' } }), /origin.repo/);
  assert.ok(validateCase({ ...ok, kind: 'mined' }), 'another repository can supply a mined case');
  assert.throws(() => validateCase({ ...ok, files: { 'a.ts': 'x'.repeat(200_001) } }), /over 200000 bytes/);
  assert.throws(() => validateCase({ ...ok, diff: 'diff --git a/a.ts b/a.ts\n' + 'x'.repeat(50_001) }), /diff is over/);
});

test('every external case was checked against its upstream tests (verification.json)', () => {
  const read = (...path) => JSON.parse(readFileSync(join(__dirname, '..', ...path, 'verification.json'), 'utf8'));
  const verified = { ...read(), ...read('heldout') };
  for (const c of cases.filter((x) => x.origin)) {
    const r = verified[c.id.replace(/^(mined|seeded|clean)-/, '')];
    assert.ok(r, `${c.id} is not in verification.json; run packages/benchmark/verify/run.sh`);
    assert.strictEqual(r.ok, true, `${c.id}: upstream tests did not behave as expected (${r.baseline} / ${r.mutant})`);
    assert.strictEqual(r.kind, c.kind, `${c.id}: verified as ${r.kind}`);
  }
});
