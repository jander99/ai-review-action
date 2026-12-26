const { test } = require('node:test');
const assert = require('node:assert');
const { buildVerdict, validateVerdict } = require('../dist/index.cjs');

const provenance = {
  llmProvider: 'openai', llmModel: 'm', decisionProvider: 'systemone', decisionModel: 'd',
  prompts: ['file:review.md'], promptHash: 'h', contextHashes: [{ path: 'CHANGELOG.md', sha256: 'c' }],
  prTitleHash: 't', prBodyHash: 'b', actionVersion: 'v2', actionCommit: '', bundleHash: 'x',
  baseSha: 'base', headSha: 'head', thresholds: { keep: 0.7, drop: 0.3, severity: 0.5 },
  blockCategories: ['security'], reasoningEffort: 'low', reviewMode: 'one-shot', maxOutputTokens: 64000,
  contextPerFileChars: 40000, contextMaxChars: 120000,
};
const finding = (over = {}) => ({
  finding: { file: 'a.ts', startLine: 2, endLine: 2, title: 't', evidence: 'a.ts:2', category: 'other' },
  judgeSeverity: 'minor',
  blocking: false,
  ...over,
});
const build = (over = {}) =>
  buildVerdict({ kept: [], uncertain: [], repeated: [], dropped: 0, incomplete: false, provenance, ...over });

test('pass, warn and block', () => {
  assert.equal(build().verdict, 'pass');
  assert.equal(build({ uncertain: [finding()] }).verdict, 'warn');
  assert.equal(build({ incomplete: true }).verdict, 'warn');
  assert.equal(build({ repeated: [finding({ blocking: true })] }).verdict, 'block');
});

test('a built verdict validates, with its counts', () => {
  const verdict = build({ kept: [finding({ blocking: true })], uncertain: [finding()], dropped: 3 });
  assert.deepEqual(validateVerdict(JSON.parse(JSON.stringify(verdict))), []);
  assert.deepEqual(verdict.counts, { kept: 1, uncertain: 1, dropped: 3, blocking: 1 });
});

test('the validator reports a malformed document', () => {
  assert.ok(validateVerdict(null).length > 0);
  const errors = validateVerdict({ ...build(), verdict: 'ok', findings: [{}] });
  assert.ok(errors.some((e) => e.startsWith('verdict must be')));
  assert.ok(errors.some((e) => e.startsWith('findings[0].file')));
});

test('the validator checks the provenance fields', () => {
  const broken = build();
  const provenanceWith = (over) => ({ ...broken.provenance, ...over });
  assert.ok(validateVerdict({ ...broken, provenance: provenanceWith({ llmProvider: 1 }) }).some((e) => e.startsWith('provenance.llmProvider')));
  assert.ok(validateVerdict({ ...broken, provenance: provenanceWith({ thresholds: { keep: 2, drop: 0.3, severity: 0.5 } }) }).some((e) => e.includes('thresholds.keep')));
  assert.ok(validateVerdict({ ...broken, provenance: provenanceWith({ blockCategories: ['nope'] }) }).some((e) => e.includes('blockCategories[0]')));
  assert.ok(validateVerdict({ ...broken, provenance: provenanceWith({ maxOutputTokens: 0 }) }).some((e) => e.includes('maxOutputTokens')));
  assert.deepEqual(validateVerdict(JSON.parse(JSON.stringify({ ...broken, provenance: provenanceWith({ maxOutputTokens: null }) }))), []);
});

test('the provenance footer carries models, hashes and thresholds but no secrets', () => {
  const { renderProvenanceFooter } = require('../dist/index.cjs');
  const footer = renderProvenanceFooter(provenance);
  assert.match(footer, /<!-- ai-review-provenance -->/);
  assert.match(footer, /proposer openai\/m/);
  assert.match(footer, /judge systemone\/d/);
  assert.match(footer, /file:review\.md/);
  assert.match(footer, /base base → head head/);
  assert.match(footer, /keep=0\.7/);
  assert.doesNotMatch(footer, /apiKey|api-key|https?:\/\//);
});

test('each outcome maps to its check conclusion', () => {
  const { verdictConclusion } = require('../dist/index.cjs');
  const conclusion = (over) => verdictConclusion(build(over).verdict);
  assert.equal(conclusion(), 'success'); // no blocking findings
  assert.equal(conclusion({ kept: [finding()] }), 'neutral'); // only warnings/suggestions
  assert.equal(conclusion({ kept: [finding({ blocking: true })] }), 'failure');
  assert.equal(conclusion({ incomplete: true }), 'neutral'); // nothing produced
  assert.equal(verdictConclusion(null), 'failure'); // could not complete
});
