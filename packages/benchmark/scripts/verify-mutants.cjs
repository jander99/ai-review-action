// Runs each external case's upstream tests with and without its edit, to show
// that a seeded edit breaks a test and a clean edit does not. Needs the
// toolchains in verify/Dockerfile; run it through verify/run.sh.
//
//   node scripts/verify-mutants.cjs [--suite main|held-out] [--repo owner/name] [--case id]
//
// The pinned tree is checked out whole, so export-ignored test files are kept.
// Per case: the test command (verify/repos.json, a per-case filter or the repo
// default) runs on the pinned checkout (must pass), then with the case's edit
// applied (seeded: must fail; clean: must pass). A clean case that takes a whole
// commit runs at the commit's parent, then at the commit. Results go to the
// suite's verification.json; a full run replaces it, a partial run updates its cases.
'use strict';
const { spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');

const here = __dirname;
const repos = JSON.parse(readFileSync(join(here, '..', 'verify', 'repos.json'), 'utf8'));
const cache = resolve(process.env.CASE_REPO_CACHE || join(here, '..', '..', '..', '.cache', 'case-repos'));
const work = process.env.VERIFY_WORK || '/work';
const logDir = process.env.VERIFY_LOGS || join(work, '_logs');

const arg = (name) => { const i = process.argv.indexOf(name); return i < 0 ? null : process.argv[i + 1]; };
const heldOut = arg('--suite') === 'held-out';
const definitions = JSON.parse(readFileSync(heldOut ? join(here, '..', 'heldout', 'case-definitions.json') : join(here, 'case-definitions.json'), 'utf8'));
const outFile = join(here, '..', heldOut ? 'heldout' : '.', 'verification.json');
const onlyRepo = arg('--repo');
const onlyCase = arg('--case');

const sh = (command, cwd, log) => {
  const r = spawnSync('bash', ['-o', 'pipefail', '-c', command], { cwd, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 40 * 60 * 1000 });
  if (log) writeFileSync(log, `$ ${command}\n${r.stdout || ''}${r.stderr || ''}\nexit ${r.status} ${r.signal || ''}\n`);
  return r.status === 0;
};

/** Keep one case's outcome; `mutant` is the run with the case's change in place. */
function record(d, command, baseline, mutant) {
  const expected = d.kind === 'clean';
  const ok = baseline === true && mutant === expected;
  results[d.id] = { kind: d.kind, command, baseline: baseline === null ? 'edit-not-applicable' : baseline ? 'pass' : 'fail', mutant: mutant === null ? 'not-run' : mutant ? 'pass' : 'fail', ok };
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${d.id}  baseline=${results[d.id].baseline} mutant=${results[d.id].mutant}`);
}

mkdirSync(logDir, { recursive: true });
const results = {};
let failed = 0;
const byRepo = new Map();
for (const d of definitions) {
  if ((onlyRepo && d.repo !== onlyRepo) || (onlyCase && d.id !== onlyCase)) continue;
  // Each pinned commit needs its own checkout; setup comes from its first case.
  const group = `${d.repo}@${d.sha}`;
  if (!byRepo.has(group)) byRepo.set(group, []);
  byRepo.get(group).push(d);
}

for (const [group, cases] of byRepo) {
  const [repo, pinned] = group.split('@');
  const cfg = repos[repo];
  const clone = repo.replace('/', '__');
  const slug = pinned ? `${clone}-${pinned.slice(0, 7)}` : clone;
  if (!cfg) { console.log(`${repo}: no entry in verify/repos.json`); failed += cases.length; continue; }
  const dir = join(work, slug);
  if (!existsSync(dir)) {
    if (!sh(`mkdir -p '${dir}' && export GIT_INDEX_FILE="$(mktemp -u)" && git --git-dir='${join(cache, clone, '.git')}' --work-tree='${dir}' read-tree ${cases[0].sha} && git --git-dir='${join(cache, clone, '.git')}' --work-tree='${dir}' checkout-index -a -f`, work, join(logDir, `${slug}.clone.log`))) {
      console.log(`${repo}: checkout failed`); failed += cases.length; continue;
    }
  }
  console.log(`${repo}: setup`);
  if (!sh(cases[0].setup ?? cfg.setup, dir, join(logDir, `${slug}.setup.log`))) {
    console.log(`${repo}: setup failed (${logDir}/${slug}.setup.log)`); failed += cases.length; continue;
  }
  for (const d of cases) {
    const command = d.test ?? cfg.test.replace('{filter}', cfg.cases[d.id] ?? cfg.default).trim();
    const log = (what) => join(logDir, `${d.id}.${what}.log`);
    const git = (...args) => spawnSync('git', ['-C', join(cache, clone), ...args], { encoding: 'utf8', maxBuffer: 1 << 26 });
    if (d.whole) {
      const paths = git('diff', '--name-only', '--no-renames', `${d.sha}~1`, d.sha).stdout.split('\n').filter(Boolean);
      const at = (rev) => paths.map((path) => { const r = git('show', `${rev}:${path}`); return [join(dir, path), r.status === 0 ? r.stdout : null]; });
      const put = (files) => { for (const [path, text] of files) { if (text === null) rmSync(path, { force: true }); else { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); } } };
      let before;
      try { put(at(`${d.sha}~1`)); before = paths.length > 0 && sh(command, dir, log('baseline')); } finally { put(at(d.sha)); }
      record(d, command, before, sh(command, dir, log('mutant')));
      continue;
    }
    const target = join(dir, d.file);
    const original = readFileSync(target, 'utf8');
    let edited = null;
    if (d.kind === 'mined') {
      const parent = git('show', `${d.sha}~1:${d.file}`);
      if (parent.status === 0) edited = parent.stdout;
    } else {
      const parts = original.split(d.find);
      if (parts.length === 2) edited = parts.join(d.replace);
    }
    let baseline = null;
    let mutant = null;
    if (edited !== null) {
      baseline = sh(command, dir, log('baseline'));
      writeFileSync(target, edited);
      try { mutant = sh(command, dir, log('mutant')); } finally { writeFileSync(target, original); }
    }
    record(d, command, baseline, mutant);
  }
}

const previous = onlyRepo || onlyCase ? JSON.parse(existsSync(outFile) ? readFileSync(outFile, 'utf8') : '{}') : {};
const merged = { ...previous, ...results };
const sorted = Object.fromEntries(Object.keys(merged).sort().map((k) => [k, merged[k]]));
writeFileSync(outFile, JSON.stringify(sorted, null, 2) + '\n');
const passed = Object.values(results).filter((r) => r.ok).length;
console.log(`${passed}/${Object.keys(results).length} as expected`);
if (failed) process.exitCode = 1;
