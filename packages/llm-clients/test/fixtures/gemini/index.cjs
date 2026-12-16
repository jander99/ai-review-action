// Gemini fixtures. Shapes follow generateContent. The adapter streams
// (alt=sse), so each exported fixture is the event body for the response.

const ok = {
  candidates: [
    { content: { role: 'model', parts: [{ text: '{"answer":"yes"}' }] }, finishReason: 'STOP' },
  ],
  modelVersion: 'gemini-test',
  usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5, totalTokenCount: 17 },
};

const okWrongShape = {
  ...ok,
  candidates: [{ content: { role: 'model', parts: [{ text: '{"answer":1}' }] }, finishReason: 'STOP' }],
};

const okNotJson = {
  ...ok,
  candidates: [{ content: { role: 'model', parts: [{ text: 'not json' }] }, finishReason: 'STOP' }],
};

const refusal = {
  promptFeedback: { blockReason: 'SAFETY' },
  candidates: [],
  usageMetadata: { promptTokenCount: 12, totalTokenCount: 12 },
};

/** One `data:` event per chunk; the text is split across two chunks to exercise joining. */
function sse(final) {
  const parts = final.candidates?.[0]?.content?.parts ?? [];
  const text = parts.map((p) => p.text).join('');
  if (!text) return `data: ${JSON.stringify(final)}\n\n`;
  const half = Math.ceil(text.length / 2);
  const chunk = (t, last) => ({
    ...(last ? final : { promptFeedback: final.promptFeedback }),
    candidates: [{ ...final.candidates[0], content: { role: 'model', parts: [{ text: t }] }, ...(last ? {} : { finishReason: undefined }) }],
    ...(last ? {} : { usageMetadata: undefined }),
  });
  return [chunk(text.slice(0, half), false), chunk(text.slice(half), true)].map((c) => `data: ${JSON.stringify(c)}\n\n`).join('');
}

// Hit MAX_TOKENS mid-answer: the JSON text is cut off.
const truncatedAtCap = { ...ok, candidates: [{ content: { role: 'model', parts: [{ text: '{"answ' }] }, finishReason: 'MAX_TOKENS' }] };

module.exports = { truncatedAtCap: sse(truncatedAtCap), ok: sse(ok), okWrongShape: sse(okWrongShape), okNotJson: sse(okNotJson), refusal: sse(refusal) };
