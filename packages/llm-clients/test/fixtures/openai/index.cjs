// OpenAI response fixtures. Shapes follow the Responses API.

const ok = {
  id: 'resp_ok',
  object: 'response',
  status: 'completed',
  output: [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"answer":"yes"}' }] },
  ],
  output_text: '{"answer":"yes"}',
  usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 },
};

const okWrongShape = {
  ...ok,
  output_text: '{"answer":1}',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"answer":1}' }] }],
};

const okNotJson = {
  ...ok,
  output_text: 'not json',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'not json' }] }],
};

const refusal = {
  id: 'resp_refusal',
  object: 'response',
  status: 'completed',
  output: [
    { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'I cannot help with that.' }] },
  ],
  output_text: '',
  usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 },
};

// Reasoning used the whole budget: no text. Some gateways still say 'completed'.
const budgetExhausted = {
  id: 'resp_budget',
  object: 'response',
  status: 'completed',
  output: [{ type: 'reasoning', summary: [] }, { type: 'message', role: 'assistant', content: [] }],
  output_text: '',
  usage: { input_tokens: 12, output_tokens: 100, output_tokens_details: { reasoning_tokens: 100 }, total_tokens: 112 },
};

// Native exhaustion: status incomplete with an explicit reason, below the requested cap.
const incompleteMaxTokens = {
  ...budgetExhausted,
  id: 'resp_incomplete_max',
  status: 'incomplete',
  incomplete_details: { reason: 'max_output_tokens' },
  max_output_tokens: 64,
  usage: { input_tokens: 12, output_tokens: 64, total_tokens: 76 },
};

// Stopped by the content filter after a few tokens: not a budget problem.
const incompleteContentFilter = {
  ...budgetExhausted,
  id: 'resp_incomplete_filter',
  status: 'incomplete',
  incomplete_details: { reason: 'content_filter' },
  usage: { input_tokens: 12, output_tokens: 20, total_tokens: 32 },
};

module.exports = { ok, okWrongShape, okNotJson, refusal, budgetExhausted, incompleteMaxTokens, incompleteContentFilter };
