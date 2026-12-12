const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readContextArtifacts, truncateContext } = require('../dist-test/index.cjs');

function workspace(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-'));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

test('reads files and directories in a stable order, skipping .git and binaries', () => {
  const dir = workspace({ 'ctx/b.txt': 'B', 'ctx/a.txt': 'A', 'ctx/.git/config': 'secret', 'ctx/z.bin': 'a\u0000b', 'one.md': '1' });
  const { files, notes } = readContextArtifacts(dir, 'one.md,\nctx, ctx/a.txt');
  assert.deepEqual(files.map((f) => f.path), ['one.md', 'ctx/a.txt', 'ctx/b.txt']);
  assert.deepEqual(notes, ['context file skipped (binary): ctx/z.bin']);
});

test('per-file and total budgets truncate, then omit', () => {
  const dir = workspace({ a: 'x\n'.repeat(1000), b: 'y\n'.repeat(1000), c: 'z\n'.repeat(1000) });
  const { files, notes } = readContextArtifacts(dir, 'a,b,c', { perFileChars: 500, maxChars: 700 });
  assert.ok(files[0].text.length <= 500);
  assert.ok(files.reduce((sum, f) => sum + f.text.length, 0) <= 700);
  assert.match(files[0].text, /\[truncated\]$/);
  assert.deepEqual(files.map((f) => f.path), ['a', 'b']);
  assert.deepEqual(notes, ['context file truncated: a', 'context file truncated: b', 'context file omitted (budget): c']);
});

test('truncation never leaves a code fence open', () => {
  const cut = truncateContext(`intro\n\`\`\`yaml\n${'key: value\n'.repeat(100)}\`\`\`\n`, 200);
  assert.equal(cut.match(/^```/gm).length, 2);
  assert.ok(cut.length <= 200);
});

test('rejects traversal, symlink escapes, .git and missing paths', () => {
  const dir = workspace({ 'in.txt': 'x', '.git/config': 'secret' });
  const outside = workspace({ 'secret.txt': 's' });
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(dir, 'link'));
  for (const bad of ['../x', `${outside}/secret.txt`, 'link', '.git/config']) {
    assert.throws(() => readContextArtifacts(dir, bad), /inside the workspace/, bad);
  }
  assert.throws(() => readContextArtifacts(dir, 'nope'), /does not exist/);
});
