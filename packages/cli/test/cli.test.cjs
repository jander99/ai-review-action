const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { main } = require('../dist-test/cli.cjs');

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
}

/** A branch with one committed, one unstaged and one untracked change. */
function tempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 't');
  // Settings that would change the diff format if they leaked into it.
  git(dir, 'config', 'diff.noprefix', 'true');
  git(dir, 'config', 'color.diff', 'always');
  fs.writeFileSync(path.join(dir, 'a.ts'), 'const a = 1;\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'secret.env\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'one');
  git(dir, 'switch', '-qc', 'feat');
  fs.writeFileSync(path.join(dir, 'b.ts'), 'const committed = 2;\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'two');
  fs.writeFileSync(path.join(dir, 'a.ts'), 'const unstaged = 3;\n');
  fs.writeFileSync(path.join(dir, 'new.ts'), 'const untracked = 4;\n');
  fs.writeFileSync(path.join(dir, 'secret.env'), 'IGNORED_SECRET=1\n');
  return dir;
}

function harness(dir) {
  const seen = { llm: [], out: [], err: [] };
  const capabilities = { structuredOutput: false, maxInputTokens: 100000, supportsSeed: false };
  const llm = {
    provider: 'fake',
    capabilities,
    async complete(req) {
      seen.llm.push(req);
      return { value: { findings: [] }, usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const decision = {
    provider: 'fake',
    capabilities,
    async decide() {
      return { answers: { risk: { type: 'choice', probabilities: { low: 0.9 } } }, usage: { inputTokens: 1 } };
    },
  };
  const deps = {
    cwd: dir,
    env: { ...process.env, LLM_API_KEY: 'k', DECISION_API_KEY: 'k' },
    out: (t) => seen.out.push(t),
    err: (t) => seen.err.push(t),
    clientFactories: { llm: () => llm, decision: () => decision },
  };
  return { seen, deps };
}

test('reviews committed, unstaged and untracked changes without touching the repo', async () => {
  const dir = tempRepo();
  const before = git(dir, 'status', '--porcelain');
  const head = git(dir, 'rev-parse', 'HEAD');
  const { seen, deps } = harness(dir);

  assert.equal(await main([], deps), 0, seen.err.join('\n'));

  const prompt = seen.llm.map((r) => JSON.stringify(r)).join('\n');
  for (const text of ['const committed', 'const unstaged', 'const untracked']) assert.ok(prompt.includes(text), text);
  assert.ok(!prompt.includes('IGNORED_SECRET'));
  assert.match(seen.err.join('\n'), /Includes untracked files: new\.ts/);
  assert.equal(git(dir, 'status', '--porcelain'), before);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), head);
});

test('says so when there is nothing to review', async () => {
  const dir = tempRepo();
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'three');
  const { seen, deps } = harness(dir);

  assert.equal(await main(['--base', 'HEAD'], deps), 0);
  assert.match(seen.out.join('\n'), /Nothing to review/);
  assert.equal(seen.llm.length, 0);
});
