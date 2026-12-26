/** The repository a lookup sees must not hold the fix a mined case came from. */
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { openRepo } = require('../dist-test/index.cjs');

const root = join(__dirname, '../../..');
const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** An upstream repo: a buggy commit, then a fix that adds a test and a changelog line. */
function upstream(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  writeFileSync(join(dir, 'a.js'), 'buggy\n');
  writeFileSync(join(dir, 'a.test.js'), 'old test\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'one');
  const parent = git(dir, 'rev-parse', 'HEAD');
  writeFileSync(join(dir, 'a.js'), 'fixed\n');
  writeFileSync(join(dir, 'a.test.js'), 'old test\nregression test\n');
  writeFileSync(join(dir, 'CHANGELOG'), 'fixes the bug\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'two');
  return { parent, fix: git(dir, 'rev-parse', 'HEAD') };
}

const caseAt = (kind, sha) => ({ id: `${kind}-x`, kind, source: `o/r: ${sha.slice(0, 7)}`, origin: { repo: 'o/r', sha }, title: '', diff: '', files: { 'a.js': 'buggy\n' }, bugs: [] });

test('a mined case is read at the parent of its fix, fetched into a shallow cache', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'repo-view-'));
  try {
    const { fix } = upstream(join(tmp, 'up'));
    const dir = join(tmp, 'cache', 'o__r');
    mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q');
    git(dir, 'remote', 'add', 'origin', `file://${join(tmp, 'up')}`);

    // A clean case at the same commit is opened first, so the cache holds the
    // fix but not its parent, and the mined case has to deepen it.
    const clean = openRepo(caseAt('clean', fix), root, join(tmp, 'cache'));
    assert.deepEqual(clean.read('a.test.js'), ['old test', 'regression test', '']);

    const mined = openRepo(caseAt('mined', fix), root, join(tmp, 'cache'));
    assert.deepEqual(mined.read('a.test.js'), ['old test', '']);
    assert.equal(mined.read('CHANGELOG'), null);
    assert.deepEqual(mined.search('regression test'), []);
    assert.deepEqual(mined.read('a.js'), ['buggy', '']);
    // Seeded and clean cases still see their own commit.
    assert.deepEqual(clean.search('fixes the bug'), ['CHANGELOG:1:fixes the bug']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

const dir = join(__dirname, '../cases');
const own = readdirSync(dir).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8'))).filter((c) => c.kind === 'mined' && !c.origin);
const shallow = git(root, 'rev-parse', '--is-shallow-repository') === 'true';

test("this repo's mined cases show no file as the fix left it", { skip: shallow && 'needs the full history' }, () => {
  assert.ok(own.length > 0);
  for (const c of own) {
    const fix = /\b[0-9a-f]{7,40}\b/.exec(c.source)[0];
    const view = openRepo(c, root, '/nonexistent');
    const text = (rev, path) => { try { return execFileSync('git', ['-C', root, 'show', `${rev}:${path}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1e8 }); } catch { return null; } };
    for (const [path, body] of Object.entries(c.files)) assert.equal(body, text(`${fix}^`, path), `${c.id}: ${path} is not the parent's file`);
    for (const path of git(root, 'diff', '--name-only', `${fix}^`, fix).split('\n')) {
      const seen = view.read(path)?.join('\n') ?? null;
      assert.notEqual(seen, text(fix, path), `${c.id}: ${path} is visible as fixed`);
    }
  }
});
