'use strict';

/**
 * Tests for `computeReviewDiff` and the `REVIEW_DIFF_*` constants
 * that drive the path-spec exclude filter applied to the diff
 * embedded in the reviewer prompt.
 *
 * Strategy: each test sets up a throw-away git repository under
 * `os.tmpdir()` with a few commits, calls `computeReviewDiff` with
 * the event context for a `pull_request` (or other) shape, and
 * asserts on the resulting diff text. The temp repository is cleaned
 * up regardless of test outcome.
 *
 * These tests intentionally do NOT mock `spawnSync`: the filter
 * itself lives inside `git diff -- <pathspecs>`, so any mock would
 * defeat the purpose of testing what the runtime actually passes to
 * git. Each test uses a small, fast repo so the suite stays cheap.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

const bundle = require('../dist-test/index.cjs');
const {
  computeReviewDiff,
  REVIEW_DIFF_EXCLUDE_PATHSPECS,
  REVIEW_DIFF_MAX_BYTES,
} = bundle;

function runGit(cwd, args, opts = {}) {
  return childProcess.spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
    ...opts,
  });
}

/**
 * Build a minimal two-commit git repo under `os.tmpdir()` so we can
 * test the diff filter against a realistic working directory without
 * polluting the repo under test.
 *
 * Layout:
 *   - commit A (base): README.md + src/foo.ts + dist/main.cjs + packages/x/dist/bundle.js
 *   - commit B (head): README.md + src/foo.ts (changed) + dist/main.cjs (changed) + packages/x/dist/bundle.js (changed)
 */
function buildFixtureRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-review-diff-fixture-'));
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'packages', 'x', 'dist'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'dist'), { recursive: true });

  // Initial commit A.
  fs.writeFileSync(path.join(repo, 'README.md'), 'first\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'foo.ts'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'dist', 'main.cjs'), '// generated bundle A\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'packages', 'x', 'dist', 'bundle.js'), '// gen A\n', 'utf8');

  runGit(repo, ['init', '-q', '-b', 'main']);
  runGit(repo, ['config', 'user.email', 'test@example.com']);
  runGit(repo, ['config', 'user.name', 'Test']);
  runGit(repo, ['add', '.']);
  const baseResult = runGit(repo, ['commit', '-q', '-m', 'base']);
  if (baseResult.status !== 0) {
    throw new Error(`git commit (base) failed: ${baseResult.stderr}`);
  }
  const baseSha = runGit(repo, ['rev-parse', 'HEAD']).stdout.trim();

  // Mutating commit B.
  fs.writeFileSync(path.join(repo, 'README.md'), 'second\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'foo.ts'), 'export const a = 2;\nexport const b = 3;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'dist', 'main.cjs'), '// generated bundle B (big diff)\n'.repeat(50), 'utf8');
  fs.writeFileSync(path.join(repo, 'packages', 'x', 'dist', 'bundle.js'), '// gen B\n'.repeat(20), 'utf8');
  runGit(repo, ['add', '.']);
  const headResult = runGit(repo, ['commit', '-q', '-m', 'head']);
  if (headResult.status !== 0) {
    throw new Error(`git commit (head) failed: ${headResult.stderr}`);
  }
  const headSha = runGit(repo, ['rev-parse', 'HEAD']).stdout.trim();

  return { repo, baseSha, headSha };
}

function rmFixture(repo) {
  try {
    fs.rmSync(repo, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup only.
  }
}

test('REVIEW_DIFF_EXCLUDE_PATHSPECS covers the dist layouts that ship in this repo', () => {
  // Bound the regression where a new dist layout would slip past the
  // filter and dump auto-generated JS into the reviewer prompt.
  assert.deepEqual(
    REVIEW_DIFF_EXCLUDE_PATHSPECS,
    [':(exclude)dist/**', ':(exclude)packages/*/dist*/**'],
    'filter must cover the root dist bundle and every per-package dist directory',
  );
});

test('REVIEW_DIFF_MAX_BYTES is a positive integer cap', () => {
  assert.ok(Number.isInteger(REVIEW_DIFF_MAX_BYTES) && REVIEW_DIFF_MAX_BYTES > 0);
  assert.equal(REVIEW_DIFF_MAX_BYTES, 200_000, 'cap is pinned at 200 KB for predictable token use');
});

test('REVIEW_DIFF_EMPTY_PLACEHOLDER is gone: an empty diff is a real state', () => {
  assert.equal(bundle.REVIEW_DIFF_EMPTY_PLACEHOLDER, undefined);
});

test('computeReviewDiff filters out dist/** paths from a pull_request diff', () => {
  const { repo, baseSha, headSha } = buildFixtureRepo();
  try {
    const { diff: result } = computeReviewDiff(
      { eventName: 'pull_request', baseSha, headSha },
      repo,
    );

    assert.notEqual(result, '', 'diff must not be empty');
    assert.ok(result.includes('README.md'), 'source README change must be present');
    assert.ok(result.includes('src/foo.ts'), 'source change under src/ must be present');
    assert.ok(!result.includes('dist/main.cjs'), 'root dist bundle must be excluded');
    assert.ok(
      !result.includes('packages/x/dist/bundle.js'),
      'per-package dist bundle must be excluded',
    );
    assert.ok(!/\bbundle (A|B)\b/.test(result), 'generated dist content must not appear');
  } finally {
    rmFixture(repo);
  }
});

test('computeReviewDiff filters out packages/*/dist*/** paths', () => {
  const { repo, baseSha } = buildFixtureRepo();
  try {
    // Add a second per-package dist layout that the second glob
    // pattern must also catch. Both the package-dist layout and a
    // new dist-test layout (gitignored but still matched by the
    // glob) get changed, and neither may appear in the result.
    fs.mkdirSync(path.join(repo, 'packages', 'y', 'dist'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'packages', 'y', 'dist-test'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'packages', 'y', 'dist', 'other.js'), '// y gen\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'packages', 'y', 'dist-test', 'h.cjs'), '// y test gen\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'bar.ts'), 'export const c = 1;\n', 'utf8');
    runGit(repo, ['add', '.']);
    runGit(repo, ['commit', '-q', '-m', 'add per-package dist + dist-test']);
    const newHeadSha = runGit(repo, ['rev-parse', 'HEAD']).stdout.trim();

    const { diff: result } = computeReviewDiff(
      { eventName: 'pull_request', baseSha, headSha: newHeadSha },
      repo,
    );

    assert.ok(result.includes('src/bar.ts'), 'source change must be present');
    assert.ok(!result.includes('packages/y/dist/other.js'), 'packages/*/dist/** must be excluded');
    assert.ok(
      !result.includes('packages/y/dist-test/h.cjs'),
      'packages/*/dist*/** glob must also exclude dist-test',
    );
  } finally {
    rmFixture(repo);
  }
});

test('computeReviewDiff returns an empty diff when the filtered diff is empty', () => {
  const { repo, headSha } = buildFixtureRepo();
  try {
    // Make a commit that ONLY touches a dist file; the filter strips
    // it, so the result must be the placeholder. Use headSha as the
    // base so the diff range captures only this single dist-only
    // commit (the earlier buildFixtureRepo commits had source
    // changes that would otherwise sneak in).
    fs.writeFileSync(path.join(repo, 'dist', 'main.cjs'), '// regenerated AGAIN\n'.repeat(100), 'utf8');
    runGit(repo, ['add', '.']);
    runGit(repo, ['commit', '-q', '-m', 'dist-only change']);
    const newHeadSha = runGit(repo, ['rev-parse', 'HEAD']).stdout.trim();

    const { diff: result } = computeReviewDiff(
      { eventName: 'pull_request', baseSha: headSha, headSha: newHeadSha },
      repo,
    );

    assert.equal(
      result,
      '',
      'an empty diff must surface when every changed path is in the exclude list',
    );
  } finally {
    rmFixture(repo);
  }
});

test('computeReviewDiff rejects missing PR refs and preserves the empty push fallback', () => {
  const { repo, baseSha, headSha } = buildFixtureRepo();
  try {
    for (const refs of [{ baseSha }, { headSha }]) {
      assert.throws(
        () => computeReviewDiff({ eventName: 'pull_request', ...refs }, repo),
        /base and head SHAs are required/,
      );
    }

    // Push without before/after still has no reviewable range.
    const pushResult = computeReviewDiff({ eventName: 'push' }, repo);
    assert.equal(pushResult.diff, '');
  } finally {
    rmFixture(repo);
  }
});

test('computeReviewDiff probes HEAD~1 for workflow_dispatch when working dir has history', () => {
  const { repo } = buildFixtureRepo();
  try {
    // workflow_dispatch has no PR/Push-specific refs, so the dispatcher
    // falls through to the HEAD~1 probe in the actual working dir.
    // Regression: an earlier revision branched on `eventContext.repository`
    // (always a slug like "owner/repo") and always picked `/dev/null`, so
    // this path returned the placeholder for every workflow_dispatch run.
    // The AI reviewer caught it on PR #36; this test pins the fix.
    const { diff: result } = computeReviewDiff({ eventName: 'workflow_dispatch' }, repo);
    assert.notEqual(
      result,
      '',
      'workflow_dispatch with HEAD~1 in the working dir must produce a real diff, not an empty one',
    );
    assert.ok(/src\/foo\.ts/.test(result), 'filtered diff must contain the source change');
    assert.ok(!/dist\/main\.cjs/.test(result), 'dist bundles must remain filtered out');
    assert.ok(!/packages\/x\/dist/.test(result), 'per-package dist bundles must remain filtered out');
  } finally {
    rmFixture(repo);
  }
});

test('computeReviewDiff throws when git diff fails (e.g. not a git repo)', () => {
  const nonRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-review-diff-nonrepo-'));
  try {
    assert.throws(
      () => computeReviewDiff({ eventName: 'pull_request', baseSha: 'deadbeef', headSha: 'feedface' }, nonRepo),
      /git diff .* failed/,
    );
  } finally {
    rmFixture(nonRepo);
  }
});

test('computeReviewDiff handles a push event with before..after', () => {
  const { repo, baseSha, headSha } = buildFixtureRepo();
  try {
    const { diff: result } = computeReviewDiff(
      { eventName: 'push', before: baseSha, after: headSha },
      repo,
    );

    assert.notEqual(result, '');
    assert.ok(result.includes('src/foo.ts'));
    assert.ok(!result.includes('dist/main.cjs'));
  } finally {
    rmFixture(repo);
  }
});

test('computeReviewDiff truncates diffs larger than REVIEW_DIFF_MAX_BYTES and flags truncated', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-review-diff-huge-'));
  try {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'seed.ts'), 'export const seed = 1;\n', 'utf8');
    runGit(repo, ['init', '-q', '-b', 'main']);
    runGit(repo, ['config', 'user.email', 'test@example.com']);
    runGit(repo, ['config', 'user.name', 'Test']);
    runGit(repo, ['add', '.']);
    runGit(repo, ['commit', '-q', '-m', 'init']);
    const baseSha = runGit(repo, ['rev-parse', 'HEAD']).stdout.trim();

    const lineCount = Math.ceil(280_000 / 80);
    const huge = Array.from({ length: lineCount }, (_, i) => `line ${i.toString().padStart(8, '0')} ${'x'.repeat(55)}`).join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'huge.ts'), `${huge}\n`, 'utf8');
    runGit(repo, ['add', '.']);
    runGit(repo, ['commit', '-q', '-m', 'add huge file']);
    const headSha = runGit(repo, ['rev-parse', 'HEAD']).stdout.trim();

    const { diff: result, truncated, fullDiff, changedFiles } = computeReviewDiff(
      { eventName: 'pull_request', baseSha, headSha },
      repo,
    );

    assert.ok(result.length <= REVIEW_DIFF_MAX_BYTES && result.length > REVIEW_DIFF_MAX_BYTES - 100, 'cut at the last whole line under the cap');
    assert.ok(result.endsWith('\n') && fullDiff.startsWith(result));
    assert.match(fullDiff, /line 00003499/, 'the rest is kept for checking findings');
    assert.deepEqual(changedFiles, [{ path: 'src/huge.ts', added: lineCount, removed: 0 }]);
    assert.equal(truncated, true, 'truncation must be reported so the caller can tell the model');
  } finally {
    rmFixture(repo);
  }
});
test('repository diff settings do not change the diff format', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-review-diff-config-'));
  try {
    runGit(repo, ['init', '-q', '-b', 'main']);
    runGit(repo, ['config', 'user.email', 't@t']);
    runGit(repo, ['config', 'user.name', 't']);
    runGit(repo, ['config', 'diff.noprefix', 'true']);
    runGit(repo, ['config', 'color.diff', 'always']);
    fs.writeFileSync(path.join(repo, 'a.ts'), 'const a = 1;\n');
    runGit(repo, ['add', '.']);
    runGit(repo, ['commit', '-qm', 'one']);
    const baseSha = runGit(repo, ['rev-parse', 'HEAD']).stdout.trim();
    fs.writeFileSync(path.join(repo, 'a.ts'), 'const a = 2;\n');
    runGit(repo, ['commit', '-qam', 'two']);
    const headSha = runGit(repo, ['rev-parse', 'HEAD']).stdout.trim();

    const { diff } = computeReviewDiff({ eventName: 'pull_request', baseSha, headSha }, repo);

    assert.match(diff, /^diff --git a\/a\.ts b\/a\.ts$/m);
    assert.ok(!diff.includes('\u001b['), 'diff has color codes');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('every changed file is listed: renames, binaries, odd names and generated ones', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-review-diff-list-'));
  try {
    runGit(repo, ['init', '-q', '-b', 'main']);
    runGit(repo, ['config', 'user.email', 'test@example.com']);
    runGit(repo, ['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(repo, 'old name.ts'), 'a\nb\nc\nd\n');
    fs.writeFileSync(path.join(repo, 'gone.ts'), 'x\n');
    runGit(repo, ['add', '.']);
    runGit(repo, ['commit', '-q', '-m', 'init']);
    const baseSha = runGit(repo, ['rev-parse', 'HEAD']).stdout.trim();
    fs.renameSync(path.join(repo, 'old name.ts'), path.join(repo, 'new\tname.ts'));
    fs.appendFileSync(path.join(repo, 'new\tname.ts'), 'e\n');
    fs.rmSync(path.join(repo, 'gone.ts'));
    fs.writeFileSync(path.join(repo, 'image.png'), Buffer.from([0, 1, 2, 0]));
    fs.mkdirSync(path.join(repo, 'dist'));
    fs.writeFileSync(path.join(repo, 'dist', 'main.cjs'), 'bundle\n');
    runGit(repo, ['add', '.']);
    runGit(repo, ['commit', '-q', '-m', 'change']);
    const headSha = runGit(repo, ['rev-parse', 'HEAD']).stdout.trim();

    const { changedFiles, truncated } = computeReviewDiff({ eventName: 'pull_request', baseSha, headSha }, repo);
    assert.equal(truncated, false);
    assert.deepEqual([...changedFiles].sort((a, b) => (a.path < b.path ? -1 : 1)), [
      { path: 'dist/main.cjs', added: 1, removed: 0, generated: true },
      { path: 'gone.ts', added: 0, removed: 1 },
      { path: 'image.png', added: null, removed: null },
      { path: 'new\tname.ts', added: 1, removed: 0 },
    ]);
  } finally {
    rmFixture(repo);
  }
});
