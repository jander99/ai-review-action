// OpenAI response fixtures. Shapes follow the Responses API. The adapter
// streams, so each exported fixture is the server-sent event body that ends
// in the given final response (see `sse`).

const ok = {
  id: 'resp_ok',
  object: 'response',
  status: 'completed',
  model: 'gpt-test',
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

/** The event stream for a final response: created, text deltas, then the terminal event. */
function sse(final, { deltas = true, emptyFinal = false } = {}) {
  const events = [{ type: 'response.created', response: { ...final, status: 'in_progress', output: [] } }];
  if (deltas && final.output_text) {
    events.push({ type: 'response.output_text.delta', item_id: 'msg', output_index: 0, content_index: 0, delta: final.output_text });
  }
  const terminal = final.status === 'incomplete' ? 'response.incomplete' : final.status === 'failed' ? 'response.failed' : 'response.completed';
  events.push({ type: terminal, response: emptyFinal ? { ...final, output: [], output_text: '' } : final });
  return events.map((e, i) => `event: ${e.type}\ndata: ${JSON.stringify({ ...e, sequence_number: i })}\n\n`).join('');
}

// SubQ-style: the final response carries no output; the text only arrived as deltas.
const okDeltasOnly = sse(ok, { emptyFinal: true });
const okDetailed = sse({
  ...ok,
  usage: { ...ok.usage, input_tokens_details: { cached_tokens: 3 }, output_tokens_details: { reasoning_tokens: 4 } },
});

const failed = sse({ ...ok, id: 'resp_failed', status: 'failed', error: { code: 'server_error', message: 'model crashed' }, output: [], output_text: '' });

// Native cap hit after the answer started: the JSON is cut off.
const truncatedAtCap = {
  ...ok,
  id: 'resp_truncated',
  status: 'incomplete',
  incomplete_details: { reason: 'max_output_tokens' },
  output_text: '{"answ',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"answ' }] }],
  usage: { input_tokens: 12, output_tokens: 64, total_tokens: 76 },
};

module.exports = {
  truncatedAtCap: sse(truncatedAtCap),
  ok: sse(ok),
  okWrongShape: sse(okWrongShape),
  okNotJson: sse(okNotJson),
  refusal: sse(refusal),
  budgetExhausted: sse(budgetExhausted),
  incompleteMaxTokens: sse(incompleteMaxTokens),
  incompleteContentFilter: sse(incompleteContentFilter),
  okDeltasOnly, okDetailed,
  failed,
};
