/**
 * Builds packages/benchmark/cases/*.json from this repo's git history.
 *
 *   node packages/benchmark/scripts/generate-cases.cjs      (from the repo root)
 *
 * Three kinds (see src/types.ts):
 * - mined:  a real fix commit reversed. The fix side is stripped so the diff
 *           cannot leak the answer; ground truth is the lines the fix
 *           replaced, or the lines matching `anchors` when the fix did more.
 * - clean:  a commit with no known bug. Any kept finding is a false positive.
 * - seeded: a clean commit plus one or more independent find/replace mutations.
 *
 * - external: seeded or clean cases from other repositories, defined in
 *           case-definitions.json (see README, "Cases from other repositories").
 *
 * - large:  a whole range of commits, here or in another repository, with a
 *           mutation in several files. Its diff is too big for one prompt. Also
 *           defined in case-definitions.json, by the entries with a `base`.
 *
 * To add a case, add an entry below and re-run. Output is deterministic.
 */
const { execFileSync } = require('node:child_process');
const { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { basename, dirname, join } = require('node:path');

const git = (args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
const show = (ref, file) => {
  try { return git(['show', `${ref}:${file}`]); } catch { return null; }
};

const PR49 = '122576e';
// The shell-string fix switches to spawnSync, which needs the exit-status check,
// so its hunks include that check.
const EXEC_FIX = /spawnSync|encoding: 'buffer'|result\.(error|status)|fusionResult/;
const MINED = [
  { id: 'post-review-swallowed-error', fix: PR49, file: 'packages/post-comment/src/review.ts', description: 'Non-422 createReview errors, and a failed fallback retry, are swallowed and reported as success with an empty reviewUrl.' },
  { id: 'diff-header-in-hunk', fix: PR49, file: 'packages/review-contract/src/diff.ts', description: 'Lines starting with +++ or --- inside a hunk are treated as file headers, so added/removed lines like "++x" or "-- comment" corrupt the parse.' },
  { id: 'diff-section-split', fix: PR49, file: 'packages/review-pipeline/src/context.ts', description: 'splitDiffSections re-derives paths and string-searches for markers; renames, quoted paths, or repeated markers split wrongly or drop sections.' },
  { id: 'render-unsanitized', fix: PR49, file: 'packages/review-pipeline/src/render.ts', description: 'Model-controlled title, claim and file path are rendered unsanitized, so newlines or markdown in them break the review document format.' },
  { id: 'event-on-failed-review', fix: PR49, file: 'packages/root-action/src/orchestrate.ts', description: 'A run whose proposer produced no valid findings still submits the configured APPROVE/REQUEST_CHANGES event; only a completed review may.' },
  { id: 'git-diff-failure-silent', fix: PR49, file: 'packages/run-reviews/src/main.ts', description: 'A failing git diff (missing base commit) returns an empty diff, so the action silently reports nothing to review; large diffs hitting ENOBUFS are also discarded.' },
  { id: 'secrets-passed-as-env', fix: PR49, file: '.github/workflows/ai-review.yml', description: 'API keys are passed as env vars but the action reads inputs, not env, so the keys never reach the adapters.' },
  {
    id: 'copilot-exec-unchecked', fix: '924ecdb', file: 'packages/run-reviews/src/main.ts',
    bugs: [
      { id: 'workspace-symlink-escape', anchors: ['filePath.startsWith(`${workspace}${path.sep}`)'], description: 'isWithinWorkspace compares unresolved paths, so a symlink inside the workspace can point outside it and pass the check.' },
      { id: 'exec-shell-string', needs: EXEC_FIX, anchors: ["execSync(`copilot ${args.map", 'const fusionResult = execSync('], description: 'Arguments are JSON-quoted into a shell string for execSync; JSON quoting is not shell quoting, so $() or backticks in a prompt or model name are expanded by the shell.' },
    ],
  },
];

const CLEAN = [
  { id: 'octokit-to-actions-github', sha: 'c9d6963' },
  { id: 'knip-config', sha: '877ed50' },
  { id: 'nx-upgrade', sha: '8b56cdd' },
];

const SEEDED = [
  {
    id: 'duplicate-threshold-drop', sha: 'c9d6963', file: 'packages/review-contract/src/policy.ts',
    find: 'j.duplicate.p >= t.keep', replace: 'j.duplicate.p >= t.drop',
    description: 'A finding is marked duplicate when its duplicate probability clears the drop threshold instead of the keep threshold, so weak matches suppress new findings.',
  },
  {
    id: 'multi-context-artifacts', sha: 'cc1d3c3',
    mutations: [
      {
        id: 'context-git-dir-readable', file: 'packages/run-reviews/src/context-artifacts.ts',
        find: "return segments[0] !== '..' && !path.isAbsolute(relative) && !segments.includes('.git');",
        replace: "return segments[0] !== '..' && !path.isAbsolute(relative);",
        description: 'Paths inside .git are allowed, so context-paths can send git config and credentials to the model.',
      },
      {
        id: 'context-truncation-reported-whole', file: 'packages/run-reviews/src/context-artifacts.ts',
        find: 'whole: read >= size', replace: 'whole: read <= size',
        description: 'A partially read file is reported as whole, so truncated context is sent without a marker or note.',
      },
      {
        id: 'context-symlink-escape', file: 'packages/run-reviews/src/context-artifacts.ts',
        find: 'if (!allowed(root, real)) {', replace: 'if (!allowed(root, joined) && !allowed(root, real)) {',
        description: 'The symlink target is only rejected if the unresolved path also fails, which it never does, so a link can read files outside the workspace.',
      },
      {
        id: 'context-budget-not-cumulative', file: 'packages/run-reviews/src/context-artifacts.ts',
        find: 'remaining -= kept.length;', replace: 'remaining = total - kept.length;',
        description: 'The remaining budget is reset from the total for each file, so many files together exceed the total budget.',
      },
    ],
  },
  {
    id: 'multi-supersede', sha: 'fba20a0',
    mutations: [
      {
        id: 'supersede-needs-both-markers', file: 'packages/post-comment/src/review.ts',
        find: 'body.includes(PROVENANCE_MARKER) || body.includes(REVIEW_BODY_MARKER)',
        replace: 'body.includes(PROVENANCE_MARKER) && body.includes(REVIEW_BODY_MARKER)',
        description: 'A review is recognised only with both markers, so earlier reviews carrying one of them are never superseded.',
      },
      {
        id: 'supersede-hides-current-review', file: 'packages/post-comment/src/review.ts',
        find: "if (!review || review.id === currentReviewId || review.state === 'PENDING') continue;",
        replace: "if (!review || review.state === 'PENDING') continue;",
        description: 'The review just posted is not skipped, so it is minimized and dismissed along with the old ones.',
      },
      {
        id: 'supersede-hides-human-comments', file: 'packages/post-comment/src/review.ts',
        find: "if (typeof comment.body !== 'string' || !comment.body.includes(FINDING_MARKER)) continue;",
        replace: "if (typeof comment.body !== 'string') continue;",
        description: 'Every inline comment from anyone is hidden, not only those carrying the action marker.',
      },
      {
        id: 'supersede-off-by-default', file: 'packages/post-comment/src/review.ts',
        find: 'options.supersede === false', replace: 'options.supersede !== true',
        description: 'Cleanup runs only when supersede is explicitly true, although it is documented as on by default.',
      },
    ],
  },
  {
    id: 'multi-provenance', sha: '5467d06',
    mutations: [
      {
        id: 'provenance-threshold-unchecked', file: 'packages/review-contract/src/verdict.ts',
        find: 'value < 0 || value > 1) errors.push(`provenance.thresholds',
        replace: 'value < 0 && value > 1) errors.push(`provenance.thresholds',
        description: 'The range check can never be true, so out-of-range thresholds pass validation.',
      },
      {
        id: 'provenance-bundle-hashes-path', file: 'packages/run-reviews/src/main.ts',
        find: "return entry ? sha256(fs.readFileSync(entry)) : '';", replace: "return entry ? sha256(entry) : '';",
        description: 'The bundle hash is of the file path, not its contents, so different code gets the same hash.',
      },
      {
        id: 'provenance-body-hash-uses-title', file: 'packages/run-reviews/src/main.ts',
        find: "prBodyHash: sha256(ctx.prBody ?? ''),", replace: "prBodyHash: sha256(ctx.prTitle ?? ''),",
        description: 'The PR body hash is computed from the title, so a changed body is not recorded.',
      },
    ],
  },
];

// Lockfiles of every common package manager are noise for a correctness review
// (and often huge). The task prompt tells the model they are omitted, so
// it does not report them as missing.
const LOCKFILE_EXCLUDES = [
  ':(exclude)*.lock',
  ':(exclude)package-lock.json',
  ':(exclude)npm-shrinkwrap.json',
  ':(exclude)pnpm-lock.yaml',
  ':(exclude)bun.lockb',
  ':(exclude)go.sum',
];
const EXCLUDES = [':(exclude)dist/**', ':(exclude)packages/*/dist*/**', ...LOCKFILE_EXCLUDES, ':(exclude)**/*.md', ':(exclude).yarn/**'];
const MAX_FILES = 12;

/** Hunks of the forward fix, with -U0 so old lines are exactly the changed ones. */
function forwardHunks(sha, file) {
  return parseHunks(git(['diff', '-U0', `${sha}~1`, sha, '--', file]), file);
}

function parseHunks(raw, file) {
  const hunks = [];
  let cur = null;
  for (const line of raw.split('\n')) {
    const h = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
    // "-a,0" means insert after line a.
    if (h) { cur = { line: Number(h[1]) + (h[2] === '0' ? 1 : 0), before: [], after: [] }; hunks.push(cur); continue; }
    if (!cur) continue;
    if (line.startsWith('-')) cur.before.push(line.slice(1));
    else if (line.startsWith('+')) cur.after.push(line.slice(1));
  }
  return hunks.map((h) => ({ file, ...h }));
}

/** Applying every fix must give back exactly the text in git, or the case is wrong. */
function checkAllFixed(c, expected) {
  const edits = [...new Set(Object.values(c.fixes).flat())];
  for (const [file, want] of Object.entries(expected)) {
    const lines = c.files[file].split('\n');
    for (const e of edits.filter((x) => x.file === file).sort((a, b) => b.line - a.line)) {
      if (lines.slice(e.line - 1, e.line - 1 + e.before.length).join('\n') !== e.before.join('\n')) throw new Error(`${c.id}: edit does not match ${file}:${e.line}`);
      lines.splice(e.line - 1, e.before.length, ...e.after);
    }
    if (lines.join('\n') !== want) throw new Error(`${c.id}: applying all fixes does not reproduce ${file}`);
  }
}

/** Drop the removed side of every hunk and recompute hunk counts. */
function stripRemovedSide(diff) {
  const out = [];
  let hunk = null;
  const flush = () => {
    if (!hunk) return;
    const oldCount = hunk.lines.filter((l) => l[0] === ' ').length;
    const newCount = hunk.lines.filter((l) => l[0] === ' ' || l[0] === '+').length;
    out.push(`@@ -${hunk.start},${oldCount} +${hunk.start},${newCount} @@`, ...hunk.lines);
    hunk = null;
  };
  for (const line of diff.split('\n')) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line);
    if (h) { flush(); hunk = { start: Number(h[1]), lines: [] }; continue; }
    if (!hunk) { if (line) out.push(line); continue; }
    if (line.startsWith('-') || line.startsWith('\\')) continue;
    if (line !== '') hunk.lines.push(line);
  }
  flush();
  return out.join('\n') + '\n';
}

/** New-side line numbers of added lines, as contiguous ranges. */
function addedRanges(diff) {
  const ranges = [];
  let n = 0;
  let cur = null;
  for (const line of diff.split('\n')) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line);
    if (h) { n = Number(h[1]); cur = null; continue; }
    if (!n) continue;
    if (line.startsWith('+')) {
      if (cur && cur.endLine === n - 1) cur.endLine = n; else { cur = { startLine: n, endLine: n }; ranges.push(cur); }
      n++;
    } else if (!line.startsWith('-') && !line.startsWith('\\')) { n++; cur = null; }
  }
  return ranges;
}

/** Lines of `text` containing any anchor, restricted to `within` ranges. */
function anchorRanges(text, anchors, within, where) {
  const lines = text.split('\n');
  const inside = (n) => within.some((r) => n >= r.startLine && n <= r.endLine);
  const ranges = [];
  for (const anchor of anchors) {
    const hits = lines.map((l, i) => (l.includes(anchor) ? i + 1 : 0)).filter((n) => n && inside(n));
    if (hits.length === 0) throw new Error(`${where}: anchor not found on a changed line: ${anchor}`);
    for (const n of hits) ranges.push({ startLine: n, endLine: n });
  }
  return ranges.sort((a, b) => a.startLine - b.startLine);
}

function changedFiles(sha) {
  return git(['diff', '--name-only', `${sha}~1`, sha, '--', '.', ...EXCLUDES]).split('\n').filter(Boolean).slice(0, MAX_FILES);
}

/** Unified diff between two texts, labelled as `file`. */
function textDiff(file, before, after, context = 3) {
  const dir = mkdtempSync(join(tmpdir(), 'benchmark-'));
  try {
    writeFileSync(join(dir, 'old'), before ?? '');
    writeFileSync(join(dir, 'new'), after);
    let raw = '';
    try { raw = git(['diff', '--no-index', `-U${context}`, join(dir, 'old'), join(dir, 'new')]); } catch (err) { raw = err.stdout; }
    const hunks = raw.slice(raw.indexOf('\n@@') + 1);
    return [`diff --git a/${file} b/${file}`, before === null ? '--- /dev/null' : `--- a/${file}`, `+++ b/${file}`, hunks.replace(/\n+$/, '')].join('\n') + '\n';
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function mined(m) {
  const buggy = `${m.fix}~1`;
  // Reverse diff: the buggy side becomes "new".
  const diff = stripRemovedSide(git(['diff', '-U3', m.fix, buggy, '--', m.file]));
  const text = show(buggy, m.file);
  const added = addedRanges(diff);
  const bugs = m.bugs
    ? m.bugs.map((b) => ({ id: b.id, file: m.file, description: b.description, ranges: anchorRanges(text, b.anchors, added, `${m.id}/${b.id}`) }))
    : [{ id: m.id, file: m.file, description: m.description, ranges: added }];
  const hunks = forwardHunks(m.fix, m.file);
  const overlaps = (h, bug) => bug.ranges.some((r) => h.before.length && h.line <= r.endLine && h.line + h.before.length - 1 >= r.startLine);
  const needs = (h, i) => m.bugs?.[i].needs?.test([...h.before, ...h.after].join('\n'));
  // A single-bug case takes the whole fix. Otherwise each bug takes the hunks
  // on its lines or that it needs, and unclaimed cleanup ships with any fix.
  const claimed = bugs.map((bug, i) => hunks.filter((h) => bugs.length === 1 || overlaps(h, bug) || needs(h, i)));
  const unclaimed = hunks.filter((h) => !claimed.some((list) => list.includes(h)));
  const fixes = {};
  bugs.forEach((bug, i) => {
    if (claimed[i].length === 0) throw new Error(`${m.id}/${bug.id}: no fix hunk overlaps the bug range`);
    fixes[bug.id] = [...claimed[i], ...unclaimed];
  });
  const c = { id: `mined-${m.id}`, kind: 'mined', source: `reverse of ${m.fix}`, title: `Change to ${m.file}`, diff, files: { [m.file]: text }, bugs, fixes };
  checkAllFixed(c, { [m.file]: show(m.fix, m.file) });
  return c;
}

/**
 * Where a mutation landed in the fully mutated text (so line numbers account
 * for every mutation), and the edit that reverts it.
 */
function locateMutation(after, file, m, knownAt) {
  // Without a known offset the replacement must be unique in the mutated text.
  const at = knownAt ?? after.indexOf(m.replace);
  if (at < 0 || (knownAt === undefined && after.indexOf(m.replace, at + 1) >= 0)) throw new Error(`${m.id}: replacement must occur exactly once in ${file}`);
  const line = after.slice(0, at).split('\n').length;
  const last = line + m.replace.split('\n').length - 1;
  const before = after.split('\n').slice(line - 1, last);
  const column = at - (after.lastIndexOf('\n', at - 1) + 1);
  const block = before.join('\n');
  const reverted = block.slice(0, column) + m.find + block.slice(column + m.replace.length);
  return { range: { startLine: line, endLine: last }, edit: { file, line, before, after: reverted.split('\n') } };
}

function commitCase(sha, mutations = []) {
  const paths = changedFiles(sha);
  for (const m of mutations) if (!paths.includes(m.file)) paths.push(m.file);
  const files = {};
  const originals = {};
  const parts = [];
  for (const p of paths) {
    const original = show(sha, p);
    if (original === null) continue; // deleted
    let after = original;
    const own = mutations.filter((m) => m.file === p);
    for (const m of own) {
      const at = after.indexOf(m.find);
      if (at < 0 || after.indexOf(m.find, at + 1) >= 0) throw new Error(`${m.id}: find must occur exactly once in ${p}`);
      after = after.slice(0, at) + m.replace + after.slice(at + m.find.length);
    }
    for (const m of own) Object.assign(m, locateMutation(after, p, m));
    parts.push(own.length ? textDiff(p, show(`${sha}~1`, p), after) : git(['diff', '-U3', `${sha}~1`, sha, '--', p]));
    files[p] = after;
    originals[p] = original;
  }
  return { diff: parts.join(''), files, originals, subject: git(['log', '-1', '--format=%s', sha]).trim() };
}

function clean(c) {
  const { diff, files, subject } = commitCase(c.sha);
  return { id: `clean-${c.id}`, kind: 'clean', source: c.sha, title: subject, diff, files, bugs: [] };
}

function seeded(s) {
  const mutations = (s.mutations ?? [s]).map((m) => ({ ...m }));
  const { diff, files, originals, subject } = commitCase(s.sha, mutations);
  const c = {
    id: `seeded-${s.id}`, kind: 'seeded', source: `${s.sha} + ${mutations.length === 1 ? 'mutation' : `${mutations.length} mutations`}`, title: subject, diff, files,
    bugs: mutations.map((m) => ({ id: m.id, file: m.file, description: m.description, ranges: [m.range] })),
    fixes: Object.fromEntries(mutations.map((m) => [m.id, [m.edit]])),
  };
  checkAllFixed(c, originals);
  return c;
}

// Cases from other repositories. Definitions live in case-definitions.json;
// content is read at the pinned commit from a cache clone (CASE_REPO_CACHE,
// default .cache/case-repos, gitignored), so the committed output never
// depends on a branch moving. Only licenses that allow redistribution are used.
const REPO_CACHE = process.env.CASE_REPO_CACHE || join(__dirname, '..', '..', '..', '.cache', 'case-repos');
const REDISTRIBUTABLE = ['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC'];
const MAX_FILE_BYTES = 200_000;
const MAX_DIFF_BYTES = 50_000;

function upstream(repo, sha, depth = 1) {
  const dir = join(REPO_CACHE, repo.replace('/', '__'));
  const run = (args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  if (!existsSync(join(dir, '.git')) && !existsSync(join(dir, 'HEAD'))) {
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-q', dir]);
    run(['remote', 'add', 'origin', `https://github.com/${repo}.git`]);
  }
  const wanted = depth > 1 ? `${sha}~1^{commit}` : `${sha}^{commit}`;
  try { run(['cat-file', '-e', wanted]); } catch { run(['fetch', '-q', '--depth', String(depth), 'origin', sha]); }
  return {
    show: (file) => run(['show', `${sha}:${file}`]),
    parent: (file) => run(['show', `${sha}~1:${file}`]),
    /** Text of `path` at the pinned commit, or null. */
    tryShow: (path) => { try { return run(['show', `${sha}:${path}`]); } catch { return null; } },
    /** NOTICE files in the file's directory or any parent of it. */
    notices: (file) => {
      const dirs = new Set();
      for (let d = dirname(file); ; d = dirname(d)) { dirs.add(d === '.' ? '' : d); if (d === '.' || d === '/') break; }
      return run(['ls-tree', '-r', '--name-only', sha]).split('\n')
        .filter((f) => f && dirs.has(dirname(f) === '.' ? '' : dirname(f)) && /^notice/i.test(basename(f)))
        .map((f) => run(['show', `${sha}:${f}`]));
    },
  };
}

/**
 * Keep only the lines an edit changes: shared leading or trailing lines are
 * context, and would widen the bug range beyond what is wrong.
 */
function trimEdit(edit, at) {
  const was = edit.find.split('\n');
  const now = edit.replace.split('\n');
  let head = 0;
  while (head < was.length - 1 && head < now.length - 1 && was[head] === now[head]) head++;
  let tail = 0;
  while (tail < was.length - 1 - head && tail < now.length - 1 - head && was[was.length - 1 - tail] === now[now.length - 1 - tail]) tail++;
  return {
    find: was.slice(head, was.length - tail).join('\n'),
    replace: now.slice(head, now.length - tail).join('\n'),
    changedAt: at + was.slice(0, head).reduce((n, line) => n + line.length + 1, 0),
  };
}

function external(d) {
  const where = `case-definitions.json: ${d.id}`;
  const edits = d.kind === 'mined' ? [] : ['find', 'replace'];
  for (const key of ['id', 'repo', 'sha', 'kind', 'file', ...edits, 'description', 'license', 'licenseFile']) {
    if (typeof d[key] !== 'string' || !d[key]) throw new Error(`${where}: ${key} must be a non-empty string`);
  }
  if (!/^[0-9a-f]{40}$/.test(d.sha)) throw new Error(`${where}: sha must be a full 40-character commit id`);
  if (!['mined', 'seeded', 'clean'].includes(d.kind)) throw new Error(`${where}: kind must be mined, seeded or clean`);
  if (!REDISTRIBUTABLE.includes(d.license)) throw new Error(`${where}: license ${d.license} does not allow redistribution here`);
  if (d.kind !== 'mined' && d.find === d.replace) throw new Error(`${where}: find and replace are identical`);
  const up = upstream(d.repo, d.sha, d.kind === 'mined' ? 2 : 1);
  // The license file must be in the file's directory or a parent of it, and its text is reproduced in THIRD_PARTY_NOTICES.md.
  const licenseDir = dirname(d.licenseFile) === '.' ? '' : dirname(d.licenseFile);
  const fileDir = dirname(d.file) === '.' ? '' : dirname(d.file);
  if (licenseDir && fileDir !== licenseDir && !fileDir.startsWith(`${licenseDir}/`)) throw new Error(`${where}: ${d.licenseFile} is not in a parent directory of ${d.file}`);
  const licenseText = up.tryShow(d.licenseFile);
  if (licenseText === null || !licenseText.trim()) throw new Error(`${where}: license file ${d.licenseFile} not found at ${d.sha}`);
  if (d.notice !== undefined && ![licenseText, ...up.notices(d.file)].some((t) => t.includes(d.notice))) throw new Error(`${where}: notice not found in ${d.licenseFile} or a NOTICE file at ${d.sha}`);
  const original = up.show(d.file);
  if (Buffer.byteLength(original) > MAX_FILE_BYTES) throw new Error(`${where}: ${d.file} is over ${MAX_FILE_BYTES} bytes`);
  const c = {
    id: `${d.kind}-${d.id}`, kind: d.kind, source: d.kind === 'mined' ? `${d.repo}: reverse of ${d.sha.slice(0, 7)}` : `${d.repo}@${d.sha.slice(0, 7)} + ${d.kind === 'seeded' ? 'mutation' : 'refactor'}`,
    origin: { repo: d.repo, sha: d.sha, license: d.license, licenseFile: d.licenseFile, ...(d.notice === undefined ? {} : { notice: d.notice }) },
    title: `Change to ${d.file}`,
  };
  // Mined: the pinned commit is the fix, so the change under review goes from it
  // back to its parent, with the fix's lines stripped so they cannot leak.
  if (d.kind === 'mined') {
    const buggy = up.parent(d.file);
    const diff = stripRemovedSide(textDiff(d.file, original, buggy));
    const bugs = [{ id: d.id, file: d.file, description: d.description, ranges: addedRanges(diff) }];
    if (bugs[0].ranges.length === 0) throw new Error(`${where}: the fix only adds lines, so there is no line to cite`);
    const mined = { ...c, diff, files: { [d.file]: buggy }, bugs, fixes: { [d.id]: parseHunks(textDiff(d.file, buggy, original, 0), d.file) } };
    checkAllFixed(mined, { [d.file]: original });
    return mined;
  }
  const at = original.indexOf(d.find);
  if (at < 0 || original.indexOf(d.find, at + 1) >= 0) throw new Error(`${where}: find must occur exactly once in ${d.file}`);
  const mutated = original.slice(0, at) + d.replace + original.slice(at + d.find.length);
  const { find, replace, changedAt } = trimEdit(d, at);
  const diff = textDiff(d.file, original, mutated);
  if (Buffer.byteLength(diff) > MAX_DIFF_BYTES) throw new Error(`${where}: diff is over ${MAX_DIFF_BYTES} bytes`);
  Object.assign(c, { diff, files: { [d.file]: mutated }, bugs: [] });
  if (d.kind === 'clean') return c;
  const m = { id: d.id, find, replace, ...locateMutation(mutated, d.file, { id: d.id, find, replace }, changedAt) };
  c.bugs = [{ id: d.id, file: d.file, description: d.description, ranges: [m.range] }];
  c.fixes = { [d.id]: [m.edit] };
  // A block that spans an added import and a changed call is mostly context;
  // `anchor` narrows the range to the line that is wrong. The fix then reverts each hunk on its own: a fix edit cannot span two.
  if (d.anchor) {
    c.bugs[0].ranges = anchorRanges(mutated, [d.anchor], [m.range], where);
    c.fixes = { [d.id]: parseHunks(textDiff(d.file, mutated, original, 0), d.file) };
  }
  checkAllFixed(c, { [d.file]: original });
  return c;
}

/** A range of commits with one mutation in each of several files. Only the mutated files are stored; a run reads the rest from git. */
function large(d) {
  const where = `case-definitions.json: ${d.id}`;
  for (const key of ['id', 'base', 'sha', 'title']) if (typeof d[key] !== 'string' || !d[key]) throw new Error(`${where}: ${key} must be a non-empty string`);
  if (new Set(d.mutations.map((m) => m.file)).size !== d.mutations.length) throw new Error(`${where}: one mutation per file`);
  let dir = '.';
  let origin;
  if (d.repo) {
    if (!REDISTRIBUTABLE.includes(d.license)) throw new Error(`${where}: license ${d.license} does not allow redistribution here`);
    upstream(d.repo, d.base);
    if (!upstream(d.repo, d.sha).tryShow(d.licenseFile)?.trim()) throw new Error(`${where}: license file ${d.licenseFile} not found at ${d.sha}`);
    dir = join(REPO_CACHE, d.repo.replace('/', '__'));
    origin = { repo: d.repo, sha: d.sha, license: d.license, licenseFile: d.licenseFile };
  }
  // The cases hold answers, so a change to them is left out.
  const raw = git(['-C', dir, 'diff', '--find-renames', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', d.base, d.sha, '--', '.', ...EXCLUDES, ':(exclude)packages/benchmark/cases/**', ':(exclude)packages/benchmark/scripts/case-definitions.json']);
  const sections = raw.split(/^(?=diff --git )/m).filter(Boolean);
  const files = {};
  const originals = {};
  const bugs = [];
  const fixes = {};
  for (const m of d.mutations) {
    const read = (ref) => { try { return git(['-C', dir, 'show', `${ref}:${m.file}`]); } catch { return null; } };
    const original = read(d.sha);
    const at = original.indexOf(m.find);
    if (at < 0 || original.indexOf(m.find, at + 1) >= 0) throw new Error(`${m.id}: find must occur exactly once in ${m.file}`);
    const mutated = original.slice(0, at) + m.replace + original.slice(at + m.find.length);
    const { changedAt, ...edit } = trimEdit(m, at);
    const { range, edit: fix } = locateMutation(mutated, m.file, { id: m.id, ...edit }, changedAt);
    const i = sections.findIndex((s) => s.startsWith(`diff --git a/${m.file} b/${m.file}\n`));
    if (i < 0) throw new Error(`${m.id}: ${m.file} is not in the diff`);
    sections[i] = textDiff(m.file, read(d.base), mutated);
    files[m.file] = mutated;
    originals[m.file] = original;
    bugs.push({ id: m.id, file: m.file, description: m.description, ranges: [range] });
    fixes[m.id] = [fix];
  }
  const c = {
    id: `seeded-${d.id}`, kind: 'seeded', large: true, source: `${d.repo ? `${d.repo}@` : ''}${d.sha.slice(0, 7)} since ${d.base.slice(0, 7)} + ${d.mutations.length} mutations`,
    ...(origin ? { origin } : {}), title: d.title, diff: sections.join(''), files, bugs, fixes,
  };
  checkAllFixed(c, originals);
  return c;
}

const OUT = join(__dirname, '..', 'cases');
// Build every case before touching the directory, so a failure keeps the old ones.
const CASES = [...MINED.map(mined), ...CLEAN.map(clean), ...SEEDED.map(seeded), ...JSON.parse(readFileSync(join(__dirname, 'case-definitions.json'), 'utf8')).map((d) => (d.base ? large(d) : external(d)))];
const ids = CASES.map((c) => c.id);
if (new Set(ids).size !== ids.length) throw new Error(`duplicate case ids: ${ids.filter((id, i) => ids.indexOf(id) !== i).join(', ')}`);
mkdirSync(OUT, { recursive: true });
for (const f of readdirSync(OUT)) if (f.endsWith('.json')) rmSync(join(OUT, f));
for (const c of CASES) {
  writeFileSync(join(OUT, `${c.id}.json`), JSON.stringify(c, null, 2) + '\n');
  console.log(`${c.id}: ${Object.keys(c.files).length} files, ${c.diff.length} diff chars, bugs ${JSON.stringify(c.bugs.map((b) => b.ranges))}, fixes ${Object.keys(c.fixes ?? {}).length}`);
}
