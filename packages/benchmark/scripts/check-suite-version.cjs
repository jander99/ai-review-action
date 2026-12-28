/**
 * Fails when the cases changed (the suite hash moved) without a higher suite
 * version. The hash test cannot see this: it only knows the current file.
 *
 *   node packages/benchmark/scripts/check-suite-version.cjs <base-commit>
 */

const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');

const SUITES = ['packages/benchmark/suite.json', 'packages/benchmark/heldout/suite.json'];

function checkVersionBump(base, head) {
  if (head.hash !== base.hash && !(head.version > base.version)) {
    throw new Error(`cases changed; bump the suite version (still ${head.version}, base is ${base.version})`);
  }
  if (head.version < base.version) throw new Error(`suite version went down (${base.version} to ${head.version})`);
}

function main(ref) {
  if (!ref) throw new Error('usage: check-suite-version.cjs <base-commit>');
  const root = resolve(__dirname, '..', '..', '..');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  for (const suite of SUITES) {
    // A base without a suite has nothing to compare against.
    if (!git('ls-tree', '--name-only', ref, '--', suite).trim()) continue;
    checkVersionBump(JSON.parse(git('show', `${ref}:${suite}`)), JSON.parse(readFileSync(join(root, suite), 'utf8')));
  }
}

if (require.main === module) {
  try {
    main(process.argv[2]);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

module.exports = { checkVersionBump };
