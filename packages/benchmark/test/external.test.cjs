const { test } = require('node:test');
const assert = require('node:assert');
const { mkdtempSync, writeFileSync, existsSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { validateCase, loadExternalCases, readExternalManifest, externalReports, renderReport, scoreModel } = require('../dist-test/index.cjs');
const imp = require('../scripts/import-reviewbench.cjs');

const DIFF = `diff --git a/src/a.py b/src/a.py
--- a/src/a.py
+++ b/src/a.py
@@ -1,3 +1,4 @@
 one
+two
 three
 four
`;
const FILES = { 'src/a.py': 'one\ntwo\nthree\nfour\n' };
const entry = (findings) => ({ repo: 'o/r', base: 'b'.repeat(40), head: 'a'.repeat(40), findings });
const CMP = `/repos/o/r/compare/${'b'.repeat(40)}...${'a'.repeat(40)}`;
const f = (over) => ({ index: 0, file: 'src/a.py', startLine: 2, endLine: 2, message: 'two is wrong', ...over });
const fake = (over = {}) => async (path) => {
  if (over[path]) return over[path];
  if (path.includes('/compare/')) return { status: 200, text: DIFF };
  const m = /\/contents\/(.+)\?ref=/.exec(path);
  if (m && FILES[decodeURIComponent(m[1])]) return { status: 200, text: FILES[decodeURIComponent(m[1])] };
  return { status: 404, text: '' };
};

test('parseDiff lists added lines by new-side number', () => {
  const d = imp.parseDiff(DIFF).get('src/a.py');
  assert.deepEqual([...d.added], [2]);
});

test('buildCase keeps a finding on an added line and hashes the content', async () => {
  const a = await imp.buildCase(entry([f()]), fake());
  const b = await imp.buildCase(entry([f()]), fake());
  assert.equal(a.content.bugs[0].ranges[0].startLine, 2);
  assert.equal(a.language, 'python');
  assert.equal(a.contentHash, b.contentHash);
  assert.match(a.contentHash, /^sha256:[0-9a-f]{64}$/);
});

test('buildCase records each skip with its reason', async () => {
  const gone = await imp.buildCase(entry([f()]), fake({ [CMP]: { status: 404, text: '' } }));
  assert.deepEqual(gone.skipped.map((s) => s.reason), ['missing_commit']);
  const big = await imp.buildCase(entry([f()]), fake({ [CMP]: { status: 200, text: 'x'.repeat(200_001) } }));
  assert.deepEqual(big.skipped.map((s) => s.reason), ['too_large']);
  const mixed = await imp.buildCase(entry([f(), f({ index: 1, startLine: 3, endLine: 3 }), f({ index: 2, file: 'nope.py' }), f({ index: 3, startLine: 0 })]), fake());

  assert.deepEqual(mixed.skipped.map((s) => s.reason).sort(), ['no_location', 'not_in_diff', 'not_in_diff']);
  assert.equal(mixed.content.bugs.length, 1);
});

test('generate refuses a case whose content no longer matches the manifest', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ext-'));
  const built = await imp.buildCase(entry([f()]), fake());
  const manifest = { dataset: 'reviewbench', url: 'u', datasetCommit: 'c'.repeat(40), cases: [{ id: 'external-reviewbench-x', prKey: 'x', repo: 'o/r', license: 'MIT', title: 't', base: 'b'.repeat(40), head: 'a'.repeat(40), language: 'python', bugs: built.content.bugs.map((b) => ({ id: b.id, file: b.file, startLine: 2, endLine: 2, description: b.description })), contentHash: built.contentHash }] };
  const path = join(dir, 'm.json');
  writeFileSync(path, JSON.stringify(manifest));
  const out = join(dir, 'out');
  assert.equal(await imp.generate({ manifestPath: path, outDir: out, get: fake() }), 1);
  const [c] = loadExternalCases(out);
  assert.equal(c.kind, 'external');
  assert.deepEqual(Object.keys(readExternalManifest(out)), ['reviewbench']);
  FILES['src/a.py'] = 'one\nTWO\nthree\nfour\n';
  try {
    const warned = [];
    assert.equal(await imp.generate({ manifestPath: path, outDir: out, get: fake(), warn: (m) => warned.push(m) }), 0, 'the changed case is left out');
    assert.match(warned.join('\n'), /does not match the manifest/);
    assert.deepEqual(loadExternalCases(out), []);
    await assert.rejects(imp.generate({ manifestPath: path, outDir: out, get: fake(), strict: true }), /does not match the manifest/);
    assert.equal(existsSync(out), false, 'a strict failure leaves no cases behind');
  } finally {
    FILES['src/a.py'] = 'one\ntwo\nthree\nfour\n';
  }
});

test('buildCase pins abbreviated blob ids so the hash survives GitHub changing their length', async () => {
  const withIndex = (a, b) => ({ [CMP]: { status: 200, text: DIFF.replace('--- a/src/a.py', `index ${a}..${b} 100644\n--- a/src/a.py`) } });
  const x = await imp.buildCase(entry([f()]), fake(withIndex('c54ed6f65', '3a30365d9')));
  const y = await imp.buildCase(entry([f()]), fake(withIndex('c54ed6f652', '3a30365d9e')));
  assert.equal(x.contentHash, y.contentHash);
  assert.match(x.content.diff, /index c54ed6f\.\.3a30365 100644/);
});

const ext = (over = {}) => ({ id: 'external-reviewbench-x', kind: 'external', source: 's', dataset: 'reviewbench', language: 'python', origin: { repo: 'o/r', sha: 'a'.repeat(40), license: 'unknown', licenseFile: '' }, title: 't', diff: DIFF, files: FILES, bugs: [{ id: 'rb0', file: 'src/a.py', description: 'd', ranges: [{ startLine: 2, endLine: 2 }] }], ...over });

test('validateCase: external cases need a dataset, a language and a diff under the review cap', () => {
  assert.doesNotThrow(() => validateCase(ext()));
  assert.throws(() => validateCase(ext({ dataset: undefined })), /dataset id/);
  assert.throws(() => validateCase(ext({ language: undefined })), /language/);
  assert.throws(() => validateCase(ext({ diff: DIFF + 'x'.repeat(200_000) })), /review cap/);
  assert.throws(() => validateCase(ext({ kind: 'seeded' })), /belong to external/);
  assert.throws(() => validateCase(ext({ bugs: [] })), /at least one bug/);
});

test('report: external results are a separate section and the main counts leave them out', () => {
  const c = validateCase(ext());
  const obs = [{ caseId: c.id, run: 0, ok: true, findings: [], kept: [], calls: [] }];
  const scores = [scoreModel('m', [c], obs)];
  const text = renderReport({ title: 't', runs: 1, cases: [], scores: [], violations: [], gated: false, external: externalReports([c], { reviewbench: 'sha256:' + 'a'.repeat(64) }, [{ model: 'm', externalObservations: obs }]) });
  assert.match(text, /### External: reviewbench/);
  assert.match(text, /never gated/);
  const header = '| Model | Proposed recall | Surfaced recall | Kept recall | Precision | F1 | Clean pass | Judge keeps bugs | FP/run | Repeats/run | Failed | p95 | Tokens in/out |';
  assert.equal(text.split(header).length - 1, 2, 'the external table has the same columns as the main one');
  assert.match(text, /precision here is a lower bound/);
  assert.match(text, /0 cases \(0 mined, 0 seeded, 0 clean\)/);
  assert.ok(scores[0]);
});

test('prune keeps only the listed cases and refuses an unknown id', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prune-'));
  const file = join(dir, 'm.json');
  writeFileSync(file, JSON.stringify({ dataset: 'reviewbench', cases: [{ id: 'external-reviewbench-a-1' }, { id: 'external-reviewbench-b-2' }, { id: 'external-reviewbench-c-3' }] }));
  assert.equal(imp.prune({ manifestPath: file, keep: ['a-1', 'external-reviewbench-c-3', ''] }), 2);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).cases.map((c) => c.id), ['external-reviewbench-a-1', 'external-reviewbench-c-3']);
  assert.throws(() => imp.prune({ manifestPath: file, keep: ['b-2'] }), /not in the manifest: b-2/);
});
