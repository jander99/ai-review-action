const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { parseUnifiedDiff, parseUnifiedDiffResult, findAnchorHunk, lineCounts, numberDiffLines } = require('../dist/index.cjs');

const TWO_HUNKS = [
  'diff --git a/a.ts b/a.ts',
  '--- a/a.ts',
  '+++ b/a.ts',
  '@@ -1,3 +1,4 @@',
  ' one',
  '+two',
  ' three',
  ' four',
  '@@ -10,2 +10,3 @@',
  ' ten',
  '+eleven',
  ' twelve',
  'diff --git a/b.ts b/b.ts',
  '--- a/b.ts',
  '+++ b/b.ts',
  '@@ -1 +1 @@',
  '-old',
  '+new',
].join('\n');

test('findAnchorHunk: a range inside one hunk resolves, one spanning hunks does not', () => {
  const [a] = parseUnifiedDiff(TWO_HUNKS).filter((f) => f.path === 'a.ts');
  assert.ok(findAnchorHunk(a, 10, 12));
  assert.equal(findAnchorHunk(a, 3, 11), null);
});

test('deleted files keep the a/ path and have no right lines', () => {
  const diff = ['diff --git a/gone.ts b/gone.ts', 'deleted file mode 100644', '--- a/gone.ts', '+++ /dev/null', '@@ -1,2 +0,0 @@', '-x', '-y'].join('\n');
  const [f] = parseUnifiedDiff(diff);
  assert.equal(f.status, 'deleted');
  assert.equal(f.path, 'gone.ts');
  assert.equal(f.hunks[0].rightLines.size, 0);
});

test('files come back sorted by path', () => {
  const diff = ['diff --git a/z.ts b/z.ts', '--- a/z.ts', '+++ b/z.ts', '@@ -1 +1 @@', '-a', '+b', 'diff --git a/m.ts b/m.ts', '--- a/m.ts', '+++ b/m.ts', '@@ -1 +1 @@', '-a', '+b'].join('\n');
  assert.deepEqual(parseUnifiedDiff(diff).map((f) => f.path), ['m.ts', 'z.ts']);
});

test('parses real Git patches with quoted paths, mixed-quoting renames and spaces', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-diff-paths-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', [
    '-C', dir, '-c', 'core.quotePath=true', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args,
  ], { encoding: 'utf8' });
  git('init', '-q');
  const unicode = 'café😀.ts';
  const quoted = 'renamed-雪\twith"quote.ts';
  const plain = 'plain b/file.ts';
  fs.mkdirSync(path.join(dir, 'plain b'));
  fs.writeFileSync(path.join(dir, unicode), 'old\n');
  fs.writeFileSync(path.join(dir, plain), 'first rename\n');
  fs.writeFileSync(path.join(dir, 'avant-é.ts'), 'second rename\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(dir, unicode), 'new\n');
  git('mv', plain, quoted);
  git('mv', 'avant-é.ts', 'after b-file.ts');
  git('add', '.');

  const { files, unparsed } = parseUnifiedDiffResult(git('diff', '--cached', '--find-renames'));
  assert.equal(unparsed, false);
  const byPath = new Map(files.map((file) => [file.path, file]));
  assert.equal(byPath.size, 3);
  assert.equal(byPath.get(quoted).status, 'renamed');
  assert.equal(byPath.get('after b-file.ts').status, 'renamed');
  assert.ok(findAnchorHunk(byPath.get(unicode), 1, 1));
});

test('an unquoted path may include the diff header separator', () => {
  const [file] = parseUnifiedDiff('diff --git a/dir b/sub/f b/dir b/sub/f\nold mode 100644\nnew mode 100755\n');
  assert.equal(file.path, 'dir b/sub/f');
});

test('lineCounts excludes headers and context, but not content that looks like a header', () => {
  const total = parseUnifiedDiff(TWO_HUNKS).map(lineCounts).reduce((n, c) => n + c.added + c.removed, 0);
  assert.equal(total, 4);
  const [file] = parseUnifiedDiff('diff --git a/a.md b/a.md\n--- a/a.md\n+++ b/a.md\n@@ -1,2 +1,2 @@\n keep\n---- x\n+++ y\n');
  assert.deepEqual(lineCounts(file), { added: 1, removed: 1 });
});

test('parseUnifiedDiff ignores +++/--- content lines inside hunks', () => {
  const diff = [
    'diff --git a/a.md b/a.md',
    'index 1..2 100644',
    '--- a/a.md',
    '+++ b/a.md',
    '@@ -1,2 +1,3 @@',
    ' keep',
    '+++',
    '+x',
    '',
  ].join('\n');
  const [file] = parseUnifiedDiff(diff);
  assert.equal(file.status, 'modified');
  assert.deepEqual([...file.hunks[0].rightLines], [1, 2, 3]);
});

test('numberDiffLines prefixes new-side lines with the numbers the anchors use', () => {
  const diff = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -9,3 +9,3 @@ fn', ' keep', '-old', '+new', ' tail', '\\ No newline at end of file'].join('\n');
  assert.deepEqual(numberDiffLines(diff).split('\n'), [
    'diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -9,3 +9,3 @@ fn',
    '    9  keep', '      -old', '   10 +new', '   11  tail', '\\ No newline at end of file',
  ]);
  const [file] = parseUnifiedDiff(diff);
  assert.deepEqual([...file.hunks[0].rightLines], [9, 10, 11]);
});

test('numberDiffLines restarts at each hunk and file, matching every anchor', () => {
  const numbered = numberDiffLines(TWO_HUNKS)
    .split('\n')
    .map((l) => l.match(/^ *(\d+) [ +]/))
    .filter(Boolean)
    .map((m) => Number(m[1]));
  const anchors = parseUnifiedDiff(TWO_HUNKS).flatMap((f) => f.hunks.flatMap((h) => [...h.rightLines]));
  assert.deepEqual(numbered, anchors);
  assert.ok(numberDiffLines(TWO_HUNKS).includes('\n--- a/a.ts\n+++ b/a.ts\n'));
});
