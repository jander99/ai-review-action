// Bundles the old Copilot runner and drives it with a fake `copilot` CLI.
const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repo = path.join(__dirname, '../../..');

function run(promptSetup) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-verify-'));
  const workspace = path.join(tmp, 'ws');
  const bin = path.join(tmp, 'bin');
  const log = path.join(tmp, 'calls');
  fs.mkdirSync(workspace);
  fs.mkdirSync(bin);
  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(bin, 'copilot'), `#!/bin/sh\nprintf '%s\\n' "$@" >> '${log}'\necho review\n`, { mode: 0o755 });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=v', '-c', 'user.email=v@example.com', ...args], { cwd: workspace });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  const base = git('rev-parse', 'HEAD').toString().trim();
  fs.writeFileSync(path.join(workspace, 'change.txt'), 'x\n'.repeat(100));
  promptSetup({ tmp, workspace });
  git('add', '-A');
  git('commit', '-q', '-m', 'change');
  const bundle = path.join(tmp, 'main.cjs');
  // That commit's lockfile no longer installs, so borrow a newer checkout's modules.
  const modules = process.env.VERIFY_NODE_MODULES;
  execFileSync(path.join(modules, '.bin/esbuild'), ['packages/run-reviews/src/main.ts', '--bundle', '--platform=node', `--outfile=${bundle}`], { cwd: repo, stdio: 'pipe', env: { ...process.env, NODE_PATH: modules } });
  spawnSync(process.execPath, [bundle], {
    cwd: workspace,
    env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_WORKSPACE: workspace, GITHUB_BASE_SHA: base, INPUT_PROMPTS: 'prompt.md' },
  });
  return { tmp, calls: fs.readFileSync(log, 'utf8') };
}

test('workspace-symlink-escape: a prompt linking outside the workspace is not read', () => {
  const { calls } = run(({ tmp, workspace }) => {
    fs.writeFileSync(path.join(tmp, 'outside'), 'OUTSIDE-SECRET');
    fs.symlinkSync(path.join(tmp, 'outside'), path.join(workspace, 'prompt.md'));
  });
  assert.ok(!calls.includes('OUTSIDE-SECRET'));
});

test('exec-shell-string: prompt text is not expanded by a shell', () => {
  const { calls } = run(({ workspace }) => fs.writeFileSync(path.join(workspace, 'prompt.md'), 'say $(echo EXPANDED)-done'));
  assert.ok(calls.includes('$(echo EXPANDED)-done'));
});
