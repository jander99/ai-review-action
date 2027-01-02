/** Replays and threshold regrades: saved proposals and judge scores, no proposer calls. */
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { AGENTIC_PROMPTS, SCHEMA_VERSION, GRADER_VERSION, applyThresholds, configStamp, createRunLog, ledgerRows, loadCases, loadSuite, promptHash, regrade, replayRun, runCase, scoreModel, selectionStamp, slimResults } = require('../dist-test/index.cjs');
const { parseThresholds, parseReplayArgs } = require('../dist-test/cli.cjs');

const THRESHOLDS = { keep: 0.6, drop: 0.3, severity: 0.5 };
const CAPS = { structuredOutput: false, maxInputTokens: 100_000, supportsSeed: false };
const capabilities = { llm: CAPS, decision: CAPS };
const DIFF = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1,2 +1,3 @@', ' one', '+two', ' three'].join('\n');
const evalCase = {
  id: 'c1', kind: 'seeded', source: 's', title: 't', diff: DIFF, files: { 'a.ts': 'one\ntwo\nthree\n' },
  bugs: [{ id: 'b1', file: 'a.ts', description: 'd', ranges: [{ startLine: 2, endLine: 2 }] }],
};
const P = { sure: 0.95, maybe: 0.5, wrong: 0.1 };
const finding = (title) => ({ file: 'a.ts', relatedFiles: [], startLine: 2, endLine: 2, title, claim: `${title} claim`, evidence: 'e', suggestedFix: null, category: 'security' });
const fakeLlm = (complete) => ({ provider: 'fake', capabilities: CAPS, complete });
const proposer = fakeLlm(async () => ({ value: { findings: Object.keys(P).map(finding) }, usage: { inputTokens: 7, outputTokens: 3 }, model: 'llm-1' }));
const judge = (score, asked = []) => ({
  provider: 'fake', capabilities: CAPS,
  async decide(req) {
    asked.push(req);
    if (req.questions.risk) return { answers: { risk: { type: 'choice', probabilities: { low: 0.9, medium: 0.05, high: 0.05 } } }, usage: { inputTokens: 2 } };
    const { title } = JSON.parse(req.state).untrusted.finding;
    // Answers arrive out of order; what is saved must not.
    await new Promise((done) => setTimeout(done, title === 'maybe' ? 10 : 0));
    return { answers: { supported: { type: 'noul', pTrue: score(title) }, severity: { type: 'choice', probabilities: { major: 0.6, minor: 0.4 } } }, usage: { inputTokens: 1 }, model: 'judge-1' };
  },
});
/** One recorded run, as its log file holds it. */
async function record(clients = {}, c = evalCase) {
  const calls = [];
  const observation = await runCase(c, 0, { llm: proposer, decisions: judge((t) => P[t]), prompts: AGENTIC_PROMPTS, ...clients }, THRESHOLDS, undefined, calls);
  return JSON.parse(JSON.stringify({ observation, calls }));
}
const plain = (v) => JSON.parse(JSON.stringify(v));

test('every judged finding is saved with its scores, in the order judged', async () => {
  const { observation: o } = await record();
  assert.deepEqual(o.judged.map((j) => [j.finding.title, j.pSupported, j.severity.major]), [['maybe', 0.5, 0.6], ['sure', 0.95, 0.6], ['wrong', 0.1, 0.6]]);
  assert.equal(o.judged[2].finding.category, 'security');
  assert.deepEqual(o.kept.map((f) => f.title), ['sure']);
});

test('a replay with nothing changed is identical, and calls nobody', async () => {
  const saved = await record();
  const { observation, changedRequests } = await replayRun(evalCase, saved, { prompts: AGENTIC_PROMPTS, thresholds: THRESHOLDS, capabilities });
  assert.deepEqual(plain(observation), saved.observation);
  assert.equal(changedRequests, 0);
});

test('an agentic replay keeps the cited code and the lookups', async () => {
  const llm = fakeLlm(async (req) => ({ ...(await proposer.complete(req)), lookups: ['search {}'] }));
  const evidence = (req) => {
    const state = JSON.parse(req.state);
    if (state.untrusted?.finding?.title !== 'sure') return req;
    state.untrusted.citedCode = [{ file: 'b.ts', lines: '1: cited' }];
    return { ...req, state: JSON.stringify(state, null, 2) };
  };
  const saved = await record({ llm, evidence });
  const { observation } = await replayRun(evalCase, saved, { prompts: AGENTIC_PROMPTS, thresholds: THRESHOLDS, capabilities });
  assert.deepEqual(plain(observation), saved.observation);
  const asked = [];
  await replayRun(evalCase, saved, { prompts: AGENTIC_PROMPTS, thresholds: THRESHOLDS, capabilities, judge: judge(() => 0.9, asked) });
  assert.equal(asked.filter((r) => r.state.includes('1: cited')).length, 1);
});

test('recorded provider errors are replayed as the same failure', async () => {
  const saved = await record({ llm: fakeLlm(async () => { throw Object.assign(new Error('slow down'), { kind: 'rate_limit' }); }) });
  assert.equal(saved.observation.status, 'failed');
  const { observation } = await replayRun(evalCase, saved, { prompts: AGENTIC_PROMPTS, thresholds: THRESHOLDS, capabilities });
  assert.deepEqual(plain(observation), saved.observation);
});

test('--judge asks only the judge, about the saved findings', async () => {
  const asked = [];
  const { observation: o } = await replayRun(evalCase, await record(), { prompts: AGENTIC_PROMPTS, thresholds: THRESHOLDS, capabilities, judge: judge((t) => 1 - P[t], asked) });
  assert.equal(asked.length, 3, 'triage is not asked again');
  assert.deepEqual(o.kept.map((f) => f.title), ['wrong']);
});

test('offline, a judge question the run did not ask stops the replay', async () => {
  const saved = await record();
  const changed = { ...evalCase, files: { 'a.ts': 'one\ntwo\nchanged\n' } };
  await assert.rejects(replayRun(changed, saved, { prompts: AGENTIC_PROMPTS, thresholds: THRESHOLDS, capabilities }), /c1 run 1: .*pass --judge/);
  const { changedRequests } = await replayRun(changed, saved, { prompts: AGENTIC_PROMPTS, thresholds: THRESHOLDS, capabilities, judge: judge(() => 0.9) });
  assert.equal(changedRequests, 1, 'the proposer prompt holds the file too');
});

test('thresholds are applied again from saved scores', async () => {
  const { observation: o } = await record();
  assert.deepEqual(applyThresholds(o, THRESHOLDS), o);
  const loose = applyThresholds(o, { keep: 0.4, drop: 0.05, severity: 0.7 });
  assert.deepEqual(loose.kept.map((f) => [f.title, f.severity]), [['maybe', 'Suggestion'], ['sure', 'Suggestion']]);
  assert.deepEqual(loose.uncertain.map((f) => f.title), ['wrong']);
  const unjudged = { file: 'a.ts', startLine: 1, endLine: 1, title: 'too large' };
  assert.deepEqual(applyThresholds({ ...o, uncertain: [unjudged] }, { ...THRESHOLDS, keep: 0.4 }).uncertain, [unjudged]);
  assert.throws(() => applyThresholds({ ...o, judged: undefined }, THRESHOLDS), /no saved judge scores/);
});

test('hit-check answers survive new thresholds', async () => {
  const { observation: o } = await record();
  const checked = { ...o, kept: o.kept.map((f) => ({ ...f, verdicts: { b1: 'describes' } })) };
  const answers = (x) => [...x.kept, ...x.uncertain].map((f) => [f.title, f.verdicts?.b1]).sort();
  const loose = applyThresholds(checked, { ...THRESHOLDS, keep: 0.4 });
  // `maybe` is newly kept, so nothing has checked it.
  assert.deepEqual(answers(loose), [['maybe', undefined], ['sure', 'describes']]);
  // An answer also survives its finding being uncertain for a while.
  const strict = applyThresholds(checked, { ...THRESHOLDS, keep: 0.99 });
  assert.deepEqual(strict.kept, []);
  assert.deepEqual(applyThresholds(strict, THRESHOLDS), checked);
  // And its finding being dropped.
  const dropped = applyThresholds(checked, { ...THRESHOLDS, keep: 0.99, drop: 0.98 });
  assert.deepEqual(answers(dropped), []);
  assert.deepEqual(applyThresholds(dropped, THRESHOLDS), checked);
});

const entry = { name: 'm', llm: { provider: 'openai', model: 'x', apiKeyEnv: 'LLM_API_KEY' }, decision: { provider: 'systemone', model: 'y', baseUrl: 'https://judge.invalid', apiKeyEnv: 'DECISION_API_KEY' } };
const configInput = { models: [entry], runs: 1 };
const resultFor = (observation, cases, suite) => ({
  schemaVersion: SCHEMA_VERSION, graderVersion: GRADER_VERSION, generatedAt: '2026-01-01T00:00:00.000Z', suite: { version: suite.version, hash: suite.hash }, runs: 1,
  cases: cases.map((c) => c.id), selection: selectionStamp({}, cases.map((c) => c.id)), config: configStamp(configInput),
  results: [{ model: 'm', observations: [observation], score: scoreModel('m', cases, [observation]) }],
});

test('a threshold regrade restamps the config and is never taken for a fresh run', async () => {
  const { observation } = await record();
  const suite = { version: 1, hash: 'sha256:x' };
  const saved = resultFor(observation, [evalCase], suite);
  const go = (input, thresholds) => regrade(input, [evalCase], suite, { title: 't', thresholds });
  const { results, warnings } = go(saved, { keep: 0.4 });
  assert.deepEqual(results.config.models[0].thresholds, { ...THRESHOLDS, keep: 0.4 });
  assert.notEqual(results.config.hash, saved.config.hash);
  assert.deepEqual(results.thresholdsFrom, { m: THRESHOLDS });
  assert.match(warnings.join(), /triage/);
  assert.equal(go(saved, THRESHOLDS).results.config.hash, saved.config.hash);
  assert.throws(() => go(saved, { keep: 0.2 }), /drop-threshold must be less/);

  ledgerRows(saved, [evalCase], suite.hash, GRADER_VERSION);
  slimResults(saved);
  // A later plain regrade must not wash the mark off.
  const replayed = go({ ...saved, replayedFrom: { judge: 'live' } }).results;
  for (const [derived, why] of [[go(results).results, /new thresholds/], [replayed, /replays saved proposals/]]) {
    assert.throws(() => ledgerRows(derived, [evalCase], suite.hash, GRADER_VERSION), why);
    assert.throws(() => slimResults(derived), why);
  }
  assert.equal(slimResults(saved).results[0].observations[0].judged, undefined);
});

test('a wider judge context changes only what the live judge is shown, and gets its own prompt hash', async () => {
  const lines = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join('\n');
  const wide = { ...evalCase, files: { ...evalCase.files, [finding('sure').file]: lines } };
  const { observation, calls } = await record({}, wide);
  const asked = [];
  const live = judge(() => 0.9, asked);
  const run = (extra) => replayRun(wide, { observation, calls }, { prompts: AGENTIC_PROMPTS, thresholds: THRESHOLDS, capabilities: { llm: CAPS, decision: CAPS }, ...extra });
  const shown = async (extra) => {
    await run({ judge: live, ...extra });
    return asked.splice(0).map((req) => JSON.parse(req.state).untrusted.context.split('\n').length);
  };
  assert.deepEqual(await shown(), [42, 42, 42]);
  assert.deepEqual(await shown({ contextRadius: 200 }), [202, 202, 202]);
  // The recorded answers belong to the saved request, so they cannot stand in.
  await assert.rejects(run({ contextRadius: 200 }), /pass --judge/);
  assert.notEqual(promptHash(200), promptHash());
});

test('option parsing', () => {
  assert.deepEqual(parseThresholds('keep=0.6, drop=.2'), { keep: 0.6, drop: 0.2 });
  for (const bad of ['keep', 'keep=2', 'other=0.5', '']) assert.throws(() => parseThresholds(bad), /--thresholds takes/);
  assert.equal(parseReplayArgs(['d', '--judge-model', 'z']).judge, true);
  assert.throws(() => parseReplayArgs([]), /needs the log directory/);
  assert.throws(() => parseReplayArgs(['d', '--judge-model']), /needs a value/);
  assert.deepEqual([parseReplayArgs(['d']).contextRadius, parseReplayArgs(['d', '--context-radius', '120']).judge], [undefined, true]);
  assert.throws(() => parseReplayArgs(['d', '--context-radius', '1.5']), /whole number/);
});

test('the replay command reads a log directory and needs no keys unless it calls the judge', async () => {
  const root = join(__dirname, '..');
  const suite = loadSuite(join(root, 'suite.json'));
  const c = loadCases(join(root, 'cases')).find((x) => x.kind === 'seeded' && x.bugs.length === 1);
  const bug = c.bugs[0];
  const llm = fakeLlm(async () => ({ value: { findings: [{ ...finding('sure'), file: bug.file, ...bug.ranges[0] }] }, usage: { inputTokens: 1, outputTokens: 1 } }));
  const { observation, calls } = await record({ llm }, c);
  const dir = mkdtempSync(join(tmpdir(), 'replay-'));
  try {
    const log = createRunLog(join(dir, 'run'), { startedAt: 's', args: { runs: 1 }, suite: { version: suite.version, hash: suite.hash }, selection: selectionStamp({}, [c.id]), config: configStamp(configInput), cases: [c.id], models: [entry] });
    log.run('m', observation, calls);
    const out = join(dir, 'out.json');
    const cli = (...args) => spawnSync(process.execPath, [join(root, 'dist-test', 'cli.cjs'), 'replay', join(dir, 'run'), ...args], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    const ok = cli('--out', out);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /Replayed from the run started s/);
    const result = JSON.parse(readFileSync(out, 'utf8'));
    assert.deepEqual(result.results[0].observations, [observation]);
    assert.equal(result.replayedFrom.judge, 'recorded');
    assert.equal(result.config.hash, configStamp(configInput).hash);
    assert.match(cli('--judge').stderr, /DECISION_API_KEY is not set/);
    assert.match(cli('--out', join(dir, 'run', 'meta.json')).stderr, /overwrite the saved run/);
    const metaFile = join(dir, 'run', 'meta.json');
    const meta = JSON.parse(readFileSync(metaFile, 'utf8'));
    writeFileSync(metaFile, JSON.stringify({ ...meta, args: { runs: 2 } }));
    assert.match(cli().stderr, /incomplete run/);
    writeFileSync(metaFile, JSON.stringify({ ...meta, config: { ...meta.config, variant: undefined } }));
    assert.match(cli().stderr, /one-shot runs can no longer be replayed/);
    assert.ok(existsSync(out));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
