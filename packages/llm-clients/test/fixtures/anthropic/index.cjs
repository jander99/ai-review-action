// Anthropic response fixtures. Shapes follow the Messages API. The adapter
// streams, so each exported fixture is the server-sent event body for the
// given final message (see `sse`).

const ok = {
  id: 'msg_ok',
  type: 'message',
  role: 'assistant',
  model: 'claude-test',
  content: [{ type: 'text', text: '{"answer":"yes"}' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 12, output_tokens: 5 },
};

const okWrongShape = {
  ...ok,
  content: [{ type: 'text', text: '{"answer":1}' }],
};

const okNotJson = {
  ...ok,
  content: [{ type: 'text', text: 'not json' }],
};

const refusal = {
  ...ok,
  content: [],
  stop_reason: 'refusal',
};

/** message_start, one text block streamed as a single delta, message_delta, message_stop. */
function sse(final) {
  const events = [
    { type: 'message_start', message: { ...final, content: [], stop_reason: null, usage: { input_tokens: final.usage.input_tokens, output_tokens: 1 } } },
  ];
  final.content.forEach((block, index) => {
    events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
    events.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } });
    events.push({ type: 'content_block_stop', index });
  });
  events.push({ type: 'message_delta', delta: { stop_reason: final.stop_reason, stop_sequence: null }, usage: { output_tokens: final.usage.output_tokens } });
  events.push({ type: 'message_stop' });
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

// Hit max_tokens mid-answer: the JSON text is cut off.
const truncatedAtCap = { ...ok, content: [{ type: 'text', text: '{"answ' }], stop_reason: 'max_tokens', usage: { input_tokens: 12, output_tokens: 128 } };

module.exports = { truncatedAtCap: sse(truncatedAtCap), ok: sse(ok), okWrongShape: sse(okWrongShape), okNotJson: sse(okNotJson), refusal: sse(refusal) };
