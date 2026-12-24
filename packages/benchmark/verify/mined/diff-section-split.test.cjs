const { test } = require('node:test');
const assert = require('node:assert');
const { buildReviewContext } = require('../dist-test/index.cjs');

const section = (a, b) => `diff --git a/${a} b/${b}\n--- a/${a}\n+++ b/${b}\n@@ -1 +1 @@\n-p\n+q\n`;

test('a renamed file ahead of another stays in the diff', () => {
  const diff = section('old.ts', 'new.ts') + section('z.ts', 'z.ts');
  const ctx = buildReviewContext({ diff, diffTruncated: false, files: [] }, 100_000);
  assert.ok(ctx.diff.includes('b/new.ts'));
  assert.ok(ctx.diff.includes('b/z.ts'));
});
