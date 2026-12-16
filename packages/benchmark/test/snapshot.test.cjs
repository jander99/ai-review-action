// Every partial-fix state of every case must be a sound review input.
const { test } = require('node:test');
const assert = require('node:assert');
const { join } = require('node:path');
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

for (const c of cases) {
  test(`case ${c.id}: every partial fix is a sound review input`, () => {
    const all = buildSnapshot(c, new Set(c.bugs.map((b) => b.id)));
    const baseline = new Map();
    for (const [path, text] of Object.entries(c.files)) {
      if (path.endsWith('.ts') && all.files[path] !== text) baseline.set(path, new Set([...problems(text), ...problems(all.files[path])]));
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
        assert.deepEqual(problems(snap.files[path]).filter((p) => !allowed.has(p)), [], `${fixed}: ${path}`);
      }
    }
  });
}
