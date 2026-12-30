const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { main } = require('../dist-test/cli.cjs');

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
}

// Agentic tests build the real LLM client, which must never be used.
globalThis.fetch = () => { throw new Error('tests must not use the network'); };

const temps = [];
after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-'));
  temps.push(dir);
  return dir;
}

/** A branch with one committed, one unstaged and one untracked change. */
function tempRepo() {
  const dir = tempDir();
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

const MODES = ['one-shot', 'agentic'];

/** Fake models for either mode; `seen.llm` gets what the proposer is asked. */
function harness(dir, { mode = 'one-shot', findings = [], fail = false, decisionTokens } = {}) {
  const seen = { llm: [], out: [], err: [] };
  const capabilities = { structuredOutput: false, maxInputTokens: 100000, supportsSeed: false };
  const usage = { inputTokens: 1, outputTokens: 1 };
  const propose = (req) => {
    seen.llm.push(req);
    if (fail) throw new Error('provider down');
    return { findings };
  };
  const llm = { provider: 'fake', capabilities, complete: async (req) => ({ value: propose(req), usage }) };
  const agent = async (req) => ({ findings: propose(req), usage, lookups: [], turns: 1, resends: 0, transcript: [] });
  const decision = {
    provider: 'fake',
    capabilities: decisionTokens ? { ...capabilities, maxInputTokens: decisionTokens } : capabilities,
    async decide(req) {
      const answers = req.questions.supported
        ? { supported: { type: 'noul', pTrue: 0.9 }, severity: { type: 'choice', probabilities: { blocker: 0.9 } } }
        : { risk: { type: 'choice', probabilities: { low: 0.9 } } };
      return { answers, usage: { inputTokens: 1 } };
    },
  };
  const deps = {
    cwd: dir,
    env: { ...process.env, LLM_API_KEY: 'k', DECISION_API_KEY: 'k' },
    out: (t) => seen.out.push(t),
    err: (t) => seen.err.push(t),
    clientFactories: mode === 'agentic' ? { agent, decision: () => decision } : { llm: () => llm, decision: () => decision },
  };
  return { seen, deps, run: (args) => main(['--review-mode', mode, ...args], deps) };
}

for (const mode of MODES) {
  test(`${mode}: reviews committed, unstaged and untracked changes without touching the repo`, async () => {
    const dir = tempRepo();
    const before = git(dir, 'status', '--porcelain');
    const head = git(dir, 'rev-parse', 'HEAD');
    const { seen, run } = harness(dir, { mode });

    assert.equal(await run([]), 0, seen.err.join('\n'));

    const prompt = seen.llm.map((r) => JSON.stringify(r)).join('\n');
    for (const text of ['const committed', 'const unstaged', 'const untracked']) assert.ok(prompt.includes(text), text);
    assert.ok(!prompt.includes('IGNORED_SECRET'));
    assert.match(seen.err.join('\n'), /Includes untracked files: new\.ts/);
    assert.equal(git(dir, 'status', '--porcelain'), before);
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head);
  });
}

test('says so when there is nothing to review', async () => {
  const dir = tempRepo();
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'three');
  const { seen, deps } = harness(dir);

  assert.equal(await main(['--base', 'HEAD'], deps), 0);
  assert.match(seen.out.join('\n'), /Nothing to review/);
  assert.equal(seen.llm.length, 0);
});

const finding = {
  file: 'b.ts',
  relatedFiles: [],
  startLine: 1,
  endLine: 1,
  title: 'Broken',
  claim: 'It is broken.',
  evidence: 'const committed = 2;',
  suggestedFix: null,
  category: 'correctness',
};

for (const mode of MODES) {
  test(`${mode}: a truncated diff exits 2`, async () => {
    const dir = tempRepo();
    fs.writeFileSync(path.join(dir, 'big.ts'), '// filler line\n'.repeat(20000));
    const { seen, run } = harness(dir, { mode });

    assert.equal(await run([]), 2, seen.err.join('\n'));
    assert.match(seen.err.join('\n'), /too large to review/);
  });

  test(`${mode}: a finding too large to judge exits 2`, async () => {
    const { seen, run } = harness(tempRepo(), { mode, findings: [finding], decisionTokens: 10 });

    assert.equal(await run([]), 2, seen.err.join('\n'));
    assert.match(seen.err.join('\n'), /too large to review/);
  });

  test(`${mode}: a blocking finding in a truncated diff still exits 1`, async () => {
    const dir = tempRepo();
    fs.writeFileSync(path.join(dir, 'z-big.ts'), '// filler line\n'.repeat(20000));
    const { seen, run } = harness(dir, { mode, findings: [finding] });

    assert.equal(await run([]), 1, seen.err.join('\n'));
  });

  test(`${mode}: a blocking verdict exits 1 and --out is written from the current directory`, async () => {
    const dir = tempRepo();
    fs.mkdirSync(path.join(dir, 'sub'));
    const { seen, run } = harness(path.join(dir, 'sub'), { mode, findings: [finding] });

    assert.equal(await run(['--out', 'review.md']), 1, seen.err.join('\n'));
    assert.match(seen.err.join('\n'), /Verdict: block/);
    assert.equal(fs.readFileSync(path.join(dir, 'sub', 'review.md'), 'utf8'), seen.out.join('\n'));
  });

  test(`${mode}: --context-paths and file: prompts are relative to the current directory`, async () => {
    const dir = tempRepo();
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'ctx.md'), 'CONTEXT FROM SUB\n');
    fs.writeFileSync(path.join(dir, 'sub', 'prompt.md'), 'PROMPT FROM SUB\n');
    const { seen, run } = harness(path.join(dir, 'sub'), { mode });

    assert.equal(await run(['--context-paths', 'ctx.md', '--prompts', 'file:prompt.md']), 0, seen.err.join('\n'));
    const prompt = seen.llm.map((r) => JSON.stringify(r)).join('\n');
    assert.ok(prompt.includes('CONTEXT FROM SUB'));
    assert.ok(prompt.includes('PROMPT FROM SUB'));
  });

  test(`${mode}: a failed provider exits 2`, async () => {
    const { seen, run } = harness(tempRepo(), { mode, fail: true });

    assert.equal(await run([]), 2);
    assert.match(seen.err.join('\n'), /Review incomplete/);
  });
}

test('setup errors say what is wrong', async () => {
  const dir = tempRepo();
  const { deps } = harness(dir);

  await assert.rejects(main(['--base', 'nope'], deps), /base ref not found: nope/);
  await assert.rejects(main(['--llm-provider', 'anthropic'], deps), /^Error: pass --llm-model with/);
  await assert.rejects(main([], { ...deps, env: { ...deps.env, LLM_API_KEY: '' } }), /set LLM_API_KEY/);

  const empty = tempDir();
  git(empty, 'init', '-q');
  await assert.rejects(main([], { ...deps, cwd: empty }), /no commits yet/);
});

test('the command itself exits 2 on a setup error', () => {
  const bundle = path.join(__dirname, '..', 'dist-test', 'cli.cjs');
  const env = { ...process.env, LLM_API_KEY: '', DECISION_API_KEY: '' };
  const result = spawnSync(process.execPath, [bundle], { cwd: tempRepo(), env, encoding: 'utf8' });

  assert.equal(result.status, 2);
  assert.match(result.stderr, /set LLM_API_KEY/);
});

test('--help prints usage', async () => {
  const { seen, deps } = harness(tempDir());

  assert.equal(await main(['--help'], deps), 0);
  assert.match(seen.out.join('\n'), /Usage: ai-review/);
});

test('a change the review cannot see is nothing to review', async () => {
  const dir = tempRepo();
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'three');
  fs.mkdirSync(path.join(dir, 'dist'));
  fs.writeFileSync(path.join(dir, 'dist', 'main.cjs'), 'bundle\n');
  const { seen, deps } = harness(dir);

  assert.equal(await main(['--base', 'HEAD'], deps), 0);
  assert.match(seen.out.join('\n'), /Nothing to review/);
  assert.equal(seen.llm.length, 0);
});

test('a detached HEAD is named by its short SHA', async () => {
  const dir = tempRepo();
  git(dir, 'switch', '-q', '--detach');
  const { seen, deps } = harness(dir);

  assert.equal(await main([], deps), 0, seen.err.join('\n'));
  const sha = git(dir, 'rev-parse', '--short', 'HEAD').trim();
  assert.match(seen.err.join('\n'), new RegExp(`Reviewing ${sha} against`));
});
