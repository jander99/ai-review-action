const { test } = require('node:test');
const assert = require('node:assert');
const { buildVerdict, validateVerdict } = require('../dist/index.cjs');

const provenance = { llmModel: 'm', decisionModel: 'd', promptHash: 'h', actionVersion: 'v2' };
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

test('each outcome maps to its check conclusion', () => {
  const { verdictConclusion } = require('../dist/index.cjs');
  const conclusion = (over) => verdictConclusion(build(over).verdict);
  assert.equal(conclusion(), 'success'); // no blocking findings
  assert.equal(conclusion({ kept: [finding()] }), 'neutral'); // only warnings/suggestions
  assert.equal(conclusion({ kept: [finding({ blocking: true })] }), 'failure');
  assert.equal(conclusion({ incomplete: true }), 'neutral'); // nothing produced
  assert.equal(verdictConclusion(null), 'failure'); // could not complete
});
