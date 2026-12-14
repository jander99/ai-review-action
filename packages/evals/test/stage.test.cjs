const { test } = require('node:test');
const assert = require('node:assert');
const { buildSnapshot, runTrajectories, scoreStaged } = require('../dist-test/index.cjs');
const { parseUnifiedDiff } = require('../../review-contract/dist/index.cjs');

const CAPS = { structuredOutput: false, maxInputTokens: 100_000, supportsSeed: false };
const DIFF = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1,3 +1,3 @@', ' one', '-old', '+two', ' three'].join('\n');
const evalCase = {
  id: 'c1', kind: 'seeded', source: 's', title: 't',
  diff: DIFF,
  files: { 'a.ts': 'one\ntwo\nthree\n' },
  bugs: [{ id: 'b1', file: 'a.ts', description: 'd', ranges: [{ startLine: 2, endLine: 2 }] }],
  fixes: { b1: [{ file: 'a.ts', line: 2, before: ['two'], after: ['TWO'] }] },
};
const finding = (over) => ({ file: 'a.ts', relatedFiles: [], startLine: 2, endLine: 2, title: 't', claim: 'c', evidence: 'e', suggestedFix: null, ...over });

/** The bug is reported on the first review only when `firstFinds` is true. */
const llm = (firstFinds) => {
  let calls = 0;
  return {
    provider: 'fake', capabilities: CAPS,
    async complete() {
      const finds = calls++ === 0 ? firstFinds : !firstFinds;
      return { value: { findings: finds ? [finding()] : [] }, usage: { inputTokens: 7, outputTokens: 3 } };
    },
  };
};
const decisions = {
  provider: 'fake', capabilities: CAPS,
  async decide(req) {
    if (req.questions.risk) {
      return { answers: { risk: { type: 'choice', probabilities: { low: 0.9, medium: 0.05, high: 0.05 } } }, usage: { inputTokens: 2 } };
    }
    return {
      answers: { supported: { type: 'noul', pTrue: 0.95 }, severity: { type: 'choice', probabilities: { major: 0.9, minor: 0.1 } } },
      usage: { inputTokens: 1 },
    };
  },
};

test('buildSnapshot applies a fix, regenerates a parseable diff and drops the bug', () => {
  const snap = buildSnapshot(evalCase, new Set(['b1']));
  assert.equal(snap.bugs.length, 0);
  assert.equal(snap.files['a.ts'], 'one\nTWO\nthree\n');
  assert.match(snap.diff, /\+TWO/);
  assert.match(snap.diff, /-old/, 'the diff stays base -> head');
  assert.doesNotMatch(snap.diff, /-two/, 'not the fix commit on its own');
  const parsed = parseUnifiedDiff(snap.diff);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].path, 'a.ts');
});

test('buildSnapshot remaps the remaining ranges when another bug is fixed', () => {
  const two = {
    ...evalCase,
    bugs: [
      { id: 'b1', file: 'a.ts', description: 'd', ranges: [{ startLine: 1, endLine: 1 }] },
      { id: 'b2', file: 'a.ts', description: 'd', ranges: [{ startLine: 3, endLine: 3 }] },
    ],
    fixes: {
      b1: [{ file: 'a.ts', line: 1, before: ['one'], after: ['ONE', 'ONE2'] }],
      b2: [{ file: 'a.ts', line: 3, before: ['three'], after: ['THREE'] }],
    },
  };
  const snap = buildSnapshot(two, new Set(['b1']));
  assert.deepEqual(snap.bugs.map((b) => b.id), ['b2']);
  assert.deepEqual(snap.bugs[0].ranges, [{ startLine: 4, endLine: 4 }], 'the range shifts by the added line');
});

test('a reported fix closes the loop: stage 0 finds it, stage 1 reviews the fix', async () => {
  const ts = await runTrajectories([evalCase], { llm: llm(true), decisions }, { runs: 1, concurrency: 1, maxStages: 3, fix: 'reported' });
  assert.equal(ts.length, 1);
  assert.deepEqual(ts[0].stages.map((s) => s.stage), [0, 1]);
  assert.deepEqual(ts[0].stages[0].found, ['b1']);
  assert.deepEqual(ts[0].stages[1].remaining, []);
  assert.equal(ts[0].stopped, 'all_fixed');
  const m = scoreStaged('fake', [evalCase], ts).metrics;
  assert.equal(m.baseRecall, 1);
  assert.equal(m.cumulativeRecall, 1);
  assert.equal(m.gainedRecall, 0);
  assert.equal(m.meanStages, 2);
});

test('a miss at stage 0 is recovered by re-review: gainedRecall counts it', async () => {
  const ts = await runTrajectories([evalCase], { llm: llm(false), decisions }, { runs: 1, concurrency: 1, maxStages: 3, fix: 'none' });
  assert.deepEqual(ts[0].stages.map((s) => s.stage), [0, 1, 2]);
  const m = scoreStaged('fake', [evalCase], ts).metrics;
  assert.equal(m.baseRecall, 0);
  assert.equal(m.cumulativeRecall, 1);
  assert.equal(m.gainedRecall, 1);
});

const twoBugs = {
  ...evalCase,
  bugs: [
    { id: 'b1', file: 'a.ts', description: 'd', ranges: [{ startLine: 2, endLine: 2 }] },
    { id: 'b2', file: 'a.ts', description: 'd', ranges: [{ startLine: 12, endLine: 12 }] },
  ],
  diff: ['diff --git a/a.ts b/a.ts', '--- /dev/null', '+++ b/a.ts', '@@ -0,0 +1,12 @@', ...Array.from({ length: 12 }, (_, i) => `+l${i + 1}`)].join('\n'),
  files: { 'a.ts': Array.from({ length: 12 }, (_, i) => `l${i + 1}`).join('\n') },
  fixes: {
    b1: [{ file: 'a.ts', line: 2, before: ['l2'], after: ['L2'] }],
    b2: [{ file: 'a.ts', line: 12, before: ['l12'], after: ['L12'] }],
  },
};

/** A proposer that reports the given lines on each successive review. */
const scripted = (...reviews) => {
  let calls = 0;
  return {
    provider: 'fake', capabilities: CAPS,
    async complete() {
      const lines = reviews[calls++] ?? [];
      return { value: { findings: lines.map((n) => finding({ startLine: n, endLine: n })) }, usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
};
const reported = { runs: 1, concurrency: 1, maxStages: 3, fix: 'reported' };

test('no known bug detected ends the loop after that review', async () => {
  const [t] = await runTrajectories([twoBugs], { llm: scripted([]), decisions }, reported);
  assert.equal(t.stages.length, 1);
  assert.equal(t.stopped, 'no_detection');
  assert.equal(scoreStaged('fake', [twoBugs], [t]).metrics.successRate, 0);
});

test('after one detection, an empty review does not end the loop', async () => {
  const [t] = await runTrajectories([twoBugs], { llm: scripted([2], [], [12]), decisions }, reported);
  assert.equal(t.stages.length, 3);
  assert.equal(t.stopped, 'all_fixed');
  const m = scoreStaged('fake', [twoBugs], [t]).metrics;
  assert.equal(m.successRate, 1);
  assert.equal(m.baseRecall, 0.5);
  assert.equal(m.cumulativeRecall, 1);
  assert.deepEqual(m.byStage.map((s) => s.newBugs), [1, 0, 1]);
});

test('reviews never exceed the cap', async () => {
  const [t] = await runTrajectories([twoBugs], { llm: scripted([2], [], [], [12]), decisions }, { ...reported, maxStages: 10 });
  assert.equal(t.stages.length, 3);
  assert.equal(t.stopped, 'max_stages');
});

test('a failed stage stops the trajectory and counts as a failure', async () => {
  const broken = { provider: 'fake', capabilities: CAPS, async decide() { throw new Error('rate limited'); } };
  const ts = await runTrajectories([evalCase], { llm: llm(true), decisions: broken }, { runs: 1, concurrency: 1, maxStages: 3, fix: 'reported' });
  assert.equal(ts[0].stopped, 'failed');
  assert.equal(ts[0].stages.length, 1);
  assert.equal(scoreStaged('fake', [evalCase], ts).metrics.failureRate, 1);
});

test('maxFindings caps what a review proposes and says so in the prompt', async () => {
  const prompts = [];
  const spy = {
    provider: 'fake', capabilities: CAPS,
    async complete(req) {
      prompts.push(req.prompt);
      return { value: { findings: [finding({ startLine: 2, endLine: 2, title: 'a' }), finding({ startLine: 12, endLine: 12, title: 'b' })] }, usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const [t] = await runTrajectories([twoBugs], { llm: spy, decisions }, { ...reported, maxFindings: 1 });
  assert.match(prompts[0], /at most 1 finding, the most severe one\./);
  assert.equal(t.stages[0].observation.kept.length, 1);
  assert.deepEqual(t.stages[0].found, ['b1']);
  assert.deepEqual(t.stages[1].remaining, ['b2']);
});
