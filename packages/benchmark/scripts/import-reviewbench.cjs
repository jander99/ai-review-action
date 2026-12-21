/**
 * Imports cases from ReviewBench (https://github.com/review-bench/ReviewBench),
 * the one adopted outside source in sources.json.
 *
 *   node scripts/import-reviewbench.cjs select   --dataset <ReviewBench clone> --manifest external/reviewbench.json
 *   node scripts/import-reviewbench.cjs generate --manifest external/reviewbench.json --out cases-external/ [--strict]
 *
 * `select` reads the golden sets of a clone checked out at the pinned commit,
 * keeps true positives that are correctness bugs introduced by the PR, fetches
 * each PR's diff and head files from GitHub, and writes a manifest: the
 * pinned dataset commit, one entry per case with a content hash, and every
 * skip with its reason. The manifest is committed.
 *
 * `generate` fetches the same diffs and files by SHA, refuses a case whose
 * content hash differs from the manifest, and writes case files into a
 * gitignored directory for `--external`. A case that no longer matches is left
 * out with a warning; --strict makes it fail the whole run instead. Nothing from the upstream repos is
 * committed. Needs GITHUB_TOKEN, or a logged-in `gh`.
 */
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');

const DATASET = 'reviewbench';
const MAX_DIFF_BYTES = 200_000;
const MAX_FILE_BYTES = 200_000;
const SKIP_REASONS = ['too_large', 'missing_commit', 'no_location', 'not_in_diff', 'pre_existing', 'out_of_scope'];

const LANGUAGES = {
  '.ts': 'typescript', '.tsx': 'typescript', '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
  '.py': 'python', '.java': 'java', '.kt': 'kotlin', '.go': 'go', '.rs': 'rust', '.rb': 'ruby', '.php': 'php', '.cs': 'csharp',
  '.c': 'c', '.h': 'c', '.cc': 'cpp', '.cpp': 'cpp', '.hpp': 'cpp', '.swift': 'swift', '.scala': 'scala', '.sh': 'shell',
  '.tf': 'terraform', '.yml': 'yaml', '.yaml': 'yaml', '.vue': 'vue', '.dart': 'dart', '.sql': 'sql', '.md': 'markdown',
};

const sha256 = (text) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

/** Stable JSON: keys sorted. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** New-side line numbers of added lines, per file, and the files a diff deletes. */
function parseDiff(diff) {
  const files = new Map();
  let cur = null;
  let line = 0;
  for (const raw of diff.split('\n')) {
    const header = /^diff --git a\/(.+) b\/(.+)$/.exec(raw);
    if (header) {
      cur = { path: header[2], added: new Set(), deleted: false };
      files.set(cur.path, cur);
      line = 0;
      continue;
    }
    if (!cur) continue;
    if (raw.startsWith('+++ /dev/null')) { cur.deleted = true; continue; }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) { line = Number(hunk[1]); continue; }
    if (line === 0) continue;
    if (raw.startsWith('+')) cur.added.add(line++);
    else if (raw.startsWith('-') || raw.startsWith('\\')) continue;
    else line++;
  }
  return files;
}

function languageOf(paths) {
  const counts = new Map();
  for (const p of paths) {
    const m = /\.[A-Za-z0-9]+$/.exec(p);
    const lang = (m && LANGUAGES[m[0].toLowerCase()]) || 'other';
    counts.set(lang, (counts.get(lang) || 0) + 1);
  }
  const ranked = [...counts].filter(([l]) => l !== 'markdown' && l !== 'yaml' && l !== 'other').sort((a, b) => b[1] - a[1]);
  return (ranked[0] || [...counts].sort((a, b) => b[1] - a[1])[0] || ['other'])[0];
}

function githubToken(env = process.env) {
  if (env.GITHUB_TOKEN) return env.GITHUB_TOKEN;
  try {
    return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    throw new Error('set GITHUB_TOKEN, or log in with gh');
  }
}

/** A GET against api.github.com that retries rate limits and 5xx. Returns { status, text }. */
function githubFetcher(token, fetchImpl = fetch) {
  return async (path, accept = 'application/vnd.github+json') => {
    for (let attempt = 0; ; attempt++) {
      const res = await fetchImpl(`https://api.github.com${path}`, { headers: { Accept: accept, Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'ai-review-benchmark-import' } });
      const retry = res.status >= 500 || res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0');
      if (retry && attempt < 4) {
        const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000 - Date.now();
        const wait = res.status === 403 && reset > 0 ? Math.min(reset + 1000, 120_000) : 1000 * 2 ** attempt;
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      return { status: res.status, text: await res.text() };
    }
  };
}

const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');

/**
 * Builds one case from a PR entry, or says why it cannot. `get` is the fetcher.
 * Returns { case, skipped } where skipped lists { finding, reason, detail }.
 */
async function buildCase(entry, get) {
  const skipped = [];
  const repo = entry.repo;
  const cmp = await get(`/repos/${repo}/compare/${entry.base}...${entry.head}`, 'application/vnd.github.diff');
  if (cmp.status === 404 || cmp.status === 422) {
    return { skipped: entry.findings.map((f) => ({ finding: f.index, reason: 'missing_commit', detail: `compare ${cmp.status}` })) };
  }
  if (cmp.status !== 200) throw new Error(`${repo}: compare answered ${cmp.status}`);
  // GitHub abbreviates blob ids on `index` lines, and the length grows with the
  // repo, so the same diff hashes differently over time. Pin them to 7.
  const raw = cmp.text.replace(/^index ([0-9a-f]+)\.\.([0-9a-f]+)/gm, (_, a, b) => `index ${a.slice(0, 7)}..${b.slice(0, 7)}`);
  const diff = raw.endsWith('\n') ? raw : `${raw}\n`;
  if (Buffer.byteLength(diff) > MAX_DIFF_BYTES) {
    return { skipped: entry.findings.map((f) => ({ finding: f.index, reason: 'too_large', detail: `diff is ${Buffer.byteLength(diff)} bytes` })) };
  }
  const parsed = parseDiff(diff);
  const bugs = [];
  const need = new Set();
  for (const f of entry.findings) {
    if (!f.file || !Number.isInteger(f.startLine) || !Number.isInteger(f.endLine) || f.startLine < 1 || f.endLine < f.startLine) {
      skipped.push({ finding: f.index, reason: 'no_location', detail: `${f.file}:${f.startLine}-${f.endLine}` });
      continue;
    }
    const d = parsed.get(f.file);
    if (!d || d.deleted || ![...d.added].some((n) => n >= f.startLine && n <= f.endLine)) {
      skipped.push({ finding: f.index, reason: 'not_in_diff', detail: f.file });
      continue;
    }
    bugs.push(f);
    need.add(f.file);
  }
  if (bugs.length === 0) return { skipped };

  const files = {};
  for (const [path, d] of [...parsed].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (d.deleted) continue;
    const res = await get(`/repos/${repo}/contents/${encodePath(path)}?ref=${entry.head}`, 'application/vnd.github.raw+json');
    if (res.status === 200 && Buffer.byteLength(res.text) <= MAX_FILE_BYTES && !res.text.includes('\0')) files[path] = res.text;
    else if (need.has(path)) {
      const reason = res.status === 200 || res.status === 403 ? 'too_large' : 'missing_commit';
      for (const f of bugs.filter((b) => b.file === path)) skipped.push({ finding: f.index, reason, detail: `${path} (${res.status})` });
      need.delete(path);
    }
  }
  const kept = [];
  for (const f of bugs) {
    if (!need.has(f.file)) continue;
    const lines = files[f.file].split('\n').length;
    if (f.endLine > lines) {
      skipped.push({ finding: f.index, reason: 'no_location', detail: `${f.file}:${f.startLine}-${f.endLine} is outside ${lines} lines` });
      continue;
    }
    kept.push(f);
  }
  if (kept.length === 0) return { skipped };
  const caseBugs = kept.map((f) => ({ id: `rb${f.index}`, file: f.file, description: f.message.length > 800 ? `${f.message.slice(0, 797)}...` : f.message, ranges: [{ startLine: f.startLine, endLine: f.endLine }] }));
  const content = { diff, files, bugs: caseBugs };
  return { content, contentHash: sha256(canonical(content)), language: languageOf(Object.keys(files)), skipped };
}

const slug = (prKey) => prKey.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const caseId = (prKey) => `external-${DATASET}-${slug(prKey)}`;

/** Golden findings that pass the offline filters, grouped by PR; also the offline skip counts. */
function readGolden(datasetDir) {
  const counts = Object.fromEntries(SKIP_REASONS.map((r) => [r, 0]));
  const prs = [];
  const dir = join(datasetDir, 'golden');
  const manifest = JSON.parse(readFileSync(join(datasetDir, 'corpus', 'manifest.json'), 'utf8'));
  const titles = new Map(manifest.map((m) => [`${m.repo}#${m.pr_number}`, m.title]));
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    const g = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    const findings = [];
    g.findings.forEach((x, index) => {
      if (x.tp_fp !== 'tp' || x.category !== 'correctness' || x.severity === 'low') { counts.out_of_scope++; return; }
      if (x.scope !== 'introduced-by-pr') { if (x.scope === 'pre-existing') counts.pre_existing++; else counts.out_of_scope++; return; }
      findings.push({ index, file: x.file, startLine: x.start_line, endLine: x.end_line, message: String(x.message || '') });
    });
    if (findings.length) {
      prs.push({ prKey: g.pr_key, repo: g.pr.repo.replace('https://github.com/', ''), base: g.pr.base, head: g.pr.head, title: titles.get(`${g.pr.repo}#${g.pr.pr_number}`) || g.pr_key, findings });
    }
  }
  return { prs, counts };
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

async function licenseOf(repo, get, cache) {
  if (!cache.has(repo)) {
    const res = await get(`/repos/${repo}/license`);
    let id = 'unknown';
    if (res.status === 200) id = JSON.parse(res.text).license?.spdx_id || 'unknown';
    cache.set(repo, id === 'NOASSERTION' ? 'unknown' : id);
  }
  return cache.get(repo);
}

async function select({ datasetDir, manifestPath, get, log = () => {}, limit }) {
  const sources = JSON.parse(readFileSync(join(__dirname, '..', 'sources.json'), 'utf8'));
  const source = sources.sources.find((s) => s.id === DATASET);
  if (!source || source.status !== 'adopted') throw new Error('reviewbench is not an adopted source in sources.json');
  const head = execFileSync('git', ['-C', datasetDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (head !== source.pinnedCommit) throw new Error(`${datasetDir} is at ${head}; sources.json pins ${source.pinnedCommit}`);
  const { prs, counts } = readGolden(datasetDir);
  const chosen = limit ? prs.slice(0, limit) : prs;
  const licenses = new Map();
  const detail = [];
  const cases = [];
  const results = await pool(chosen, 6, async (pr, i) => {
    const built = await buildCase(pr, get);
    log(`${i + 1}/${chosen.length} ${pr.prKey}: ${built.content ? `${built.content.bugs.length} bugs` : 'skipped'}`);
    return built;
  });
  for (let i = 0; i < chosen.length; i++) {
    const pr = chosen[i];
    const built = results[i];
    for (const s of built.skipped) { counts[s.reason]++; detail.push({ pr: pr.prKey, ...s }); }
    if (!built.content) continue;
    cases.push({
      id: caseId(pr.prKey),
      prKey: pr.prKey,
      repo: pr.repo,
      license: await licenseOf(pr.repo, get, licenses),
      title: pr.title,
      base: pr.base,
      head: pr.head,
      language: built.language,
      bugs: built.content.bugs.map((b) => ({ id: b.id, file: b.file, startLine: b.ranges[0].startLine, endLine: b.ranges[0].endLine, description: b.description })),
      contentHash: built.contentHash,
    });
  }
  cases.sort((a, b) => (a.id < b.id ? -1 : 1));
  const manifest = {
    dataset: DATASET,
    url: source.url,
    datasetCommit: source.pinnedCommit,
    filters: 'tp, category correctness, scope introduced-by-pr, severity above low',
    skipped: counts,
    skippedFindings: detail,
    cases,
  };
  mkdirSync(dirname(resolve(manifestPath)), { recursive: true });
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** Fetch every case in a manifest by SHA and write it. A changed hash fails the run. */
async function generate({ manifestPath, outDir, get, log = () => {}, warn = () => {}, strict = false }) {
  const bytes = readFileSync(manifestPath, 'utf8');
  const manifest = JSON.parse(bytes);
  if (manifest.dataset !== DATASET) throw new Error(`${manifestPath} is for ${manifest.dataset}`);
  const problems = [];
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  await pool(manifest.cases, 6, async (c, i) => {
    const entry = { repo: c.repo, base: c.base, head: c.head, findings: c.bugs.map((b, n) => ({ index: Number(b.id.replace(/^rb/, '')), file: b.file, startLine: b.startLine, endLine: b.endLine, message: b.description, n })) };
    const built = await buildCase(entry, get);
    if (!built.content) { problems.push(`${c.id}: cannot be rebuilt (${built.skipped.map((s) => s.reason).join(', ')})`); return; }
    if (built.contentHash !== c.contentHash) { problems.push(`${c.id}: content hash ${built.contentHash} does not match the manifest's ${c.contentHash}`); return; }
    const out = {
      id: c.id,
      kind: 'external',
      source: `${manifest.url} @ ${manifest.datasetCommit.slice(0, 8)} ${c.prKey}`,
      dataset: DATASET,
      language: c.language,
      origin: { repo: c.repo, sha: c.head, license: c.license, licenseFile: '' },
      title: c.title,
      diff: built.content.diff,
      files: built.content.files,
      bugs: built.content.bugs,
    };
    writeFileSync(join(outDir, `${c.id}.json`), `${JSON.stringify(out, null, 2)}\n`);
    log(`${i + 1}/${manifest.cases.length} ${c.id}`);
  });
  if (problems.length && strict) {
    rmSync(outDir, { recursive: true, force: true });
    throw new Error(`${problems.length} case(s) failed:\n${problems.join('\n')}`);
  }
  // Otherwise a case that cannot be rebuilt or no longer matches its hash is
  // left out, so one upstream change does not take the whole set with it.
  for (const p of problems) warn(`left out: ${p}`);
  writeFileSync(join(outDir, 'MANIFEST'), `${DATASET} ${sha256(bytes)}\n`);
  return manifest.cases.length - problems.length;
}

/** Keep only the listed cases (ids with or without the `external-reviewbench-` prefix) in a manifest. */
function prune({ manifestPath, keep }) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const wanted = new Set(keep.map((id) => id.trim()).filter(Boolean).map((id) => id.replace(/^external-reviewbench-/, '')));
  const have = new Set(manifest.cases.map((c) => c.id.replace(/^external-reviewbench-/, '')));
  const missing = [...wanted].filter((id) => !have.has(id));
  if (missing.length) throw new Error(`not in the manifest: ${missing.join(', ')}`);
  manifest.cases = manifest.cases.filter((c) => wanted.has(c.id.replace(/^external-reviewbench-/, '')));
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest.cases.length;
}

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const args = { cmd };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    const value = () => { const v = rest[++i]; if (v === undefined) throw new Error(`${flag} needs a value`); return v; };
    if (flag === '--dataset') args.dataset = value();
    else if (flag === '--manifest') args.manifest = value();
    else if (flag === '--out') args.out = value();
    else if (flag === '--limit') args.limit = Number(value());
    else if (flag === '--keep') args.keep = value();
    else if (flag === '--strict') args.strict = true;
    else throw new Error(`unknown option ${flag}`);
  }
  return args;
}

async function main(argv) {
  const args = parseArgs(argv);
  const get = githubFetcher(githubToken());
  const log = (m) => console.error(m);
  if (args.cmd === 'select') {
    if (!args.dataset || !args.manifest) throw new Error('usage: select --dataset <clone> --manifest <file> [--limit n]');
    const m = await select({ datasetDir: args.dataset, manifestPath: args.manifest, get, log, limit: args.limit });
    console.log(`${m.cases.length} cases; skipped: ${Object.entries(m.skipped).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  } else if (args.cmd === 'generate') {
    if (!args.manifest || !args.out) throw new Error('usage: generate --manifest <file> --out <dir>');
    const warn = (m) => console.error(process.env.GITHUB_ACTIONS ? `::warning::${m}` : `warning: ${m}`);
    console.log(`${await generate({ manifestPath: args.manifest, outDir: args.out, get, log, warn, strict: args.strict })} cases written to ${args.out}`);
  } else if (args.cmd === 'prune') {
    if (!args.manifest || !args.keep) throw new Error('usage: prune --manifest <file> --keep <file with one case id per line>');
    console.log(`${prune({ manifestPath: args.manifest, keep: readFileSync(args.keep, 'utf8').split('\n') })} cases kept`);
  } else throw new Error('usage: import-reviewbench.cjs select|generate|prune ...');
}

module.exports = { prune, parseDiff, languageOf, buildCase, select, generate, readGolden, canonical, githubFetcher, caseId };

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
