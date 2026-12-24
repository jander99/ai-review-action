// Every partial-fix state of every case must be a sound review input.
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { extname, join } = require('node:path');
const ts = require('typescript');
const { Language, Parser } = require('web-tree-sitter');
const { buildSnapshot, loadCases } = require('../dist-test/index.cjs');
const { parseUnifiedDiff } = require('../../review-contract/dist/index.cjs');

const cases = loadCases(join(__dirname, '..', 'cases')).filter((c) => c.fixes);

const subsets = (ids) => ids.reduce((all, id) => all.concat(all.map((s) => [...s, id])), [[]]);

const libs = new Map();
const OPTIONS = { noResolve: true, noEmit: true, strict: false, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, types: ['node'] };

/** Syntax errors and undeclared or redeclared names in one file on its own. */
function problems(text) {
  const host = ts.createCompilerHost(OPTIONS);
  const original = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, ...rest) => {
    if (name === '/virtual/case.ts') return ts.createSourceFile(name, text, version);
    if (!libs.has(name)) libs.set(name, original(name, version, ...rest));
    return libs.get(name);
  };
  const program = ts.createProgram(['/virtual/case.ts'], OPTIONS, host);
  const file = program.getSourceFile('/virtual/case.ts');
  const names = new Set([2304, 2448, 2451, 2454, 2552]);
  return [
    ...program.getSyntacticDiagnostics(file),
    ...program.getSemanticDiagnostics(file).filter((d) => names.has(d.code)),
  ].map((d) => `${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
}

/**
 * Syntax checkers for languages other than TypeScript, by extension. Each
 * returns the problems found in `text` (position-free, so two versions of a
 * file compare), or null when the tool is not installed. A case from another
 * repository must have a checker for every file it carries (the guard test
 * below), so a new language cannot skip the check.
 *
 * Go, Python, Rust, C, Ruby and PHP use the language's own tool, which CI has;
 * Java, C# and Kotlin use tree-sitter grammars, so they need no toolchain.
 * C reports errors for headers the case does not carry, so a case is judged
 * by the problems its edit adds, not by their total.
 */
const strip = (line) => line.replace(/^[^:\n]*?:\d+(:\d+)?:?\s*/, '').replace(/ on line \d+/, '').trim();
const tool = (cmd, args, keep = () => true) => (text) => {
  const r = spawnSync(cmd, args, { input: text, encoding: 'utf8' });
  if (r.error) return null;
  return r.status === 0 ? [] : `${r.stderr}\n${r.stdout}`.split('\n').filter((l) => l.trim() && keep(l)).map(strip);
};
const grammars = new Map();
const treeSitter = (wasm) => async (text) => {
  if (!grammars.has(wasm)) {
    grammars.set(wasm, (async () => {
      await Parser.init();
      const parser = new Parser();
      parser.setLanguage(await Language.load(require.resolve(wasm)));
      return parser;
    })());
  }
  const found = [];
  const walk = (n) => {
    if (n.type === 'ERROR' || n.isMissing) found.push(`${n.isMissing ? 'missing ' : ''}${n.type} in ${n.parent?.type}: ${n.text.slice(0, 40)}`);
    for (const child of n.children) walk(child);
  };
  walk((await grammars.get(wasm)).parse(text).rootNode);
  return found;
};
const CHECKERS = {
  '.ts': (text) => problems(text),
  '.go': tool('gofmt', ['-e']),
  '.py': tool('python3', ['-I', '-c', 'import ast,sys; ast.parse(sys.stdin.read())']),
  '.rs': tool('rustfmt', ['--emit', 'stdout', '--edition', '2021'], (l) => /^error/.test(l)),
  '.c': tool('gcc', ['-fsyntax-only', '-x', 'c', '-'], (l) => /: error:/.test(l)),
  '.rb': tool('ruby', ['-c']),
  '.php': tool('php', ['-l']),
  '.java': treeSitter('tree-sitter-java/tree-sitter-java.wasm'),
  '.cs': treeSitter('tree-sitter-c-sharp/tree-sitter-c_sharp.wasm'),
  '.kt': treeSitter('@tree-sitter-grammars/tree-sitter-kotlin/tree-sitter-kotlin.wasm'),
};

async function check(path, text) {
  const checker = CHECKERS[extname(path)];
  if (!checker) return [];
  const found = await checker(text);
  if (found === null) {
    // CI has every toolchain; a developer machine may lack one.
    if (process.env.CI) throw new Error(`no syntax checker installed for ${extname(path)} files`);
    return [];
  }
  return found;
}

/** Problems in `after` that `before` does not have, counting repeats. */
function added(before, after) {
  const left = new Map();
  for (const p of before) left.set(p, (left.get(p) ?? 0) + 1);
  return after.filter((p) => {
    const n = left.get(p) ?? 0;
    left.set(p, n - 1);
    return n <= 0;
  });
}

/** The file as it was before the case's one hunk: the diff's old side put back over the new. */
function revert(c, path) {
  const lines = c.files[path].split('\n');
  const hunks = [];
  let cur = null;
  for (const line of c.diff.split('\n')) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (h) { cur = { start: Number(h[1]), count: h[2] === undefined ? 1 : Number(h[2]), old: [] }; hunks.push(cur); continue; }
    if (cur && (line.startsWith(' ') || line.startsWith('-'))) cur.old.push(line.slice(1));
  }
  for (const h of hunks.reverse()) lines.splice(h.start - 1, h.count, ...h.old);
  return lines.join('\n');
}

test('every file in a case from another repository has a syntax checker', () => {
  for (const c of cases.filter((x) => x.origin)) {
    for (const path of Object.keys(c.files)) assert.ok(CHECKERS[extname(path)], `${c.id}: no checker for ${extname(path)} (${path})`);
  }
});

test('syntax checkers reject broken code and accept sound code', async () => {
  const samples = {
    '.ts': ['const a = 1;\n', 'const a = ;\n'], '.go': ['package a\n', 'package a\nfunc ('], '.py': ['x = 1\n', 'x = (\n'],
    '.rs': ['fn a() {}\n', 'fn a( {}\n'], '.c': ['int a(void) { return 1; }\n', 'int a(void) { return ; ) }\n'], '.rb': ['a = 1\n', 'def a(\n'],
    '.php': ['<?php $a = 1;\n', '<?php $a = ;\n'], '.java': ['class A { int a() { return 1; } }\n', 'class A { int a() { return ; } '],
    '.cs': ['class A { int F() { return 1; } }\n', 'class A { int F() { return ; } '], '.kt': ['fun f() { val x = 1 }\n', 'fun f() { val x = }\n'],
  };
  for (const ext of Object.keys(CHECKERS)) assert.ok(samples[ext], `${ext} needs samples`);
  for (const [ext, [good, bad]] of Object.entries(samples)) {
    const ok = await CHECKERS[ext](good);
    if (ok === null) { assert.ok(!process.env.CI, `${ext} tool missing in CI`); continue; }
    assert.deepEqual(ok, [], ext);
    assert.ok((await CHECKERS[ext](bad)).length > 0, `${ext} accepts broken code`);
  }
});

for (const c of cases.filter((x) => x.origin)) {
  test(`case ${c.id}: the edit adds no syntax problems and the diff reverts to the original`, async () => {
    for (const [path, text] of Object.entries(c.files)) {
      // A mined diff leaves out the fix's lines, so only the fixes restore them.
      const fixed = () => buildSnapshot(c, new Set(c.bugs.map((b) => b.id))).files[path];
      const original = c.kind === 'mined' ? fixed() : revert(c, path);
      assert.notEqual(original, text, 'the diff changes the file');
      if (c.fixes) assert.equal(original, buildSnapshot(c, new Set(c.bugs.map((b) => b.id))).files[path], 'reverting the diff gives the fully fixed file');
      assert.deepEqual(added(await check(path, original), await check(path, text)), [], path);
    }
  });
}

for (const c of cases) {
  test(`case ${c.id}: every partial fix is a sound review input`, async () => {
    const all = buildSnapshot(c, new Set(c.bugs.map((b) => b.id)));
    const baseline = new Map();
    for (const [path, text] of Object.entries(c.files)) {
      if (CHECKERS[extname(path)] && all.files[path] !== text) baseline.set(path, new Set([...await check(path, text), ...await check(path, all.files[path])]));
    }
    for (const fixed of subsets(c.bugs.map((b) => b.id))) {
      const snap = buildSnapshot(c, new Set(fixed));
      const parsed = parseUnifiedDiff(snap.diff);
      assert.ok(snap.bugs.length === 0 || parsed.length > 0, `${fixed}: remaining bugs need a diff`);
      for (const bug of snap.bugs) {
        const lines = snap.files[bug.file].split('\n');
        for (const r of bug.ranges) assert.ok(r.endLine <= lines.length, `${fixed}: ${bug.id} range is inside the file`);
        const hunks = parsed.find((f) => f.path === bug.file);
        assert.ok(hunks, `${fixed}: ${bug.id} is still in the diff`);
      }
      if (c.kind === 'mined') assert.doesNotMatch(snap.diff, /^-(?!-- )/m, `${fixed}: the fix side is not leaked`);
      for (const [path, allowed] of baseline) {
        assert.deepEqual((await check(path, snap.files[path])).filter((p) => !allowed.has(p)), [], `${fixed}: ${path}`);
      }
    }
  });
}
