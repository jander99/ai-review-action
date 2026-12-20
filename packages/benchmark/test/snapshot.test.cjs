// Every partial-fix state of every case must be a sound review input.
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { extname, join } = require('node:path');
const ts = require('typescript');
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
 * returns the problems found in `text`, or null when the tool is not
 * installed. A case from another repository must have a checker for every
 * file it carries (the guard test below), so a new language cannot skip the check.
 */
const run = (cmd, args, input) => {
  const r = spawnSync(cmd, args, { input, encoding: 'utf8' });
  if (r.error) return null;
  return r.status === 0 ? [] : (r.stderr || r.stdout).split('\n').filter(Boolean).map((l) => l.replace(/^<standard input>:/, ''));
};
const CHECKERS = {
  '.ts': (text) => problems(text),
  '.go': (text) => run('gofmt', ['-e'], text),
  '.py': (text) => run('python3', ['-I', '-c', 'import ast,sys; ast.parse(sys.stdin.read())'], text),
};

const missingTools = new Set();
function check(path, text) {
  const checker = CHECKERS[extname(path)];
  if (!checker) return [];
  const found = checker(text);
  if (found === null) {
    // CI has every toolchain; a developer machine may lack one.
    if (process.env.CI) throw new Error(`no syntax checker installed for ${extname(path)} files`);
    missingTools.add(extname(path));
    return [];
  }
  return found;
}

test('every file in a case from another repository has a syntax checker', () => {
  for (const c of cases.filter((x) => x.origin)) {
    for (const path of Object.keys(c.files)) assert.ok(CHECKERS[extname(path)], `${c.id}: no checker for ${extname(path)} (${path})`);
  }
});

test('syntax checkers reject broken code and accept sound code', () => {
  const samples = { '.ts': ['const a = 1;\n', 'const a = ;\n'], '.go': ['package a\n', 'package a\nfunc ('], '.py': ['x = 1\n', 'x = (\n'] };
  for (const [ext, [good, bad]] of Object.entries(samples)) {
    const ok = CHECKERS[ext](good);
    if (ok === null) continue; // tool missing locally; CI requires it via check()
    assert.deepEqual(ok, [], ext);
    assert.ok(CHECKERS[ext](bad).length > 0, `${ext} accepts broken code`);
  }
});

for (const c of cases) {
  test(`case ${c.id}: every partial fix is a sound review input`, () => {
    const all = buildSnapshot(c, new Set(c.bugs.map((b) => b.id)));
    const baseline = new Map();
    for (const [path, text] of Object.entries(c.files)) {
      if (CHECKERS[extname(path)] && all.files[path] !== text) baseline.set(path, new Set([...check(path, text), ...check(path, all.files[path])]));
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
        assert.deepEqual(check(path, snap.files[path]).filter((p) => !allowed.has(p)), [], `${fixed}: ${path}`);
      }
    }
  });
}
