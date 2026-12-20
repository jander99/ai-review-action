#!/usr/bin/env node
// Lists the native tools snapshot.test.cjs uses to syntax-check external cases
// and exits 1 if any is missing. CI runs it before the tests so a missing tool
// fails with a clear message instead of deep inside a test. Run it locally to
// see which languages your machine would skip.
'use strict';
const { spawnSync } = require('node:child_process');

const TOOLS = [
  ['gofmt', ['-h'], 'Go', 'golang-go'],
  ['python3', ['--version'], 'Python', 'python3'],
  ['rustfmt', ['--version'], 'Rust', 'rustfmt'],
  ['gcc', ['--version'], 'C', 'gcc'],
  ['ruby', ['--version'], 'Ruby', 'ruby'],
  ['php', ['--version'], 'PHP', 'php-cli'],
];

let missing = 0;
for (const [cmd, args, lang, pkg] of TOOLS) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  if (r.error && r.error.code === 'ENOENT') {
    console.log(`MISSING  ${cmd.padEnd(8)} ${lang} (apt: ${pkg})`);
    missing++;
  } else {
    const first = ((r.stdout || '') + (r.stderr || '')).split('\n')[0];
    console.log(`ok       ${cmd.padEnd(8)} ${lang}${cmd === 'gofmt' ? '' : ' - ' + first}`);
  }
}
process.exit(missing ? 1 : 0);
