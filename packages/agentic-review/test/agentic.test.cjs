'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, writeFileSync, rmSync, symlinkSync, mkdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const a = require('../dist-test/index.cjs');
const { parseUnifiedDiff } = require('../../review-contract/dist/index.cjs');

function repo(t, opts) {
  const root = mkdtempSync(join(tmpdir(), 'agentic-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'a.js'), 'old needle\n');
  writeFileSync(join(root, 'b.js'), 'one\nneedle two\nthree\n');
  writeFileSync(join(root, 'dist', 'main.js'), 'needle\n');
  symlinkSync('/etc/passwd', join(root, 'link'));
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-qm', 'base');
  writeFileSync(join(root, 'untracked.js'), 'needle\n');
  writeFileSync(join(root, 'b.js'), 'edited after the commit\n');
  return a.repoView(root, git('rev-parse', 'HEAD'), { hidden: (p) => p.startsWith('dist/'), ...opts });
}

test('a repo view reads the commit, not the working tree', (t) => {
  const view = repo(t);
  assert.deepStrictEqual(view.search('needle'), ['a.js:1:old needle', 'b.js:2:needle two']);
  assert.deepStrictEqual(view.search('nothing here'), []);
  assert.deepStrictEqual(view.search('--help'), []);
  assert.strictEqual(view.read('dist/main.js'), null);
  assert.strictEqual(view.read('untracked.js'), null);
  assert.strictEqual(view.read('../outside'), null);
  assert.deepStrictEqual(view.read('link'), ['/etc/passwd']);
  assert.strictEqual(a.readTool(view, 'b.js', 2), '2: needle two\n3: three\n4: ');
});

test('overlay and deleted files replace the commit', (t) => {
  const view = repo(t, { overlay: new Map([['a.js', 'new needle\n']]), deleted: new Set(['b.js']) });
  assert.deepStrictEqual(view.search('needle'), ['a.js:1:new needle']);
  assert.strictEqual(view.read('b.js'), null);
});

test('cited lines are read from the repo and reach only their own finding', (t) => {
  const view = repo(t);
  const cited = a.citedCode(view, [{ file: 'b.js', startLine: 2, endLine: 2 }, { file: 'nope.js', startLine: 1, endLine: 1 }]);
  assert.deepStrictEqual(cited, [{ file: 'b.js', lines: '2: needle two' }]);
  const map = new Map([[a.citeKey('a.js', 'T'), cited]]);
  const req = (title) => ({ state: JSON.stringify({ untrusted: { finding: { file: 'a.js', title } } }), questions: {} });
  assert.deepStrictEqual(JSON.parse(a.withCitedCode(req('T'), map).state).untrusted.citedCode, cited);
  assert.strictEqual(a.withCitedCode(req('other'), map).state, req('other').state);
  assert.strictEqual(a.withCitedCode(req('T'), map, 1).state, req('T').state);
  assert.strictEqual(a.withCitedCode({ state: 'triage text', questions: {} }, map).state, 'triage text');
});

/** An OpenAI Responses server that answers each request with the next tool call, or several. */
async function server(t, replies) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen.push({ auth: req.headers.authorization, body: JSON.parse(body) });
      const reply = replies(seen.length);
      if (reply.status) {
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: reply.message } }));
      }
      if (reply.failed) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const event of [{ type: 'response.created', response: { id: 'r' } }, { type: 'response.failed', response: { id: 'r', status: 'failed', error: reply.failed } }]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        return res.end();
      }
      const items = [reply].flat().map((r, i) => r.thinking ? { type: 'reasoning', id: `rs_${seen.length}_${i}`, summary: [], encrypted_content: r.thinking } : ({ type: 'function_call', id: `fc_${seen.length}_${i}`, call_id: `call_${seen.length}_${i}`, name: r.name, arguments: JSON.stringify(r.args), status: 'completed' }));
      const input = [reply].flat()[0].input ?? 100;
      const usage = { input_tokens: input, output_tokens: 10, total_tokens: input + 10, input_tokens_details: { cached_tokens: 40 }, output_tokens_details: { reasoning_tokens: 2 } };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of [
        { type: 'response.created', response: { id: `r_${seen.length}` } },
        ...items.flatMap((item, i) => [
          { type: 'response.output_item.added', output_index: i, item: item.type === 'reasoning' ? item : { ...item, arguments: '' } },
          ...(item.type === 'reasoning' ? [] : [{ type: 'response.function_call_arguments.done', output_index: i, item_id: item.id, arguments: item.arguments }]),
          { type: 'response.output_item.done', output_index: i, item },
        ]),
        [reply].flat().some((r) => r.cut)
          ? { type: 'response.incomplete', response: { id: `r_${seen.length}`, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: items, usage } }
          : { type: 'response.completed', response: { id: `r_${seen.length}`, status: 'completed', output: items, usage } },
      ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  return { seen, baseUrl: `http://127.0.0.1:${srv.address().port}/v1` };
}

const finding = { file: 'a.js', relatedFiles: [], startLine: 1, endLine: 1, title: 'T', claim: 'c', evidence: 'e', suggestedFix: null, category: 'correctness', cites: [{ file: 'b.js', startLine: 2, endLine: 2 }] };
const base = { provider: 'openai', capabilities: { maxInputTokens: 100000 } };
const config = (baseUrl) => ({ apiKey: 'sk-secret-key', model: 'm', baseUrl, timeoutMs: 10000, resendDelayMs: 1 });

test('the agent looks up, reports, and the judge request gets the cited lines', async (t) => {
  const { seen, baseUrl } = await server(t, (n) => (n === 1 ? { name: 'search', args: { text: 'needle' } } : { name: 'report_findings', args: { findings: [finding] } }));
  const { llm, evidence, prompts } = a.agenticClients(base, config(baseUrl), repo(t));
  assert.strictEqual(prompts, a.AGENTIC_PROMPTS);
  const res = await llm.complete({ system: 'S', prompt: 'P', jsonSchema: {} });
  const { cites, ...reported } = finding;
  assert.deepStrictEqual(res.value, { findings: [reported] });
  assert.deepStrictEqual(res.lookups, ['search {"text":"needle"}']);
  assert.ok(res.turns >= 1);
  assert.deepStrictEqual(res.usage, { inputTokens: 200, outputTokens: 20, cachedInputTokens: 80, reasoningTokens: 4 });
  assert.strictEqual(seen[0].auth, 'Bearer sk-secret-key');
  assert.strictEqual(seen[0].body.reasoning, undefined);
  assert.match(JSON.stringify(seen[1].body.input), /b\.js:2:needle two/);
  const judged = evidence({ state: JSON.stringify({ untrusted: { finding: { file: 'a.js', title: 'T' } } }), questions: {} });
  assert.deepStrictEqual(JSON.parse(judged.state).untrusted.citedCode, [{ file: 'b.js', lines: '2: needle two' }]);
  assert.deepStrictEqual(cites, finding.cites);
});

test('the transcript holds every turn, lookup result and token count', async (t) => {
  const { seen, baseUrl } = await server(t, (n) => (n === 1 ? { name: 'search', args: { text: 'needle' } } : { name: 'report_findings', args: { findings: [finding] } }));
  const { llm } = a.agenticClients(base, config(baseUrl), repo(t));
  const { transcript } = await llm.complete({ system: 'S', prompt: 'P', jsonSchema: {} });
  assert.deepStrictEqual(transcript.tools.map((x) => x.name).sort(), seen[0].body.tools.map((x) => x.name).sort());
  assert.deepStrictEqual(transcript.messages.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'assistant', 'tool']);
  const [system, user, first, result, last] = transcript.messages;
  assert.strictEqual(system.text, 'S');
  assert.strictEqual(user.text, 'P');
  assert.deepStrictEqual(first.usage, { inputTokens: 100, outputTokens: 10, cachedInputTokens: 40, reasoningTokens: 2 });
  assert.deepStrictEqual([first.toolCalls[0].name, first.toolCalls[0].arguments], ['search', { text: 'needle' }]);
  assert.strictEqual(result.id, first.toolCalls[0].id);
  assert.match(result.text, /b\.js:2:needle two/);
  assert.deepStrictEqual(last.toolCalls[0].arguments, { findings: [finding] });
});

test('a report without relatedFiles is taken as it is; any other gap is sent back', async (t) => {
  const { relatedFiles, ...unrelated } = finding;
  const { cites, ...uncited } = finding;
  const run = async (first) => {
    const { seen, baseUrl } = await server(t, (n) => ({ name: 'report_findings', args: { findings: n === 1 ? first : [finding] } }));
    const { value } = await a.agenticClients(base, config(baseUrl), repo(t)).llm.complete({ system: 'S', prompt: 'P', jsonSchema: {} });
    return { requests: seen.length, related: value.findings.map((f) => f.relatedFiles) };
  };
  assert.deepStrictEqual(await run([unrelated, { ...finding, relatedFiles: ['b.js'] }]), { requests: 1, related: [relatedFiles, ['b.js']] });
  for (const bad of [[uncited], ['text'], [null], 'text']) assert.strictEqual((await run(bad)).requests, 2, JSON.stringify(bad));
  assert.ok(cites.length);
});

test('lookups and turns are capped, and an agent that never reports fails', async (t) => {
  const { seen, baseUrl } = await server(t, () => ({ name: 'search', args: { text: 'needle' } }));
  const { llm } = a.agenticClients(base, config(baseUrl), repo(t));
  const err = await llm.complete({ system: 'S', prompt: 'P', jsonSchema: {} }).then(() => null, (e) => e);
  assert.match(err.message, /without findings/);
  assert.strictEqual(err.transcript.messages.filter((m) => m.role === 'assistant').length, a.turnsFor(a.MIN_ROUNDS));
  // An error printed in a workflow log must not print repository code.
  assert.ok(!require('node:util').inspect(err).includes('needle two'));
  assert.strictEqual(seen.length, a.turnsFor(a.MIN_ROUNDS));
  assert.match(JSON.stringify(seen.at(-1).body.input), /Lookup limit reached/);
});

test('a reply stopped while thinking keeps its thinking and is asked for the report', async (t) => {
  const report = { name: 'report_findings', args: { findings: [finding] } };
  const run = async (replies, maxTokens) => {
    const { seen, baseUrl } = await server(t, (n) => replies[Math.min(n, replies.length) - 1]);
    const { llm } = a.agenticClients(base, config(baseUrl), repo(t));
    const res = await llm.complete({ system: 'S', prompt: 'P', jsonSchema: {}, maxTokens }).catch((error) => ({ error }));
    return { seen, res, asked: JSON.stringify(seen.at(-1).body.input) };
  };
  const cut = { thinking: 'ENCRYPTED-1', cut: true };
  const one = await run([cut, report], 64000);
  assert.strictEqual(one.res.value.findings.length, 1);
  assert.deepStrictEqual(one.seen.map((s) => s.body.max_output_tokens), [a.REPLY_TOKENS, a.REPLY_TOKENS]);
  assert.match(one.asked, /ENCRYPTED-1/);
  assert.match(one.asked, /defects you had already established[^"]*empty list/);

  // A review that reports only at the last ask is not lost.
  const late = await run([...Array(a.MAX_ASKS).fill(cut), report]);
  assert.deepStrictEqual([late.seen.length, late.res.value.findings.length], [a.MAX_ASKS + 1, 1]);

  // A report cut in the middle is not used; pi asks for it again.
  const partial = await run([{ ...report, cut: true }, { name: 'report_findings', args: { findings: [] } }]);
  assert.deepStrictEqual([partial.seen.length, partial.res.value.findings], [2, []]);

  for (const always of [cut, { ...report, cut: true }]) {
    const never = await run([always]);
    assert.match(never.res.error.message, /without findings/);
    assert.strictEqual(never.seen.length, a.MAX_ASKS + 1);
  }
  assert.strictEqual((await run([report], 5000)).seen[0].body.max_output_tokens, 5000);
});

test('a reply the provider fails is sent again, with the lookups already made', async (t) => {
  const search = { name: 'search', args: { text: 'needle' } };
  const report = { name: 'report_findings', args: { findings: [finding] } };
  const outage = { failed: { code: 'model_backend_unavailable', message: 'The model is temporarily unavailable. Please try again later.' } };
  const run = async (replies) => {
    const { seen, baseUrl } = await server(t, (n) => replies[Math.min(n, replies.length) - 1]);
    const res = await a.agenticClients(base, config(baseUrl), repo(t)).llm.complete({ system: 'S', prompt: 'P', jsonSchema: {} }).catch((error) => ({ error }));
    return { seen, res };
  };
  const { seen, res } = await run([search, outage, outage, report]);
  assert.strictEqual(res.value.findings.length, 1);
  assert.deepStrictEqual([res.resends, res.turns, res.lookups.length, seen.length], [2, 2, 1, 4]);
  assert.deepStrictEqual(seen[3].body.input, seen[1].body.input);

  const down = await run([search, outage]);
  assert.match(down.res.error.message, /temporarily unavailable/);
  assert.strictEqual(down.seen.length, 2 + a.MAX_RESENDS);

  for (const failed of [{ code: 'insufficient_quota', message: 'quota exceeded' }, { code: 'model_backend_timeout', message: 'The model did not respond in time.' }]) {
    const once = await run([{ failed }]);
    assert.ok(once.res.error);
    assert.strictEqual(once.seen.length, 1);
  }
});

test('a round holds several lookups, and its last result says how many rounds are used', async (t) => {
  const search = { name: 'search', args: { text: 'needle' } };
  const { baseUrl } = await server(t, (n) => (n <= a.MIN_ROUNDS + 1 ? Array(n === 1 ? a.ROUND_LOOKUPS + 1 : 2).fill(search) : { name: 'report_findings', args: { findings: [] } }));
  const { llm } = a.agenticClients(base, config(baseUrl), repo(t));
  const { transcript, lookups } = await llm.complete({ system: 'S', prompt: 'P', jsonSchema: {} });
  assert.strictEqual(lookups.length, a.ROUND_LOOKUPS + 2 * (a.MIN_ROUNDS - 1));
  const results = transcript.messages.filter((m) => m.role === 'tool').map((m) => m.text);
  const first = results.slice(0, a.ROUND_LOOKUPS + 1);
  assert.ok(first.slice(0, -1).every((r) => r.includes('needle two') && !r.includes('[Round')));
  assert.match(first.at(-1), /^Not run: a round holds 6 lookups\.\n\n\[Round 1 of 3 used\.\]$/);
  assert.deepStrictEqual(results.filter((r) => /\n\[(Round|That)/.test(r)).map((r) => r.split('\n').at(-1)), ['[Round 1 of 3 used.]', '[Round 2 of 3 used.]', '[That was your last round, and lookups no longer work. Call report_findings now.]']);
  assert.deepStrictEqual(results.slice(-3, -1), Array(2).fill('Lookup limit reached. Call report_findings now.'));
});

test('a provider error is raised with the key redacted', async (t) => {
  const { baseUrl } = await server(t, () => ({ status: 401, message: 'bad key sk-secret-key' }));
  const { llm } = a.agenticClients(base, config(baseUrl), repo(t));
  const err = await llm.complete({ system: 'S', prompt: 'P', jsonSchema: {} }).then(() => null, (e) => e);
  assert.ok(err);
  assert.ok(!`${err.message} ${err.cause}`.includes('sk-secret-key'), err.message);
  const saved = JSON.stringify(err.transcript);
  assert.match(saved, /REDACTED/);
  assert.ok(!saved.includes('sk-secret-key'));
});

test('the agentic prompt offers lookups and never says there are none', () => {
  const prompt = a.AGENTIC_PROMPTS.system({});
  assert.ok(!prompt.includes('You cannot look anything up'));
  assert.ok(prompt.includes('search and read_file'));
  assert.deepStrictEqual(Object.keys(a.AGENT_FINDINGS_SCHEMA.properties.findings.items.properties).at(-1), 'cites');
});

test('files are cut to the lines around each change, with the gaps marked', () => {
  const text = `${Array.from({ length: 10 }, (_, i) => `l${i + 1}`).join('\n')}\n`;
  assert.strictEqual(a.windowText(text, [2, 9], 1), 'l1\nl2\nl3\n[lines 4-7 not shown]\nl8\nl9\nl10');
  assert.strictEqual(a.windowText(text, [5], 1), '[lines 1-3 not shown]\nl4\nl5\nl6\n[lines 7-10 not shown]');
  assert.strictEqual(a.windowText(text, [5], 5), text);
});

test('only the agent gets windows, and files outside the diff stay whole', () => {
  const long = Array.from({ length: 500 }, (_, i) => `row${i + 1};`).join('\n');
  const diff = 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -300 +300 @@\n-old\n+row300;\n';
  const ctx = { diff, diffTruncated: false, files: [{ path: 'a.js', text: long }, { path: 'b.js', text: long }], notes: [] };
  const prompt = a.AGENTIC_PROMPTS.task(ctx, { taskPrompt: 'T', repoInstructions: [], triage: { depth: 'detailed', line: '', reasons: [] } });
  const [, shown] = prompt.match(/<untrusted_file:a\.js>\n([\s\S]*?)\n<\/untrusted_file:a\.js>/);
  assert.strictEqual(shown, ['[lines 1-199 not shown]', ...long.split('\n').slice(199, 400), '[lines 401-500 not shown]'].join('\n'));
  assert.ok(prompt.includes(`<untrusted_file:b.js>\n${long}\n</untrusted_file:b.js>`));
  assert.strictEqual(ctx.files[0].text, long);
});

const fileDiff = (path, lines) => `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}\n`).join('')}`;
const numbered = (n, word = 'row') => Array.from({ length: n }, (_, i) => `${word} ${i + 1}`);
/** A change whose prompt holds only the diffs in `shown`. */
function changeOf(diffs, shown) {
  const files = parseUnifiedDiff(Object.values(diffs).join(''));
  const shownDiff = shown.map((p) => diffs[p]).join('');
  const covered = files.map(({ path, status }) => {
    const added = diffs[path].split('\n').filter((l) => /^\+(?!\+\+ )/.test(l)).length;
    return { path, status, added, removed: 0, shown: shown.includes(path) ? 'all' : 'none', shownLines: shown.includes(path) ? added : 0 };
  });
  return { files, shownDiff, coverage: { files: covered, generated: 0, changedLines: 0, shownLines: 0 } };
}

test('read_diff pages through a long diff, takes several files, and records what was shown', () => {
  const diffs = { 'big.js': fileDiff('big.js', numbered(700)), 'c.js': fileDiff('c.js', ['one', 'two']), 'data.json': fileDiff('data.json', ['x'.repeat(5000)]), 'shown.js': fileDiff('shown.js', ['s']) };
  const reader = new a.DiffReader(changeOf(diffs, ['shown.js']));
  assert.deepStrictEqual(reader.unread().map((f) => [f.path, f.lines]), [['big.js', 700], ['c.js', 2], ['data.json', 1]]);
  assert.deepStrictEqual(reader.opened(), []);

  const small = reader.read(['c.js', 'nope.js', 'data.json']);
  assert.match(small, /^diff --git a\/c\.js b\/c\.js\n[\s\S]*\n {4}1 \+one\n {4}2 \+two\n/);
  assert.match(small, /nope\.js: \(not a file under review in this change\)/);
  assert.match(small, /x{400} \[line cut\]$/);
  assert.ok(small.length < 1500);

  const first = reader.read(['big.js', 'c.js']);
  assert.match(first, /\[Lines 1-600 of 705 of the diff of big\.js\. Call read_diff with from: 601 for more\.\]\n\[Not shown, no room left in this call: c\.js\]$/);
  assert.deepStrictEqual(reader.unread(), [{ path: 'big.js', lines: 105 }]);
  assert.deepStrictEqual(reader.opened().map((f) => [f.path, f.shownLines, f.whole]), [['big.js', 595, false], ['c.js', 2, true], ['data.json', 0, false]]);
  assert.match(reader.read(['big.js'], 601), /\+row 700$/);
  assert.deepStrictEqual(reader.unread(), []);
  assert.strictEqual(reader.opened()[0].whole, true);
  assert.match(reader.read(['big.js'], 9999), /its diff has 705 lines/);
});

test('a small change gets the same tools and rounds as before; a cut one gets more', async (t) => {
  const names = async (change) => {
    const { seen, baseUrl } = await server(t, () => ({ name: 'report_findings', args: { findings: [] } }));
    await a.agenticClients(base, config(baseUrl), repo(t)).llm.complete({ system: 'S', prompt: 'P', jsonSchema: {}, change });
    return seen[0].body.tools.map((x) => x.name).sort();
  };
  const diffs = { 'a.js': fileDiff('a.js', ['a']), 'b.js': fileDiff('b.js', ['b']) };
  assert.deepStrictEqual(await names(changeOf(diffs, ['a.js', 'b.js'])), ['read_file', 'report_findings', 'search']);
  assert.deepStrictEqual(await names(changeOf(diffs, ['a.js'])), ['report_findings', ...a.LOOKUP_TOOLS].sort());
  assert.deepStrictEqual([0, 999, 1000, 4500, 1e6].map((changedLines) => a.roundsFor({ changedLines })), [3, 3, 4, 7, a.MAX_ROUNDS]);

  const whole = a.AGENTIC_PROMPTS.system({ coverage: changeOf(diffs, ['a.js', 'b.js']).coverage });
  assert.strictEqual(whole, a.AGENTIC_PROMPTS.system({}));
  assert.ok(!whole.includes('read_diff'));
  const cut = { ...changeOf(diffs, ['a.js']).coverage, changedLines: 4500 };
  assert.match(a.AGENTIC_PROMPTS.system({ coverage: cut }), /You have 7 rounds of lookups[\s\S]*read_diff/);
  const ctx = { diff: diffs['a.js'], diffTruncated: true, files: [{ path: 'a.js', text: 'FILE TEXT' }], notes: [], coverage: cut };
  const prompt = a.AGENTIC_PROMPTS.task(ctx, { taskPrompt: 'T', repoInstructions: [], triage: { depth: 'detailed', line: '', reasons: [] } });
  assert.ok(!prompt.includes('FILE TEXT'));
  assert.match(prompt, /b\.js \(added\) \+1 -0 \[diff not shown\]/);
});

test('an early report is kept and sent back once with the files not read', async (t) => {
  const diffs = { 'a.js': fileDiff('a.js', ['a']), 'b.js': fileDiff('b.js', ['b']), 'data.json': fileDiff('data.json', numbered(9)) };
  const report = (...titles) => ({ name: 'report_findings', args: { findings: titles.map((title) => ({ ...finding, title })) } });
  const run = async (replies) => {
    const { seen, baseUrl } = await server(t, (n) => replies[Math.min(n, replies.length) - 1]);
    const res = await a.agenticClients(base, config(baseUrl), repo(t)).llm.complete({ system: 'S', prompt: 'P', jsonSchema: {}, change: changeOf(diffs, ['a.js']) });
    return { titles: res.value.findings.map((f) => f.title), read: res.read.map((r) => r.path), turns: seen.length, last: JSON.stringify(seen.at(-1).body.input) };
  };
  const more = await run([report('one'), { name: 'read_diff', args: { paths: ['b.js'] } }, report('two')]);
  assert.deepStrictEqual([more.titles, more.read, more.turns], [['one', 'two'], ['b.js'], 3]);
  assert.match(more.last, /have not been shown:\\ndata\.json \(9 lines\)\\nb\.js \(1 lines\)/);
  // It may decide the rest is not worth reading.
  assert.deepStrictEqual((await run([report('one'), report()])).titles, ['one']);
  // A provider that fails afterwards does not lose the first report, but what was read since was never judged.
  const failed = await run([report('one'), { name: 'read_diff', args: { paths: ['b.js'] } }, { status: 400, message: 'bad' }]);
  assert.deepStrictEqual([failed.titles, failed.read], [['one'], []]);
  assert.deepStrictEqual((await run([report('one'), { status: 400, message: 'bad' }])).titles, ['one']);
  const all = await run([{ name: 'read_diff', args: { paths: ['b.js', 'data.json'] } }, report('one')]);
  assert.strictEqual(all.turns, 2);
});

test('lookups end when the conversation is too long', async (t) => {
  const diffs = { 'a.js': fileDiff('a.js', ['a']), 'b.js': fileDiff('b.js', ['b']) };
  const { baseUrl } = await server(t, (n) => (n <= 2 ? { name: 'search', args: { text: 'needle' }, input: a.LOOKUP_TOKENS } : { name: 'report_findings', args: { findings: [] }, input: a.LOOKUP_TOKENS }));
  const { transcript, lookups } = await a.agenticClients(base, config(baseUrl), repo(t)).llm.complete({ system: 'S', prompt: 'P', jsonSchema: {}, change: changeOf(diffs, ['a.js']) });
  assert.strictEqual(lookups.length, 0);
  assert.match(transcript.messages.find((m) => m.role === 'tool').text, /Lookup limit reached/);
  assert.strictEqual(transcript.messages.at(-1).text, 'Recorded.');
});

test('list_files folds a long list, and file_history reads commits at the reviewed one', (t) => {
  const view = repo(t, { overlay: new Map([['src/new.js', 'x']]), deleted: new Set(['b.js']) });
  assert.strictEqual(a.listTool(view), 'a.js\nlink\nsrc/new.js');
  assert.strictEqual(a.listTool(view, 'src/'), 'src/new.js');
  for (const root of ['.', '/', './']) assert.strictEqual(a.listTool(view, root), a.listTool(view));
  assert.strictEqual(a.listTool(view, './src//'), 'src/new.js');
  assert.strictEqual(a.listTool(view, 'none'), '(no files there)');
  const many = { list: () => ['lib/z.js', ...Array.from({ length: 200 }, (_, i) => `lib/${i % 2 ? 'x' : 'y'}/f${i}.js`)] };
  assert.strictEqual(a.listTool(many, 'lib'), 'lib/z.js\nlib/y/ (100 files)\nlib/x/ (100 files)');
  assert.match(a.historyTool(view, 'a.js'), /^[0-9a-f]+ \d{4}-\d\d-\d\d base$/);
  assert.strictEqual(a.historyTool(view, 'dist/main.js'), '(no commits found)');
  assert.strictEqual(a.historyTool(view, ''), '(no commits found)');
});

test('hidden files stay hidden under any spelling, and a directory has no history', (t) => {
  const view = repo(t);
  const real = view.read('a.js');
  assert.deepStrictEqual(view.read('./a.js'), real);
  for (const path of ['dist/main.js', './dist/main.js', 'dist//main.js', 'x/../dist/main.js', './x/../dist/main.js', '../a.js', '']) {
    assert.strictEqual(view.read(path), null, path);
    assert.deepStrictEqual(view.history(path), [], path);
  }
  for (const dir of ['.', '/', 'dist', './dist/']) assert.deepStrictEqual(view.history(dir), [], dir);
  assert.strictEqual(view.history('./a.js').length, 1);
});

test('a long line counts as shown when the prompt had it in full', () => {
  const diffs = { 'd.js': fileDiff('d.js', ['x'.repeat(5000), 'two', 'three']) };
  const change = { ...changeOf(diffs, []), shownDiff: diffs['d.js'].split('\n').slice(0, 7).join('\n') + '\n' };
  const reader = new a.DiffReader(change);
  reader.read(['d.js'], 7);
  assert.deepStrictEqual(reader.opened(), [{ path: 'd.js', shownLines: 3, whole: true }]);
});

test('a report that is asked for twice gets more room', async (t) => {
  const cut = { thinking: 'ENCRYPTED', cut: true };
  const { seen, baseUrl } = await server(t, (n) => (n <= 2 ? cut : { name: 'report_findings', args: { findings: [] } }));
  await a.agenticClients(base, config(baseUrl), repo(t)).llm.complete({ system: 'S', prompt: 'P', jsonSchema: {} });
  assert.deepStrictEqual(seen.map((s) => s.body.max_output_tokens), [a.REPLY_TOKENS, a.REPLY_TOKENS, a.REPLY_TOKENS * a.LATE_ASK_ROOM]);
});
