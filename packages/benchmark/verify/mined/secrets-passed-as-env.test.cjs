// A static check: the action reads its keys with core.getInput only.
const { test } = require('node:test');
const assert = require('node:assert');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

test('the workflow passes both API keys as inputs', () => {
  const workflow = readFileSync(join(__dirname, '../../../.github/workflows/ai-review.yml'), 'utf8');
  assert.match(workflow, /^\s+llm-api-key: \$\{\{ secrets\./m);
  assert.match(workflow, /^\s+decision-api-key: \$\{\{ secrets\./m);
});
