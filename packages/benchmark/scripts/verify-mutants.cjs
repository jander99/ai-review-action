// Runs each external case's upstream tests with and without its edit, to show
// that a seeded edit breaks a test and a clean edit does not. Needs the
// toolchains in verify/Dockerfile; run it through verify/run.sh.
//
//   node scripts/verify-mutants.cjs [--repo owner/name] [--case id] [--keep]
//
// The pinned tree is checked out whole, so export-ignored test files are kept.
// Per case: the test command (verify/repos.json, a per-case filter or the repo
// default) runs on the pinned checkout (must pass), then with the case's edit
// applied (seeded: must fail; clean: must pass). Results go to
// verification.json; a full run replaces it, a partial run updates its cases.
'use strict';
const { spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join, resolve } = require('node:path');

const here = __dirname;
const definitions = JSON.parse(readFileSync(join(here, 'case-definitions.json'), 'utf8'));
const repos = JSON.parse(readFileSync(join(here, '..', 'verify', 'repos.json'), 'utf8'));
const cache = resolve(process.env.CASE_REPO_CACHE || join(here, '..', '..', '..', '.cache', 'case-repos'));
const work = process.env.VERIFY_WORK || '/work';
const outFile = join(here, '..', 'verification.json');
const logDir = process.env.VERIFY_LOGS || join(work, '_logs');

const arg = (name) => { const i = process.argv.indexOf(name); return i < 0 ? null : process.argv[i + 1]; };
const onlyRepo = arg('--repo');
const onlyCase = arg('--case');

const sh = (command, cwd, log) => {
  const r = spawnSync('bash', ['-o', 'pipefail', '-c', command], { cwd, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 40 * 60 * 1000 });
  if (log) writeFileSync(log, `$ ${command}\n${r.stdout || ''}${r.stderr || ''}\nexit ${r.status} ${r.signal || ''}\n`);
  return r.status === 0;
};

mkdirSync(logDir, { recursive: true });
const results = {};
let failed = 0;
const byRepo = new Map();
for (const d of definitions) {
  if ((onlyRepo && d.repo !== onlyRepo) || (onlyCase && d.id !== onlyCase)) continue;
  if (!byRepo.has(d.repo)) byRepo.set(d.repo, []);
  byRepo.get(d.repo).push(d);
}

for (const [repo, cases] of byRepo) {
  const cfg = repos[repo];
  const slug = repo.replace('/', '__');
  if (!cfg) { console.log(`${repo}: no entry in verify/repos.json`); failed += cases.length; continue; }
  const dir = join(work, slug);
  if (!existsSync(dir)) {
    if (!sh(`mkdir -p '${dir}' && export GIT_INDEX_FILE="$(mktemp -u)" && git --git-dir='${join(cache, slug, '.git')}' --work-tree='${dir}' read-tree ${cases[0].sha} && git --git-dir='${join(cache, slug, '.git')}' --work-tree='${dir}' checkout-index -a -f`, work, join(logDir, `${slug}.clone.log`))) {
      console.log(`${repo}: checkout failed`); failed += cases.length; continue;
    }
  }
  console.log(`${repo}: setup`);
  if (!sh(cfg.setup, dir, join(logDir, `${slug}.setup.log`))) {
    console.log(`${repo}: setup failed (${logDir}/${slug}.setup.log)`); failed += cases.length; continue;
  }
  for (const d of cases) {
    const command = cfg.test.replace('{filter}', cfg.cases[d.id] ?? cfg.default).trim();
    const log = (what) => join(logDir, `${d.id}.${what}.log`);
    const target = join(dir, d.file);
    const original = readFileSync(target, 'utf8');
    const parts = original.split(d.find);
    let baseline = null;
    let mutant = null;
    if (parts.length === 2) {
      baseline = sh(command, dir, log('baseline'));
      writeFileSync(target, parts.join(d.replace));
      try { mutant = sh(command, dir, log('mutant')); } finally { writeFileSync(target, original); }
    }
    const expected = d.kind === 'seeded' ? false : true;
    const ok = baseline === true && mutant === expected;
    results[d.id] = { kind: d.kind, command, baseline: baseline === null ? 'edit-not-applicable' : baseline ? 'pass' : 'fail', mutant: mutant === null ? 'not-run' : mutant ? 'pass' : 'fail', ok };
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${d.id}  baseline=${results[d.id].baseline} mutant=${results[d.id].mutant}`);
  }
}

const previous = onlyRepo || onlyCase ? JSON.parse(existsSync(outFile) ? readFileSync(outFile, 'utf8') : '{}') : {};
const merged = { ...previous, ...results };
const sorted = Object.fromEntries(Object.keys(merged).sort().map((k) => [k, merged[k]]));
writeFileSync(outFile, JSON.stringify(sorted, null, 2) + '\n');
const passed = Object.values(results).filter((r) => r.ok).length;
console.log(`${passed}/${Object.keys(results).length} as expected`);
if (failed) process.exitCode = 1;
