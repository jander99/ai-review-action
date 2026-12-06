const { test } = require('node:test');
const assert = require('node:assert');
const { join } = require('node:path');
const { loadCases, validateCase } = require('../dist-test/index.cjs');
const { parseUnifiedDiff } = require('../../review-contract/dist/index.cjs');

const cases = loadCases(join(__dirname, '..', 'cases'));

test('committed cases load, and every kind is present', () => {
  const kinds = new Set(cases.map((c) => c.kind));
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
