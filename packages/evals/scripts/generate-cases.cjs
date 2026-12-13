/**
 * Builds packages/evals/cases/*.json from this repo's git history.
 *
 *   node packages/evals/scripts/generate-cases.cjs      (from the repo root)
 *
 * Three kinds (see src/types.ts):
 * - mined:  a real fix commit reversed. The fix side is stripped so the diff
 *           cannot leak the answer; ground truth is the lines the fix
 *           replaced, or the lines matching `anchors` when the fix did more.
 * - clean:  a commit with no known bug. Any kept finding is a false positive.
 * - seeded: a clean commit plus one find/replace mutation.
 *
 * To add a case, add an entry below and re-run. Output is deterministic.
 */
const { execFileSync } = require('node:child_process');
const { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const git = (args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
const show = (ref, file) => {
  try { return git(['show', `${ref}:${file}`]); } catch { return null; }
};

const PR49 = '122576e';
const MINED = [
  { id: 'post-review-swallowed-error', fix: PR49, file: 'packages/post-comment/src/review.ts', description: 'Non-422 createReview errors, and a failed fallback retry, are swallowed and reported as success with an empty reviewUrl.' },
  { id: 'diff-header-in-hunk', fix: PR49, file: 'packages/review-contract/src/diff.ts', description: 'Lines starting with +++ or --- inside a hunk are treated as file headers, so added/removed lines like "++x" or "-- comment" corrupt the parse.' },
  { id: 'diff-section-split', fix: PR49, file: 'packages/review-pipeline/src/context.ts', description: 'splitDiffSections re-derives paths and string-searches for markers; renames, quoted paths, or repeated markers split wrongly or drop sections.' },
  { id: 'render-unsanitized', fix: PR49, file: 'packages/review-pipeline/src/render.ts', description: 'Model-controlled title, claim and file path are rendered unsanitized, so newlines or markdown in them break the review document format.' },
  { id: 'event-on-failed-review', fix: PR49, file: 'packages/root-action/src/orchestrate.ts', description: 'A failed or incomplete pipeline run can still submit an APPROVE/REQUEST_CHANGES event; only a completed review may.' },
  { id: 'git-diff-failure-silent', fix: PR49, file: 'packages/run-reviews/src/main.ts', description: 'A failing git diff (missing base commit) returns an empty diff, so the action silently reports nothing to review; large diffs hitting ENOBUFS are also discarded.' },
  { id: 'secrets-passed-as-env', fix: PR49, file: '.github/workflows/ai-review.yml', description: 'API keys are passed as env vars but the action reads inputs, not env, so the keys never reach the adapters.' },
  {
    id: 'copilot-exec-unchecked', fix: '924ecdb', file: 'packages/run-reviews/src/main.ts',
    bugs: [
      { id: 'workspace-symlink-escape', anchors: ['filePath.startsWith(`${workspace}${path.sep}`)'], description: 'isWithinWorkspace compares unresolved paths, so a symlink inside the workspace can point outside it and pass the check.' },
      { id: 'exec-shell-string', anchors: ["execSync(`copilot ${args.map"], description: 'Arguments are JSON-quoted into a shell string for execSync; JSON quoting is not shell quoting, so $() or backticks in a prompt or model name are expanded by the shell.' },
      { id: 'exec-output-unchecked', anchors: ['fs.writeFileSync(outputFile, result);'], description: 'The review output is written without checking how the CLI exited, so empty or partial output from a failed run is treated as a successful review.' },
    ],
  },
  {
    id: 'hyphenated-input-expression', fix: '32a4d87', file: '.github/workflows/example-copilot-review.yml',
    bugs: [
      { id: 'hyphen-as-minus', anchors: ['inputs.allow-all-tools', 'inputs.post-comment'], description: 'In a GitHub expression, inputs.allow-all-tools parses as inputs.allow - all - tools, so the inputs never pass through; hyphenated names need inputs[\'allow-all-tools\'].' },
    ],
  },
];

const CLEAN = [
  { id: 'octokit-to-actions-github', sha: 'c9d6963' },
  { id: 'knip-config', sha: '877ed50' },
  { id: 'nx-upgrade', sha: '8b56cdd' },
  { id: 'ci-unblock-renovate', sha: 'b18ad2e' },
];

const SEEDED = [
  {
    id: 'anchor-status-inverted', sha: 'c9d6963', file: 'packages/post-comment/src/review.ts',
    find: 'status !== ANCHOR_FAILURE_STATUS', replace: 'status === ANCHOR_FAILURE_STATUS',
    description: 'The status check is inverted: a 422 anchor failure is rethrown, and every other error is retried as a body-only review.',
  },
  {
    id: 'prior-review-author-inverted', sha: 'c9d6963', file: 'packages/previous-reviews/src/index.ts',
    find: "if (comment.user?.login !== PRIOR_REVIEW_BOT_LOGIN) continue;\n      raw.push({ id: comment.id, createdAt: comment.created_at",
    replace: "if (comment.user?.login === PRIOR_REVIEW_BOT_LOGIN) continue;\n      raw.push({ id: comment.id, createdAt: comment.created_at",
    description: "The author filter is inverted: the bot's own prior reviews are skipped and every human comment is parsed as a prior review.",
  },
  {
    id: 'duplicate-threshold-drop', sha: 'c9d6963', file: 'packages/review-contract/src/policy.ts',
    find: 'j.duplicate.p >= t.keep', replace: 'j.duplicate.p >= t.drop',
    description: 'A finding is marked duplicate when its duplicate probability clears the drop threshold instead of the keep threshold, so weak matches suppress new findings.',
  },
];

const EXCLUDES = [':(exclude)dist/**', ':(exclude)packages/*/dist*/**', ':(exclude)yarn.lock', ':(exclude)**/*.md', ':(exclude).yarn/**'];
const MAX_FILES = 12;

const countOccurrences = (text, sub) => (sub ? text.split(sub).length - 1 : 0);

/**
 * A whole-line edit at `startLine` (0-based), grown with context until the
 * `before` text occurs exactly once so a snapshot can apply it unambiguously.
 */
function uniqueLineEdit(text, startLine, oldLines, newLines) {
  const lines = text.split('\n');
  const lo = Math.max(0, startLine);
  const oldEnd = Math.min(lines.length, startLine + oldLines.length);
  for (let pad = 0; pad <= 50; pad++) {
    const a = Math.max(0, lo - pad);
    const b = Math.min(lines.length, Math.max(oldEnd, lo + 1) + pad);
    const before = lines.slice(a, b).join('\n');
    if (!before || countOccurrences(text, before) !== 1) continue;
    const after = [...lines.slice(a, lo), ...newLines, ...lines.slice(oldEnd, b)].join('\n');
    if (after !== before) return { before, after };
  }
  throw new Error(`could not make the edit at line ${startLine + 1} unique`);
}

/** Hunks of the forward fix, with -U0 so old lines are exactly the changed ones. */
function forwardHunks(sha, file) {
  let raw;
  try { raw = git(['diff', '-U0', `${sha}~1`, sha, '--', file]); } catch (err) { raw = err.stdout || ''; }
  const hunks = [];
  let cur = null;
  for (const line of raw.split('\n')) {
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (h) { cur = { oldStart: Number(h[1]) - 1, oldLines: [], newLines: [] }; hunks.push(cur); continue; }
    if (!cur) continue;
    if (line.startsWith('-')) cur.oldLines.push(line.slice(1));
    else if (line.startsWith('+')) cur.newLines.push(line.slice(1));
  }
  return hunks.filter((h) => h.oldLines.length || h.newLines.length);
}

/** Fail loudly if two different fixes for one bug overlap, or are ambiguous. */
function checkFixes(c) {
  if (!c.fixes) return;
  for (const bug of c.bugs) {
    const unique = new Map();
    for (const e of c.fixes[bug.id] ?? []) unique.set(`${e.file}\0${e.before}`, e);
    const ranges = [...unique.values()].map((e) => {
      const text = c.files[e.file];
      const at = text.indexOf(e.before);
      if (at < 0 || text.indexOf(e.before, at + 1) >= 0) throw new Error(`${c.id}/${bug.id}: edit is not unique in ${e.file}`);
      return { start: at, end: at + e.before.length };
    }).sort((a, b) => a.start - b.start);
    for (let i = 1; i < ranges.length; i++) {
      if (ranges[i].start < ranges[i - 1].end) throw new Error(`${c.id}/${bug.id}: fix edits overlap`);
    }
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
function textDiff(file, before, after) {
  const dir = mkdtempSync(join(tmpdir(), 'evals-'));
  try {
    writeFileSync(join(dir, 'old'), before ?? '');
    writeFileSync(join(dir, 'new'), after);
    let raw = '';
    try { raw = git(['diff', '--no-index', '-U3', join(dir, 'old'), join(dir, 'new')]); } catch (err) { raw = err.stdout; }
    const hunks = raw.slice(raw.indexOf('\n@@') + 1);
    return [`diff --git a/${file} b/${file}`, before === null ? '--- /dev/null' : `--- a/${file}`, `+++ b/${file}`, hunks.trimEnd()].join('\n') + '\n';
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
  const fixes = {};
  for (const bug of bugs) {
    const own = hunks.filter((h) => bug.ranges.some((r) => h.oldStart + 1 <= r.endLine && h.oldStart + h.oldLines.length >= r.startLine));
    if (own.length === 0) throw new Error(`${m.id}/${bug.id}: no fix hunk overlaps the bug range`);
    fixes[bug.id] = own.map((h) => ({ file: m.file, ...uniqueLineEdit(text, h.oldStart, h.oldLines, h.newLines) }));
  }
  const c = { id: `mined-${m.id}`, kind: 'mined', source: `reverse of ${m.fix}`, title: `Change to ${m.file}`, diff, files: { [m.file]: text }, bugs, fixes };
  checkFixes(c);
  return c;
}

function commitCase(sha, mutate) {
  const paths = changedFiles(sha);
  if (mutate && !paths.includes(mutate.file)) paths.push(mutate.file);
  const files = {};
  const parts = [];
  for (const p of paths) {
    let after = show(sha, p);
    if (after === null) continue; // deleted
    if (mutate && p === mutate.file) {
      const at = after.indexOf(mutate.find);
      if (at < 0 || after.indexOf(mutate.find, at + 1) >= 0) throw new Error(`${mutate.id}: find must occur exactly once in ${p}`);
      after = after.slice(0, at) + mutate.replace + after.slice(at + mutate.find.length);
      const startLine = after.slice(0, at).split('\n').length;
      mutate.range = { startLine, endLine: startLine + mutate.replace.split('\n').length - 1 };
      const startLine0 = startLine - 1;
      const endLine0 = after.slice(0, at + mutate.replace.length).split('\n').length - 1;
      const block = after.split('\n').slice(startLine0, endLine0 + 1).join('\n');
      const pos = at - (after.lastIndexOf('\n', at - 1) + 1);
      const reverted = block.slice(0, pos) + mutate.find + block.slice(pos + mutate.replace.length);
      mutate.edit = { file: p, ...uniqueLineEdit(after, startLine0, block.split('\n'), reverted.split('\n')) };
      parts.push(textDiff(p, show(`${sha}~1`, p), after));
    } else {
      parts.push(git(['diff', '-U3', `${sha}~1`, sha, '--', p]));
    }
    files[p] = after;
  }
  return { diff: parts.join(''), files, subject: git(['log', '-1', '--format=%s', sha]).trim() };
}

function clean(c) {
  const { diff, files, subject } = commitCase(c.sha);
  return { id: `clean-${c.id}`, kind: 'clean', source: c.sha, title: subject, diff, files, bugs: [] };
}

function seeded(s) {
  const m = { ...s };
  const { diff, files, subject } = commitCase(s.sha, m);
  const c = { id: `seeded-${s.id}`, kind: 'seeded', source: `${s.sha} + mutation`, title: subject, diff, files, bugs: [{ id: s.id, file: s.file, description: s.description, ranges: [m.range] }], fixes: { [s.id]: [m.edit] } };
  checkFixes(c);
  return c;
}

const OUT = join(__dirname, '..', 'cases');
mkdirSync(OUT, { recursive: true });
for (const f of readdirSync(OUT)) if (f.endsWith('.json')) rmSync(join(OUT, f));
for (const c of [...MINED.map(mined), ...CLEAN.map(clean), ...SEEDED.map(seeded)]) {
  writeFileSync(join(OUT, `${c.id}.json`), JSON.stringify(c, null, 2) + '\n');
  console.log(`${c.id}: ${Object.keys(c.files).length} files, ${c.diff.length} diff chars, bugs ${JSON.stringify(c.bugs.map((b) => b.ranges))}, fixes ${Object.keys(c.fixes ?? {}).length}`);
}
