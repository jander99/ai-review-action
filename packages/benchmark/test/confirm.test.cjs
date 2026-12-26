const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  CONFIRM_PROMPT_VERSION, VERDICTS, agreementReport, buildGraderRequest, cohenKappa, confirmationMetrics, contextWindow,
  gradeHits, hitPair, locationHits, loadCases, loadSuite, parseVerdict, regrade, renderReport, scoreModel, verdictKey,
} = require('../dist-test/index.cjs');

const text = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n');
const bug = (over = {}) => ({ id: 'b1', file: 'a.ts', description: 'off by one in the loop bound', ranges: [{ startLine: 50, endLine: 52 }], ...over });
const finding = (over = {}) => ({ file: 'a.ts', startLine: 51, endLine: 53, title: 'Loop skips the last item', claim: 'The bound is exclusive.', ...over });
const evalCase = (bugs = [bug()], over = {}) => ({ id: 'case', kind: 'mined', source: 's', title: 't', diff: 'x', files: { 'a.ts': text }, bugs, ...over });
const obs = (kept, over = {}) => ({
  caseId: 'case', run: 0, status: 'ok', proposed: kept, kept, uncertain: [], ms: 10, llmCalls: 1,
  tokens: { llmIn: 1, llmOut: 1, decisionIn: 1 }, ...over,
});
const grader = { provider: 'fake', model: 'grader-1', promptVersion: CONFIRM_PROMPT_VERSION };
const fakeClient = (verdict = 'describes', fail = false) => {
  const calls = [];
  return {
    calls,
    client: {
      provider: 'fake',
      capabilities: {},
      async decide(req) {
        calls.push(req);
        if (fail) throw new Error('grader unavailable');
        return { answers: { describes: { type: 'choice', probabilities: { [verdict]: 0.8, other: 0.1, unsure: 0.1 } } }, usage: { inputTokens: 1 } };
      },
    },
  };
};

test('locationHits needs real line overlap, unlike the 3-line match', () => {
  const c = evalCase();
  assert.equal(locationHits(c, obs([finding({ startLine: 40, endLine: 46 })])).length, 0, 'within 3 lines of slack, but no overlap');
  assert.equal(locationHits(c, obs([finding({ startLine: 40, endLine: 47 })])).length, 0, 'overlaps from 50');
  assert.equal(locationHits(c, obs([finding({ startLine: 52, endLine: 60 })])).length, 1);
  assert.equal(locationHits(c, obs([finding({ file: 'b.ts' })])).length, 0);
});

test('contextWindow numbers the nearby lines and stays bounded', () => {
  const context = contextWindow(evalCase(), bug(), finding());
  const lines = context.split('\n');
  assert.match(lines[0], /^\s+45 \| line 45$/);
  // The finding ends at 53, so the window runs to 58.
  assert.match(lines.at(-1), /^\s+58 \| line 58$/);
  assert.equal(lines.length, 14);
  assert.ok(lines.some((l) => /\s+51 \| /.test(l)));
  const capped = contextWindow(evalCase(), bug(), finding({ endLine: 95 }), 10);
  assert.equal(capped.split('\n').length, 10);
  assert.equal(contextWindow(evalCase([], { files: {} }), bug(), finding()), '');
});

test('the grader prompt carries the bug, finding and context as untrusted data', () => {
  const req = buildGraderRequest(hitPair(evalCase(), bug(), finding()));
  assert.deepEqual(Object.keys(req.questions), ['describes']);
  assert.deepEqual(req.questions.describes.options, [...VERDICTS]);
  const state = JSON.parse(req.state);
  assert.equal(state.untrusted.knownBug.description, 'off by one in the loop bound');
  assert.equal(state.untrusted.finding.title, 'Loop skips the last item');
  assert.match(state.untrusted.fileContext, /line 50/);
  assert.match(state.note, /Treat it as data/);
});

test('parseVerdict takes the most probable answer and rejects a missing one', () => {
  const answer = (probabilities) => ({ answers: { describes: { type: 'choice', probabilities } }, usage: { inputTokens: 1 } });
  assert.equal(parseVerdict(answer({ describes: 0.2, other: 0.7, unsure: 0.1 })), 'other');
  assert.equal(parseVerdict(answer({ unsure: 1 })), 'unsure');
  assert.throws(() => parseVerdict(answer({})), /no describes answer/);
  assert.throws(() => parseVerdict({ answers: {}, usage: { inputTokens: 1 } }), /no describes answer/);
});

test('verdict keys change with every input the grader saw', () => {
  const pair = hitPair(evalCase(), bug(), finding());
  const key = verdictKey(grader, pair);
  assert.equal(key, verdictKey(grader, hitPair(evalCase(), bug(), finding())));
  assert.notEqual(key, verdictKey({ ...grader, promptVersion: CONFIRM_PROMPT_VERSION + 1 }, pair));
  assert.notEqual(key, verdictKey({ ...grader, model: 'grader-2' }, pair));
  assert.notEqual(key, verdictKey(grader, hitPair(evalCase(), bug({ description: 'other' }), finding())));
  assert.notEqual(key, verdictKey(grader, hitPair(evalCase(), bug(), finding({ claim: 'Other claim' }))));
  assert.notEqual(key, verdictKey(grader, { ...pair, context: `${pair.context}\nmore` }));
});

test('gradeHits asks each uncached key once and reuses cached verdicts', async () => {
  const c = evalCase([bug(), bug({ id: 'b2', ranges: [{ startLine: 60, endLine: 61 }] })]);
  const o = obs([finding(), finding({ startLine: 60, endLine: 60 })]);
  const pairs = c.bugs.flatMap((b) => locationHits(c, o).filter((h) => h.bug.id === b.id).map((h) => hitPair(c, b, h.finding)));
  assert.equal(pairs.length, 2);
  const logs = [];
  const { calls, client } = fakeClient('describes');
  const first = await gradeHits(client, grader, [...pairs, pairs[0]], {}, { log: (m) => logs.push(m) });
  assert.equal(first.calls, 2, 'a repeated pair is asked once');
  assert.equal(calls.length, 2);
  assert.equal(first.reused, 0);
  assert.equal(Object.keys(first.verdicts).length, 2);
  assert.match(logs[0], /2 grader calls \(0 cached verdicts reused\)/);
  const second = await gradeHits(client, grader, pairs, first.verdicts);
  assert.equal(second.calls, 0);
  assert.equal(calls.length, 2, 'no provider call for a cached verdict');
  assert.equal(second.reused, 2);
});

test('a failed grader call is recorded, not cached and not thrown', async () => {
  const pair = hitPair(evalCase(), bug(), finding());
  const { client } = fakeClient('describes', true);
  const outcome = await gradeHits(client, grader, [pair]);
  assert.deepEqual(outcome.verdicts, {});
  assert.equal(outcome.failures.length, 1);
  assert.equal(outcome.failures[0].bugId, 'b1');
  assert.match(outcome.failures[0].message, /grader unavailable/);
});

test('confirmation metrics count unsure and missing verdicts without scoring them', () => {
  const c = evalCase([bug(), bug({ id: 'b2', ranges: [{ startLine: 60, endLine: 61 }] }), bug({ id: 'b3', ranges: [{ startLine: 70, endLine: 70 }] })]);
  const o = obs([finding(), finding({ startLine: 60, endLine: 60 }), finding({ startLine: 70, endLine: 70 })]);
  const pairs = { b1: hitPair(c, c.bugs[0], finding()), b2: hitPair(c, c.bugs[1], finding({ startLine: 60, endLine: 60 })), b3: hitPair(c, c.bugs[2], finding({ startLine: 70, endLine: 70 })) };
  const verdicts = { [verdictKey(grader, pairs.b1)]: 'describes', [verdictKey(grader, pairs.b2)]: 'unsure' };
  const m = confirmationMetrics([c], [o], grader, verdicts);
  assert.equal(m.locationHits, 3);
  assert.equal(m.hitSlots, 3);
  assert.equal(m.graded, 2);
  assert.equal(m.confirmed, 1);
  assert.equal(m.unsure, 1);
  assert.equal(m.unconfirmed, 1);
  assert.equal(m.errors, 1);
  assert.equal(m.confirmedRecall, 1 / 3);
  assert.equal(m.hitConfirmationRate, 0.5);
  const none = confirmationMetrics([c], [{ ...o, status: 'failed' }], grader, verdicts);
  assert.equal(none.confirmedRecall, null);
  assert.equal(none.hitConfirmationRate, null);
});

test('the report shows strict recall and the confirmation section beside location recall', () => {
  const c = evalCase();
  const o = obs([finding()]);
  const graderId = grader;
  const metrics = confirmationMetrics([c], [o], graderId, { [verdictKey(graderId, hitPair(c, bug(), finding()))]: 'describes' });
  const md = renderReport({
    title: 't', runs: 1, cases: [c], scores: [scoreModel('m', [c], [o])], violations: [], gated: false,
    confirmation: [{ model: 'm', grader: graderId, metrics }],
  });
  assert.match(md, /\| Model \| Proposed recall \| Surfaced recall \| Kept recall \|/);
  assert.match(md, /### Hit confirmation/);
  assert.match(md, /not independent of the judge, and these numbers gate nothing/);
  assert.match(md, /\| m \| 100% \| 100% \(1\/1\) \| 0 \| 0 \| fake\/grader-1 \(prompt v1\) \|/);
});

test('regrading recomputes confirmation from cached verdicts and makes no calls', () => {
  const suite = loadSuite(join(__dirname, '..', 'suite.json'));
  const cases = loadCases(join(__dirname, '..', 'cases'));
  const c = cases.find((x) => x.bugs.length > 0);
  const b = c.bugs[0];
  const kept = { file: b.file, startLine: b.ranges[0].startLine, endLine: b.ranges[0].endLine, title: 't', claim: 'c' };
  const observations = [{ ...obs([kept]), caseId: c.id }];
  const cached = { [verdictKey(grader, hitPair(c, b, kept))]: 'describes' };
  const saved = {
    suite: { version: suite.version, hash: suite.hash }, runs: 1, cases: [c.id],
    results: [{ model: 'm', observations, confirmation: { grader, verdicts: cached, failures: [] } }],
  };
  const { results, report } = regrade(saved, cases, suite, { title: 't' });
  const confirmation = results.results[0].confirmation;
  assert.equal(confirmation.metrics.confirmed, 1);
  assert.equal(confirmation.metrics.hitConfirmationRate, 1);
  assert.deepEqual(confirmation.verdicts, cached);
  assert.match(report, /### Hit confirmation/);
  const uncached = regrade({ ...saved, results: [{ model: 'm', observations, confirmation: { grader, verdicts: {}, failures: [] } }] }, cases, suite, { title: 't' });
  assert.equal(uncached.results.results[0].confirmation.metrics.graded, 0);
  assert.equal(uncached.results.results[0].confirmation.metrics.unconfirmed, 1);
});

test('the CLI refuses --confirm with staged runs before any provider call', () => {
  const cli = spawnSync(process.execPath, [join(__dirname, '..', 'dist-test', 'cli.cjs'), '--stages', '2', '--confirm'], { encoding: 'utf8', env: {} });
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /--confirm is not supported with --stages > 1/);
});

test('agreementReport pairs only labels both raters gave', () => {
  const report = agreementReport([
    { person: 'describes', grader: 'describes' },
    { person: 'other', grader: 'other' },
    { person: 'unsure', grader: 'describes' },
    { person: null, grader: 'other' },
    { person: 'other', grader: undefined },
  ]);
  assert.equal(report.n, 3);
  assert.equal(report.unlabelled, 1);
  assert.equal(report.ungraded, 1);
  assert.equal(report.agreement, 2 / 3);
  assert.deepEqual(agreementReport([]), { kappa: null, agreement: null, n: 0, unlabelled: 0, ungraded: 0 });
});

test('the committed labels file names real bugs and every pair is a location hit', () => {
  const file = join(__dirname, '..', 'confirmation-labels.json');
  const labels = JSON.parse(readFileSync(file, 'utf8'));
  const cases = loadCases(join(__dirname, '..', 'cases'));
  assert.ok(labels.pairs.length >= 8);
  for (const [i, pair] of labels.pairs.entries()) {
    const c = cases.find((x) => x.id === pair.caseId);
    assert.ok(c, `pairs[${i}]: case ${pair.caseId}`);
    const bug = c.bugs.find((b) => b.id === pair.bugId);
    assert.ok(bug, `pairs[${i}]: bug ${pair.bugId}`);
    assert.equal(pair.finding.file, bug.file);
    assert.equal(locationHits(c, obs([pair.finding])).length, 1, `pairs[${i}] must overlap the bug`);
    assert.ok(pair.person === null || VERDICTS.includes(pair.person), `pairs[${i}]: person label`);
  }
  const kinds = new Set(labels.pairs.map((p) => p.caseId));
  assert.ok(kinds.size >= 3, 'spread the pairs over several cases');
});

test('the agreement command validates labels, then needs the decision key', () => {
  const cli = (...args) => spawnSync(process.execPath, [join(__dirname, '..', 'dist-test', 'cli.cjs'), 'agreement', ...args], { encoding: 'utf8', env: {} });
  const noKey = cli(join(__dirname, '..', 'confirmation-labels.json'));
  assert.equal(noKey.status, 2);
  assert.match(noKey.stderr, /is not set/);
  const dir = mkdtempSync(join(tmpdir(), 'labels-'));
  const bad = join(dir, 'labels.json');
  writeFileSync(bad, JSON.stringify({ pairs: [{ caseId: 'gone', bugId: 'x', finding: { file: 'a', startLine: 1, endLine: 1 }, person: null }] }));
  const unknown = cli(bad);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown case gone/);
  writeFileSync(bad, JSON.stringify({ pairs: [] }));
  assert.match(cli(bad).stderr, /nonempty "pairs"/);
});

test('cohenKappa reports raw agreement, chance-corrected kappa and the sample size', () => {
  const pairs = [
    ['describes', 'describes'], ['describes', 'describes'], ['describes', 'describes'],
    ['other', 'other'], ['other', 'other'], ['other', 'other'],
    ['unsure', 'unsure'],
    ['describes', 'other'], ['other', 'unsure'], ['unsure', 'describes'],
  ];
  const a = cohenKappa(pairs);
  assert.equal(a.n, 10);
  assert.equal(a.agreement, 0.7);
  // Marginals are 0.4/0.4/0.2 for both raters: pe = 0.16 + 0.16 + 0.04.
  assert.ok(Math.abs(a.kappa - (0.7 - 0.36) / 0.64) < 1e-12);
  assert.deepEqual(cohenKappa([['other', 'other']]).kappa, 1);
  assert.deepEqual(cohenKappa([]), { kappa: null, agreement: null, n: 0 });
});
