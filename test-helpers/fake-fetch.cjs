/**
 * Scripted `globalThis.fetch` stub shared by adapter conformance tests.
 *
 * Each script entry answers one call, in order; the last entry repeats.
 * `'hang'` never settles unless the caller aborts (via `init.signal`), which
 * is how the timeout case is exercised. `'stall'` sends headers, then a
 * stream that stays silent until aborted. A string body that starts with
 * `event:` or `data:` is served as `text/event-stream`.
 */

function installFakeFetch(script) {
  const calls = [];
  const original = globalThis.fetch;
  let i = 0;
  globalThis.fetch = async (url, init = {}) => {
    const entry = script[Math.min(i, script.length - 1)];
    i++;
    // Some SDKs call fetch(request) with a single Request object.
    let target = url;
    if (typeof Request !== 'undefined' && url instanceof Request) {
      target = url.url;
      init = { method: url.method, headers: url.headers, body: url.body ? await url.text() : undefined, signal: url.signal ?? init.signal };
    }
    const headers = {};
    const raw = init.headers;
    if (typeof Headers !== 'undefined' && raw instanceof Headers) {
      raw.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    } else if (Array.isArray(raw)) {
      for (const [k, v] of raw) headers[k.toLowerCase()] = v;
    } else if (raw) {
      for (const [k, v] of Object.entries(raw)) headers[k.toLowerCase()] = String(v);
    }
    calls.push({
      url: String(target),
      method: init.method ?? 'GET',
      headers,
      body: typeof init.body === 'string' ? init.body : String(init.body ?? ''),
    });
    if (entry === 'hang') {
      return new Promise((_, reject) => {
        const signal = init.signal;
        const onAbort = () => reject(signal?.reason ?? new Error('aborted'));
        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    }
    if (entry === 'stall') {
      // Headers arrive, then the event stream goes silent until aborted.
      const signal = init.signal;
      const stream = new ReadableStream({
        start(controller) {
          const onAbort = () => controller.error(signal?.reason ?? new Error('aborted'));
          if (signal?.aborted) onAbort();
          else signal?.addEventListener('abort', onAbort, { once: true });
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    const body = typeof entry.body === 'string' ? entry.body : JSON.stringify(entry.body);
    // A string body written as server-sent events is served as a stream.
    const sse = typeof entry.body === 'string' && /^(event|data):/.test(entry.body);
    return new Response(body, {
      status: entry.status,
      headers: { 'content-type': sse ? 'text/event-stream' : 'application/json', ...(entry.headers ?? {}) },
    });
  };
  return {
    calls,
    restore() { globalThis.fetch = original; },
  };
}

module.exports = { installFakeFetch };
