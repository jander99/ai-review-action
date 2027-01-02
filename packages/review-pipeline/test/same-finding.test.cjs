const { test } = require('node:test');
const assert = require('node:assert');
const { buildProposerPrompt, mergeSameFindings, runReviewPipeline } = require('../dist-test/index.cjs');

const CAPS = { structuredOutput: false, maxInputTokens: 100_000, supportsSeed: false };
const found = (review, over = {}, posted = {}, kept = true) => {
  const finding = { id: `${review}-${over.title ?? 't'}`, file: 'a.ts', relatedFiles: [], startLine: 5, endLine: 6, title: 't', claim: 'c', evidence: 'e', suggestedFix: null, category: 'correctness', ...over };
  return { review, kept, posted: { finding, severity: 'Warning', judgeSeverity: 'major', pSupported: 0.9, note: '', blocking: false, ...posted } };
};
/** Answers `same_as` with these probabilities and counts the calls. */
const judge = (probabilities, seen = []) => ({ provider: 'fake', capabilities: CAPS, decide: async (req) => { seen.push(req); return { answers: { same_as: { type: 'choice', probabilities } }, usage: { inputTokens: 5 } }; } });

test('findings of two reviews the judge calls the same are posted once', async () => {
  const seen = [];
  const r = await mergeSameFindings(judge({ 'other-1': 0.7, none: 0.3 }, seen), [found('code'), found('security', { startLine: 8, endLine: 8 })], () => {});
  assert.deepEqual([r.findings.length, r.merged, r.inputTokens], [1, 1, 5]);
  assert.equal(r.findings[0].review, 'code');
  assert.equal(r.findings[0].posted.note, 'also found by the security review');
  assert.deepEqual(seen[0].questions.same_as.options, ['other-1', 'none']);
});

test('an unsure judge keeps both', async () => {
  const r = await mergeSameFindings(judge({ 'other-1': 0.69, none: 0.31 }), [found('code'), found('security')], () => {});
  assert.deepEqual([r.findings.length, r.merged], [2, 0]);
});

test('the judge is asked only about nearby findings of another review in the same file', async () => {
  const seen = [];
  await mergeSameFindings(judge({ 'other-1': 1 }, seen), [found('code'), found('code', { title: 'u' }), found('security', { file: 'b.ts' }), found('security', { startLine: 17, endLine: 17 })], () => {});
  assert.equal(seen.length, 0);
  await mergeSameFindings(judge({ none: 1 }, seen), [found('code'), found('security', { startLine: 16, endLine: 16 })], () => {});
  assert.equal(seen.length, 1);
});

test('the same id is one finding without asking', async () => {
  const seen = [];
  const r = await mergeSameFindings(judge({}, seen), [found('code', { id: 'F1' }), found('security', { id: 'F1' })], () => {});
  assert.deepEqual([r.findings.length, seen.length], [1, 0]);
});

test('merging never loses a blocking finding, then prefers the kept and more severe one', async () => {
  const same = judge({ 'other-1': 1 });
  const winner = async (a, b) => (await mergeSameFindings(same, [a, b], () => {})).findings[0];
  assert.equal((await winner(found('code', {}, { pSupported: 0.99, judgeSeverity: 'blocker' }), found('security', {}, { blocking: true }))).review, 'security');
  assert.equal((await winner(found('code'), found('security', {}, { judgeSeverity: 'blocker' }, false))).review, 'code');
  assert.equal((await winner(found('code', {}, { judgeSeverity: 'minor' }), found('security'))).review, 'security');
  assert.equal((await winner(found('code'), found('security'))).review, 'code');
});

test('three reviews of one defect leave one finding', async () => {
  const r = await mergeSameFindings(judge({ 'other-1': 1 }), [found('code'), found('security'), found('performance')], () => {});
  assert.deepEqual([r.findings.length, r.merged, r.findings[0].posted.note], [1, 2, 'also found by the security and performance review']);
});

test('a failed check keeps both findings and says so', async () => {
  const log = [];
  const r = await mergeSameFindings({ provider: 'fake', capabilities: CAPS, decide: async () => { throw new Error('down'); } }, [found('code'), found('security')], (m) => log.push(m));
  assert.equal(r.findings.length, 2);
  assert.match(log[0], /could not check for repeated findings in a\.ts: down/);
});

const DIFF = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1,2 +1,3 @@', ' one', '+two', ' three'].join('\n');
const proposal = (title, category) => ({ file: 'a.ts', relatedFiles: [], startLine: 2, endLine: 2, title, claim: 'c', evidence: 'e', suggestedFix: null, category });
const input = { title: 't', diff: DIFF, diffTruncated: false, files: [], repoInstructions: [], taskPrompt: 'CODE FOCUS', priorFindings: [], extraReviews: [{ name: 'security', taskPrompt: 'SECURITY FOCUS' }] };
const decisions = (sameP) => ({
  provider: 'fake', capabilities: CAPS,
  decide: async ({ questions }) => ({
    answers: questions.risk ? { risk: { type: 'choice', probabilities: { low: 0.9 } } }
      : questions.same_as ? { same_as: { type: 'choice', probabilities: { 'other-1': sameP, none: 1 - sameP } } }
        : { supported: { type: 'noul', pTrue: 0.95 }, severity: { type: 'choice', probabilities: { major: 1 } } },
    usage: { inputTokens: 10 },
  }),
});
const proposer = (reply) => ({ provider: 'fake', capabilities: CAPS, complete: async ({ prompt }) => ({ value: reply(prompt.startsWith('CODE') ? 'code' : 'security'), usage: { inputTokens: 7, outputTokens: 3 } }) });
const run = (llm, sameP) => runReviewPipeline(input, { llm, decisions: decisions(sameP), thresholds: { keep: 0.7, drop: 0.3, severity: 0.5 }, prompts: { system: () => 'SYSTEM', task: buildProposerPrompt }, log: () => {} });

test('each review gets its own proposer request, one triage and one document', async () => {
  const llm = proposer((review) => ({ findings: [proposal(`${review} bug`, review === 'code' ? 'correctness' : 'security')] }));
  const both = await run(llm, 0);
  assert.equal(both.status, 'ok');
  assert.deepEqual(both.kept.map((f) => f.finding.title), ['code bug', 'security bug']);
  // Triage, two judgements and one same-finding check.
  assert.deepEqual(both.usage, { llmInputTokens: 14, llmOutputTokens: 6, decisionInputTokens: 40 });
  assert.match(both.document, /Reviews: code, security\./);

  const one = await run(llm, 1);
  assert.deepEqual(one.kept.map((f) => [f.finding.title, f.blocking]), [['security bug', true]]);
  assert.equal(one.counts.kept, 1);
  assert.match(one.document, /also found by the code review/);
});

test('a review that fails or answers nothing valid stops the whole run and is named', async () => {
  const failed = await run(proposer((review) => { if (review === 'security') throw new Error('boom'); return { findings: [] }; }), 0);
  assert.equal(failed.status, 'failed');
  assert.match(failed.failureReason, /security review.*boom/);
  const invalid = await run(proposer((review) => (review === 'security' ? {} : { findings: [proposal('code bug', 'correctness')] })), 0);
  assert.deepEqual([invalid.status, invalid.kept.length], ['no_findings_produced', 0]);
  assert.match(invalid.failureReason, /\(security review\)/);
});
