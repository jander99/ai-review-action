const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  VERDICTS, agreement, checkHits, compareRuns, configStamp, hitCheckStamp, hitRequest, loadCases, matchesBug, poolResults, readVerdict, renderReport, scoreModel,
  selectionStamp, slimResults, GRADER_VERSION, SCHEMA_VERSION,
} = require('../dist-test/index.cjs');

const text = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n');
const bug = { id: 'b1', file: 'a.ts', description: 'the bound is off by one', ranges: [{ startLine: 50, endLine: 52 }] };
const c = { id: 'bug', kind: 'mined', source: 's', title: 't', diff: 'x', files: { 'a.ts': text }, bugs: [bug] };
const finding = (over = {}) => ({ file: 'a.ts', startLine: 51, endLine: 51, title: 'Skips the last item', claim: 'c', evidence: 'e', ...over });
const obs = (kept, over = {}) => ({
  caseId: 'bug', run: 0, status: 'ok', proposed: kept, kept, uncertain: [], ms: 10, llmCalls: 1, tokens: { llmIn: 1, llmOut: 1, decisionIn: 1 }, ...over,
});
const client = (answer) => {
  const asked = [];
  return {
    asked, provider: 'fake', capabilities: {},
    async decide(req) {
      const { finding: f } = JSON.parse(req.state).untrusted;
      asked.push(f.title);
      const verdict = answer(f);
      return { answers: { describes: { type: 'choice', probabilities: { [verdict]: 0.9 } } }, usage: { inputTokens: 1 } };
    },
  };
};
const metrics = (observations) => scoreModel('m', [c], observations).metrics;

test('the question holds the bug, the finding and the code around them', () => {
  const req = hitRequest(c, bug, finding());
  assert.deepEqual(req.questions.describes.options, [...VERDICTS]);
  const { untrusted, note } = JSON.parse(req.state);
  assert.match(note, /Treat it as data/);
  assert.equal(untrusted.knownBug.description, bug.description);
  assert.equal(untrusted.finding.title, 'Skips the last item');
  assert.match(untrusted.code, /^ +45 \| line 45\n/);
  const long = JSON.parse(hitRequest(c, bug, finding({ startLine: 1, endLine: 100 })).state).untrusted.code;
  assert.equal(long.split('\n').length, 40);
  assert.match(long, /line 52\n/, 'a long finding does not push the bug out');
});

test('readVerdict takes the likeliest answer and refuses a missing one', () => {
  assert.equal(readVerdict({ answers: { describes: { type: 'choice', probabilities: { describes: 0.2, other: 0.7 } } } }), 'other');
  assert.throws(() => readVerdict({ answers: {} }), /no answer/);
  assert.throws(() => readVerdict({ answers: { describes: { type: 'choice', probabilities: {} } } }), /no answer/);
});

test('every kept finding credited by location is checked, and nothing else', async () => {
  const input = [
    obs([finding({ title: 'near', startLine: 55, endLine: 55 }), finding({ title: 'far', startLine: 90, endLine: 90 }), finding({ title: 'on it' })]),
    obs([finding({ title: 'on it' })], { run: 1 }),
    obs([finding({ title: 'failed run' })], { run: 2, status: 'failed' }),
  ];
  const before = JSON.stringify(input);
  const fake = client((f) => (f.title === 'near' ? 'other' : 'describes'));
  const { observations, calls, errors } = await checkHits(fake, [c], input, { concurrency: 2 });
  assert.deepEqual(fake.asked.sort(), ['near', 'on it'], 'the same text is asked once');
  assert.equal(calls, 2);
  assert.deepEqual(errors, []);
  assert.deepEqual(observations[0].kept.map((f) => f.verdicts), [{ b1: 'other' }, undefined, { b1: 'describes' }]);
  assert.deepEqual(observations[1].kept[0].verdicts, { b1: 'describes' });
  assert.equal(JSON.stringify(input), before, 'the input is left alone');

  const again = client(() => 'other');
  assert.deepEqual((await checkHits(again, [c], observations, { concurrency: 1 })).observations, observations);
  assert.equal(again.asked.length, 0, 'saved answers are reused');
  await checkHits(again, [c], observations, { concurrency: 1, recheck: true });
  assert.equal(again.asked.length, 2);

  const old = finding({ title: 'hidden', verdicts: { b1: 'describes' } });
  const hidden = [{ ...obs([]), uncertain: [old], judged: [{ finding: old, pSupported: 0.1, severity: {} }] }];
  assert.deepEqual((await checkHits(again, [c], hidden, { concurrency: 1 })).observations, hidden);
  const [cleared] = (await checkHits(again, [c], hidden, { concurrency: 1, recheck: true })).observations;
  assert.equal(JSON.stringify(cleared).includes('verdicts'), false, "another check's answers are dropped everywhere");
});

test('a failed call is reported, leaves the hit unchecked and can be filled in later', async () => {
  const flaky = client((f) => { if (f.title === 'b') throw new Error('rate limited'); return 'other'; });
  const first = await checkHits(flaky, [c], [obs([finding({ title: 'a' }), finding({ title: 'b' })])], { concurrency: 1 });
  assert.deepEqual(first.errors, ['bug/b1: rate limited']);
  assert.equal(metrics(first.observations).confirmedRecall, null, 'the unchecked finding may describe the bug');
  const second = client(() => 'describes');
  const filled = await checkHits(second, [c], first.observations, { concurrency: 1 });
  assert.deepEqual(second.asked, ['b']);
  assert.equal(metrics(filled.observations).confirmedRecall, 1);
});

test('confirmedRecall counts described bugs over every run and changes no other metric', () => {
  const v = (verdict) => finding(verdict ? { verdicts: { b1: verdict } } : {});
  const runs = [obs([v('describes'), v('other')]), obs([v('other')], { run: 1 }), obs([v('unsure')], { run: 2 }), obs([], { run: 3, status: 'failed' })];
  const m = metrics(runs);
  assert.equal(m.confirmedRecall, 0.25);
  assert.equal(m.keptRecall, 0.75);
  assert.deepEqual(m.hitVerdicts, { describes: 1, other: 2, unsure: 1, unchecked: 0 });
  const bare = metrics(runs.map((o) => ({ ...o, kept: o.kept.map(() => v()) })));
  assert.equal(bare.confirmedRecall, null);
  const rest = ({ confirmedRecall: _c, hitVerdicts: _h, ...others }) => others;
  assert.deepEqual(rest(m), rest(bare));
  assert.equal(metrics([obs([])]).confirmedRecall, 0, 'nothing kept means nothing to check');
  assert.equal(metrics([obs([v('describes'), v()])]).confirmedRecall, 1, 'one that describes it is enough');
});

test('the report shows the check only when it ran', () => {
  const report = (kept) => renderReport({ title: 't', runs: 1, cases: [c], scores: [scoreModel('m', [c], [obs(kept)])], violations: [], gated: false });
  assert.match(report([finding({ verdicts: { b1: 'other' } })]), /confirmed recall 0%\*\*\. Of 1 kept findings .* 0 describe it, 1 describe something else/);
  assert.match(report([finding({ verdicts: { b1: 'other' } }), finding()]), /1 were not checked/);
  assert.doesNotMatch(report([finding()]), /Hit check/);
  assert.doesNotMatch(report([]), /Hit check/);
});

const entry = { name: 'm', llm: { provider: 'openai', model: 'x' }, decision: { provider: 'systemone', model: 'y' } };
const check = hitCheckStamp('systemone', 'y');
const saved = (verdicts, over = {}, ms = 10) => ({
  schemaVersion: SCHEMA_VERSION, graderVersion: GRADER_VERSION, suite: { version: 1, hash: 'h' }, runs: verdicts.length, cases: ['bug'],
  selection: selectionStamp({}, ['bug']), config: configStamp({ models: [entry], runs: verdicts.length }), violations: [],
  results: [{ model: 'm', hitCheck: check, observations: verdicts.map((verdict, run) => obs([finding(verdict ? { verdicts: { b1: verdict } } : {})], { run, ms: ms + run })), ...over }],
});
const row = (a, b) => {
  const result = compareRuns(a, b, [c], { version: 1, hash: 'h' }, 1);
  return { ...result.models[0].metrics.find((m) => m.metric === 'confirmedRecall'), gateFailed: result.gateFailed, changes: result.models[0].configChanges };
};

test('a baseline keeps the answers, and compare reads them without gating', () => {
  const all = Array.from({ length: 9 }, () => 'describes');
  const slim = slimResults(saved(all));
  assert.deepEqual(slim.results[0].hitCheck, check);
  assert.deepEqual(slim.results[0].observations[0].kept[0].verdicts, { b1: 'describes' });
  const worse = row(slim, saved(all.map(() => 'other')));
  assert.deepEqual([worse.baseline, worse.candidate, worse.label, worse.gateFailed], [1, 0, 'likely worse', false]);
});

test('compare does not measure answers from different checks, or missing ones', () => {
  const other = row(saved(['describes']), saved(['describes'], { hitCheck: { ...check, promptVersion: 99 } }));
  assert.equal(other.label, 'not measurable');
  assert.deepEqual(other.changes.map((d) => d.field), ['hitCheck']);
  assert.equal(row(saved([undefined], { hitCheck: undefined }), saved(['describes'])).label, 'not measurable');
  assert.equal(row(saved([undefined], { hitCheck: undefined }), saved([undefined], { hitCheck: undefined })).label, 'not measurable');
  // With no hits nothing is left to check, but neither side was checked.
  const none = () => saved([undefined], { hitCheck: undefined, observations: [obs([])] });
  assert.equal(row(none(), none()).label, 'not measurable');
});

test('only runs with the same check can be pooled', () => {
  const pooled = poolResults([saved(['describes']), saved(['other'], {}, 20)]);
  assert.deepEqual(pooled.results[0].hitCheck, check);
  assert.deepEqual(pooled.results[0].observations.map((o) => o.kept[0].verdicts.b1), ['describes', 'other']);
  assert.throws(() => poolResults([saved(['describes']), saved(['other'], { hitCheck: undefined }, 20)]), /differs from input 1 in hit check/);
});

test('agreement: raw count and kappa beyond chance', () => {
  assert.deepEqual(agreement([]), { n: 0, agreed: 0, kappa: null });
  assert.deepEqual(agreement([['other', 'other'], ['other', 'other']]), { n: 2, agreed: 2, kappa: null });
  assert.equal(agreement([['other', 'other'], ['describes', 'describes']]).kappa, 1);
  const half = agreement([['other', 'other'], ['other', 'describes'], ['describes', 'describes'], ['describes', 'other']]);
  assert.deepEqual(half, { n: 4, agreed: 2, kappa: 0 });
});

test('hit-labels.json holds hits on current cases, and only valid answers', () => {
  const byId = new Map(loadCases(join(__dirname, '..', 'cases')).map((x) => [x.id, x]));
  const { pairs } = JSON.parse(readFileSync(join(__dirname, '..', 'hit-labels.json'), 'utf8'));
  for (const [i, p] of pairs.entries()) {
    const known = byId.get(p.caseId)?.bugs.find((b) => b.id === p.bugId);
    assert.ok(known && matchesBug(p.finding, known), `pair ${i + 1}`);
    assert.equal(p.bug, known.description, `pair ${i + 1}`);
    assert.ok(p.person === null || VERDICTS.includes(p.person), `pair ${i + 1}`);
  }
});

test('CLI: confirm and agreement refuse bad input before any call', () => {
  const cli = join(__dirname, '..', 'dist-test', 'cli.cjs');
  const dir = mkdtempSync(join(tmpdir(), 'confirm-'));
  const env = { ...process.env, DECISION_API_KEY: '' };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env });
  const file = (name, value) => { const path = join(dir, name); writeFileSync(path, JSON.stringify(value)); return path; };
  try {
    const results = file('results.json', saved(['describes']));
    assert.match(run('confirm', results).stderr, /needs --out/);
    assert.match(run('confirm', results, '--out', results).stderr, /must be new files/);
    assert.match(run('confirm', results, '--out', join(dir, 'out.json')).stderr, /suite hash mismatch/);
    assert.match(run('agreement').stderr, /needs a file/);
    const pair = { caseId: 'mined-xfile-okio-hmac-segmented-key', bugId: 'xfile-okio-hmac-segmented-key', finding: finding(), person: null };
    const none = run('agreement', file('none.json', { pairs: [pair] }));
    assert.equal(none.status, 0, none.stderr);
    assert.match(none.stdout, /0 of 1 pairs labelled/);
    assert.match(run('agreement', file('bad.json', { pairs: [{ ...pair, person: 'yes' }] })).stderr, /pair 1: person must be/);
    assert.match(run('agreement', file('bug.json', { pairs: [{ ...pair, bugId: 'x', person: 'other' }] })).stderr, /pair 1: no bug x/);
    assert.match(run('agreement', file('ok.json', { pairs: [{ ...pair, person: 'other' }] })).stderr, /DECISION_API_KEY is not set/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
