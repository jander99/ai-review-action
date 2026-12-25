// Run from the case checkout, where ./source exists.
// eslint-disable-next-line n/no-missing-import
import PQueue from './source/index.ts';
import assert from 'node:assert';
const q = new PQueue({concurrency: 1, autoStart: false});
const seen = [];
for (const p of [1, 3, 2, 5, 4]) q.add(async () => seen.push(p), {priority: p});
q.start(); await q.onIdle();
assert.deepStrictEqual(seen, [5, 4, 3, 2, 1]);
