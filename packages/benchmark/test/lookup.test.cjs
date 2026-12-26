'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, writeFileSync, rmSync, symlinkSync, mkdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const b = require('../dist-test/index.cjs');
const { FINDINGS_JSON_SCHEMA, PROPOSER_SYSTEM_PROMPT } = b;

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'lookup-'));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'a.js'), 'old needle\n');
  writeFileSync(join(root, 'b.js'), 'one\nneedle two\nthree\n');
  writeFileSync(join(root, 'gone.js'), 'needle\n');
  writeFileSync(join(root, 'dist', 'main.js'), 'needle\n');
  symlinkSync('/etc/passwd', join(root, 'link'));
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-qm', 'base');
  writeFileSync(join(root, 'untracked.js'), 'needle\n');
  const c = { id: 'x', source: git('rev-parse', 'HEAD'), diff: 'diff --git a/gone.js b/gone.js\ndeleted file mode 100644\n', files: { 'a.js': 'new needle\n' } };
  return { root, view: b.openRepo(c, root, join(root, 'cache')) };
}

test('a repo view shows the committed files as the change leaves them', (t) => {
  const { root, view } = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepStrictEqual(view.search('needle'), ['a.js:1:new needle', 'b.js:2:needle two']);
  assert.deepStrictEqual(view.search('nothing here'), []);
  assert.strictEqual(view.read('gone.js'), null);
  assert.strictEqual(view.read('dist/main.js'), null);
  assert.strictEqual(view.read('untracked.js'), null);
  assert.strictEqual(view.read('../outside'), null);
  assert.deepStrictEqual(view.read('link'), ['/etc/passwd']);
  assert.strictEqual(b.readTool(view, 'b.js', 2), '2: needle two\n3: three\n4: ');
});

test('cited lines are read from the repo and reach only their own finding', (t) => {
  const { root, view } = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cited = b.citedCode(view, [{ file: 'b.js', startLine: 2, endLine: 2 }, { file: 'nope.js', startLine: 1, endLine: 1 }]);
  assert.deepStrictEqual(cited, [{ file: 'b.js', lines: '2: needle two' }]);
  const map = new Map([[JSON.stringify(['a.js', 'T']), cited]]);
  const req = (title) => ({ state: JSON.stringify({ untrusted: { finding: { file: 'a.js', title } } }), questions: {} });
  assert.deepStrictEqual(JSON.parse(b.withCitedCode(req('T'), map).state).untrusted.citedCode, cited);
  assert.strictEqual(b.withCitedCode(req('other'), map).state, req('other').state);
  assert.strictEqual(b.withCitedCode({ state: 'triage text', questions: {} }, map).state, 'triage text');
});

test('the lookup schema is the pipeline schema plus cites, and the prompt allows lookups', () => {
  const item = FINDINGS_JSON_SCHEMA.properties.findings.items;
  assert.deepStrictEqual(Object.keys(b.LookupFindings.shape.findings.element.shape), [...Object.keys(item.properties), 'cites']);
  const prompt = b.lookupSystemPrompt(PROPOSER_SYSTEM_PROMPT);
  assert.ok(!prompt.includes('You cannot look anything up'));
  assert.ok(prompt.includes('search and read_file'));
});

test('a lookup run is stamped as its own variant and prompt', () => {
  const cfg = { models: [], runs: 1, stages: 1, fix: 'reported' };
  const one = b.configStamp(cfg);
  const look = b.configStamp({ ...cfg, mode: 'lookup' });
  assert.deepStrictEqual(look.variant, { mode: 'lookup', tools: ['read_file', 'search'], skills: [], label: null });
  assert.strictEqual(one.variant.mode, 'one-shot');
  assert.notStrictEqual(one.promptHash, look.promptHash);
});

test('the pi engine is its own variant with the same tools', () => {
  const cfg = { models: [], runs: 1, stages: 1, fix: 'reported' };
  assert.deepStrictEqual(b.configStamp({ ...cfg, mode: 'lookup-pi' }).variant, { mode: 'lookup-pi', tools: ['read_file', 'search'], skills: [], label: null });
});
