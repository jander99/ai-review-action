const { test } = require('node:test');
const assert = require('node:assert');
const { buildProposerPrompt, coverageOf, coverageScope, describeChange, isPartial, reviewDiff, runReviewPipeline, withRead, REVIEW_DIFF_MAX_BYTES } = require('../dist-test/index.cjs');

const section = (path, lines) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,${lines + 1} @@\n one\n${Array.from({ length: lines }, (_, i) => `+${path} ${i}\n`).join('')}`;
const hunk = (diff) => ({ text: diff, rightLines: new Set() });
const files = (...entries) => entries.map(([path, lines]) => ({ path, status: 'modified', text: section(path, lines), hunks: [hunk(section(path, lines).split('\n').slice(3).join('\n'))] }));

test('a file is shown in full, in part or not at all', () => {
  const all = files(['a.ts', 2], ['b.ts', 4], ['c.ts', 1], ['d.ts', 1]);
  const cut = section('a.ts', 2) + section('b.ts', 1) + section('c.ts', 0);
  const c = coverageOf(all, cut);
  // c.ts has its headers but none of its changes, as a cut can leave it.
  assert.deepEqual(c.files.map((f) => [f.path, f.shown]), [['a.ts', 'all'], ['b.ts', 'part'], ['c.ts', 'none'], ['d.ts', 'none']]);
  assert.deepEqual([c.shownLines, c.changedLines, isPartial(c)], [3, 8, true]);
  assert.deepEqual(coverageScope(c, 'detailed'), [
    '**Partial review:** 1 of 4 files (3 of 8 changed lines); depth: detailed.',
    'Not fully reviewed, because the diff is too large: `b.ts` (in part), `c.ts`, `d.ts`.',
  ]);
});

test('generated files are counted apart and do not make a review partial', () => {
  const all = files(['a.ts', 2]);
  const c = coverageOf(all, all[0].text, [{ path: 'a.ts', added: 2, removed: 0 }, { path: 'dist/main.cjs', added: 9, removed: 9, generated: true }]);
  assert.equal(isPartial(c), false);
  assert.deepEqual(coverageScope(c, 'light'), ['Reviewed 1 files (2 changed lines); depth: light.', 'Skipped 1 generated file.']);
});

test('long lists are capped and paths cannot break out of their line', () => {
  const many = Array.from({ length: 400 }, (_, i) => ({ path: i === 0 ? 'x`\ny.ts' : `f${i}.ts`, added: 1, removed: 0 }));
  const c = coverageOf([], '', many);
  const [, missed] = coverageScope(c, 'detailed');
  assert.match(missed, /`x_y\.ts`.* and 380 more\.$/);
  const { summary, list } = describeChange(c);
  assert.match(summary, /touches 400 files \(\+400 -0\)/);
  assert.equal(list.split('\n').length, 301);
  assert.match(list, /^"x`\\ny\.ts" \+1 -0 \[diff not shown\]$/m);
});

test('a finding on a file that did not fit is judged with its diff and text, and the review says it is partial', async () => {
  const shown = section('a.ts', 1);
  const late = section('late.ts', 2);
  const caps = { structuredOutput: false, maxInputTokens: 100_000, supportsSeed: false };
  let prompt = '';
  let judged;
  const result = await runReviewPipeline(
    {
      title: 't', diff: shown, diffTruncated: true, fullDiff: shown + late, files: [{ path: 'a.ts', text: 'one\na.ts 0\n' }],
      readFile: (path) => (path === 'late.ts' ? 'one\nhead text of late\n' : undefined),
      repoInstructions: [], taskPrompt: 'TASK', priorFindings: [],
    },
    {
      llm: {
        provider: 'fake', capabilities: caps,
        async complete(req) {
          prompt = req.prompt;
          return { value: { findings: [{ file: 'late.ts', relatedFiles: [], startLine: 2, endLine: 2, title: 't', claim: 'c', evidence: 'e', suggestedFix: null, category: 'correctness' }] }, usage: { inputTokens: 1, outputTokens: 1 } };
        },
      },
      decisions: {
        provider: 'fake', capabilities: caps,
        async decide(req) {
          if (req.questions.risk) return { answers: {}, usage: { inputTokens: 1 } };
          judged = JSON.parse(req.state).untrusted;
          return { answers: { supported: { type: 'noul', pTrue: 0.95 }, severity: { type: 'choice', probabilities: { major: 1 } } }, usage: { inputTokens: 1 } };
        },
      },
      prompts: { system: () => 'S', task: buildProposerPrompt }, thresholds: { keep: 0.6, drop: 0.3, severity: 0.5 }, log: () => {},
    },
  );
  assert.equal(result.status, 'ok', result.failureReason);
  assert.equal(result.incomplete, true);
  assert.equal(result.kept[0].finding.file, 'late.ts');
  assert.match(judged.hunks, /\+late\.ts 1/);
  assert.match(judged.context, /2: head text of late/);
  assert.match(prompt, /touches 2 files \(\+3 -0\)[\s\S]*<untrusted_changed_files>\na\.ts \+1 -0\nlate\.ts \+2 -0 \[diff not shown\]\n/);
  assert.doesNotMatch(prompt, /\+late\.ts 1/);
  assert.match(result.document, /\*\*Partial review:\*\* 1 of 2 files \(1 of 3 changed lines\)/);
  assert.match(result.document, /too large: `late\.ts`\./);
});

test('the prompt lists the changed files only when a diff is missing', () => {
  const all = files(['a.ts', 1], ['b.ts', 1]);
  const whole = all.map((f) => f.text).join('');
  const prompt = (diff) => buildProposerPrompt({ diff, diffTruncated: false, files: [], notes: [], coverage: coverageOf(all, diff) }, { taskPrompt: 'T', repoInstructions: [], triage: { depth: 'light', line: '', reasons: [] } });
  const bare = buildProposerPrompt({ diff: whole, diffTruncated: false, files: [], notes: [] }, { taskPrompt: 'T', repoInstructions: [], triage: { depth: 'light', line: '', reasons: [] } });
  assert.equal(prompt(whole), bare);
  assert.match(prompt(all[0].text), /untrusted_changed_files/);
});

test('what the proposer reads on its own counts as reviewed, as far as every review read it', () => {
  const all = files(['a.ts', 2], ['b.ts', 4], ['c.ts', 3], ['d.ts', 1]);
  const c = coverageOf(all, all[0].text);
  const b = { path: 'b.ts', shownLines: 4, whole: true };
  const one = withRead(c, [[b, { path: 'c.ts', shownLines: 2, whole: false }]]);
  assert.deepEqual(one.files.map((f) => f.shown), ['all', 'all', 'part', 'none']);
  assert.equal(one.shownLines, 8);
  assert.deepEqual(withRead(c, [[b], [b]]).files.map((f) => f.shown), ['all', 'all', 'none', 'none']);
  assert.deepEqual(withRead(c, [[b], []]), c);
  // All of a data file's lines may have been too long to show.
  assert.equal(withRead(c, [[{ path: 'd.ts', shownLines: 0, whole: false }]]).files[3].shown, 'none');
});

test('a diff that does not fit keeps its small files, in order, whatever large file comes first', () => {
  const big = section('a-data.json', 12_000);
  const rest = section('b.ts', 3) + section('c.ts', 2);
  assert.ok(big.length > REVIEW_DIFF_MAX_BYTES);
  assert.equal(reviewDiff(rest), rest);
  assert.equal(reviewDiff(big + rest), rest);
  const cut = reviewDiff(big);
  assert.ok(cut.length <= REVIEW_DIFF_MAX_BYTES && big.startsWith(cut) && cut.endsWith('\n'));
});

test('a review that read every diff on its own is complete', async () => {
  const caps = { structuredOutput: false, maxInputTokens: 100_000, supportsSeed: false };
  const run = (read) => runReviewPipeline(
    { title: 't', diff: section('a.ts', 1), diffTruncated: true, fullDiff: section('a.ts', 1) + section('late.ts', 2), files: [], repoInstructions: [], taskPrompt: 'T', priorFindings: [] },
    {
      llm: { provider: 'fake', capabilities: caps, complete: async (req) => { assert.deepEqual(req.change.files.map((f) => f.path), ['a.ts', 'late.ts']); return { value: { findings: [] }, usage: { inputTokens: 1, outputTokens: 1 }, read }; } },
      decisions: { provider: 'fake', capabilities: caps, decide: async () => ({ answers: {}, usage: { inputTokens: 1 } }) },
      prompts: { system: () => 'S', task: buildProposerPrompt }, thresholds: { keep: 0.6, drop: 0.3, severity: 0.5 }, log: () => {},
    },
  );
  const whole = await run([{ path: 'late.ts', shownLines: 2, whole: true }]);
  assert.equal(whole.incomplete, false);
  assert.match(whole.document, /Reviewed 2 files \(3 changed lines\)/);
  assert.equal((await run([{ path: 'late.ts', shownLines: 1, whole: false }])).incomplete, true);
  assert.equal((await run(undefined)).incomplete, true);
});

test('a file whose diff was too long to hold is never counted as whole', () => {
  const all = files(['a.ts', 2], ['b.ts', 2]);
  const counts = [{ path: 'a.ts', added: 2, removed: 0 }, { path: 'b.ts', added: 900, removed: 0 }];
  const shown = coverageOf(all, all[0].text + all[1].text, counts);
  assert.deepEqual(shown.files.map((f) => [f.shown, f.shownLines]), [['all', 2], ['part', 2]]);
  const read = withRead(coverageOf(all, all[0].text, counts), [[{ path: 'b.ts', shownLines: 2, whole: true }]]);
  assert.deepEqual(read.files.map((f) => f.shown), ['all', 'part']);
});
