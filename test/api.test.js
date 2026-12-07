import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capabilitiesFrom, streamChat, listModels, GenerationLoopError, isMissingRoute, chainError, chainRecovery, connectionLabel, effortsOf, effortLabel } from '../js/api.js';

test('connectionLabel: the model and which API carries the conversation', () => {
  assert.equal(connectionLabel({ model: 'qfn', dialect: 'responses', chain: true }), 'Connected to qfn using the stateful Responses API');
  assert.equal(connectionLabel({ model: 'qfn', dialect: 'responses', chain: false }), 'Connected to qfn using the stateless Responses API');
  assert.equal(connectionLabel({ model: 'qfn', dialect: 'chat', chain: null }), 'Connected to qfn using the stateless Chat Completions API');
  assert.equal(connectionLabel({ model: 'qfn', dialect: 'chat', chain: false }), 'Connected to qfn using the stateless Chat Completions API');
  // Whether the server keeps responses is only known once one comes back.
  assert.equal(connectionLabel({ model: 'qfn', dialect: 'responses', chain: null }), 'Connected to qfn using the Responses API');
  assert.equal(connectionLabel({ model: '', dialect: 'responses', chain: true }), 'Connected using the stateful Responses API');
});

test('vision from the model entry wins over /props', () => {
  const caps = capabilitiesFrom({ inputModalities: ['text'] }, { modalities: { vision: true } });
  assert.equal(caps.vision, false);
});

test('vision falls back to /props modalities, else unknown', () => {
  assert.equal(capabilitiesFrom({ inputModalities: null }, { modalities: { vision: true } }).vision, true);
  assert.equal(capabilitiesFrom({ inputModalities: null }, null).vision, null);
});

test('documents and basalt come from props.basalt', () => {
  const caps = capabilitiesFrom({}, { basalt: { version: '0.3.3', capabilities: ['answer_now', 'documents'] } });
  assert.deepEqual([caps.documents, caps.basalt], [true, true]);
  assert.deepEqual([capabilitiesFrom({}, {}).documents, capabilitiesFrom({}, {}).basalt], [false, false]);
});

test('basalt behind CORS: /v1/status identifies it and its version enables documents', () => {
  // Browsers can't read basalt's /props (it only sends CORS headers on /v1/*).
  const caps = capabilitiesFrom({}, null, { service: 'basalt', engine: '0.3.3' });
  assert.deepEqual([caps.basalt, caps.documents], [true, true]);
  assert.deepEqual([capabilitiesFrom({}, null, { service: 'basalt', engine: '0.3.10' }).documents], [true]);
  assert.deepEqual([capabilitiesFrom({}, null, { service: 'basalt', engine: '0.3.2' }).documents], [false], 'older basalt drops file parts silently');
  assert.deepEqual([capabilitiesFrom({}, null, { service: 'basalt', engine: '1.0.0' }).documents], [true]);
  assert.deepEqual([capabilitiesFrom({}, null, { service: 'other' }).basalt], [false]);
});

test('context length: model entry, then props n_ctx', () => {
  assert.equal(capabilitiesFrom({ contextLength: 4096 }, { default_generation_settings: { n_ctx: 8192 } }).contextLength, 4096);
  assert.equal(capabilitiesFrom({ contextLength: null }, { default_generation_settings: { n_ctx: 8192 } }).contextLength, 8192);
});

const err = (fields) => Object.assign(new Error(fields.message || 'x'), fields);
const NOT_FOUND_MSG = 'HTTP 404: Response not found (evicted, deleted, store:false, or server restarted). Resend the full input without previous_response_id.';

test('isMissingRoute: only a non-JSON 404/405', () => {
  assert.equal(isMissingRoute(err({ status: 404, apiError: false })), true);
  assert.equal(isMissingRoute(err({ status: 405, apiError: false })), true);
  assert.equal(isMissingRoute(err({ status: 404, apiError: true, code: 'model_not_found' })), false, "the proxy's unknown model");
  assert.equal(isMissingRoute(err({ status: 400, apiError: false })), false);
  assert.equal(isMissingRoute(new Error('network')), false);
});

test('chainError: not found vs unsupported', () => {
  assert.equal(chainError(err({ status: 404, apiError: true, code: 'previous_response_not_found', message: NOT_FOUND_MSG })), 'not_found');
  assert.equal(chainError(err({ status: 404, apiError: true, message: 'HTTP 404: previous_response_id resp_3 not found' })), 'not_found', 'by message, without a code');
  assert.equal(chainError(err({ status: 400, message: 'HTTP 400: previous_response_id is not supported; send the whole conversation' })), 'unsupported');
  assert.equal(chainError(err({ status: 500, message: 'previous_response_id' })), null);
  assert.equal(chainError(err({ status: 400, message: 'bad image' })), null);
});

/** Runs fn with fetch stubbed to answer `respond(url, init)`; records the requests. */
async function withFetch(respond, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url, init }); return respond(url, init); };
  try { return await fn(calls); } finally { globalThis.fetch = real; }
}

const sse = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');

test('streamChat responses dialect', async () => {
  const body = sse([
    { type: 'response.created', response: { id: 'resp_7' } },
    { type: 'response.output_text.delta', delta: 'hey' },
    { type: 'response.completed', response: { id: 'resp_7', store: true, output: [], usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } } },
  ]);
  await withFetch(() => new Response(body, { headers: { 'content-type': 'text/event-stream' } }), async (calls) => {
    const sent = { input: [], stream: true };
    const r = await streamChat({ baseUrl: 'http://x/v1', apiKey: 'k', body: sent, dialect: 'responses' });
    assert.ok(calls[0].url.endsWith('/responses'));
    assert.deepEqual(JSON.parse(calls[0].init.body), sent, 'body sent as is');
    assert.deepEqual([r.content, r.responseId, r.stored, r.usage.total_tokens], ['hey', 'resp_7', true, 4]);
  });
});

test('streamChat responses dialect: a JSON reply is the completed response', async () => {
  const json = { id: 'r1', store: true, output: [{ type: 'message', content: [{ type: 'output_text', text: 'whole' }] }] };
  await withFetch(() => Response.json(json), async () => {
    const r = await streamChat({ baseUrl: 'http://x/v1', body: { input: [] }, dialect: 'responses' });
    assert.deepEqual([r.content, r.responseId], ['whole', 'r1']);
  });
});

test('streamChat chat dialect is unchanged', async () => {
  const body = 'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  await withFetch(() => new Response(body, { headers: { 'content-type': 'text/event-stream' } }), async (calls) => {
    const r = await streamChat({ baseUrl: 'http://x/v1', body: { messages: [] } });
    assert.ok(calls[0].url.endsWith('/chat/completions'));
    assert.equal(JSON.parse(calls[0].init.body).stream, true);
    assert.equal(r.content, 'hi');
  });
});

const repeatedText = 'The frontend should stop only after three matching copies of the same block in the stream. ';
const chatDelta = (delta, finish_reason) => ({ choices: [{ delta, finish_reason }] });

for (const dialect of ['chat', 'responses']) {
  for (const field of ['content', 'reasoning']) {
    test(`streamChat cancels ${dialect} ${field} loops before processing another event`, async () => {
      const event = (delta) => dialect === 'chat'
        ? chatDelta({ [field === 'content' ? 'content' : 'reasoning_content']: delta })
        : { type: field === 'content' ? 'response.output_text.delta' : 'response.reasoning_text.delta', delta };
      const first = repeatedText.repeat(2) + repeatedText.slice(0, 15);
      const second = repeatedText.slice(15) + repeatedText.slice(0, 24);
      const data = [event(first), event(second), event('Should not be shown.'), { type: 'error', error: { message: 'Too late' } }]
        .map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
      let cancelled = false;
      const body = new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode(data)); },
        cancel() { cancelled = true; },
      });
      const updates = [];
      await withFetch(() => new Response(body, { headers: { 'content-type': 'text/event-stream' } }), async () => {
        await assert.rejects(streamChat({ baseUrl: 'http://x/v1', body: {}, dialect, onUpdate: (p) => updates.push(p[field]) }), GenerationLoopError);
      });
      assert.equal(cancelled, true);
      assert.equal(body.locked, false);
      assert.deepEqual(updates, [first, first + second]);
    });
  }
}

test('streamChat checks answer and reasoning separately and ignores tool arguments', async () => {
  const chunks = [
    chatDelta({ reasoning_content: repeatedText.repeat(2) }),
    chatDelta({ content: repeatedText.repeat(2) }),
    chatDelta({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'inline', arguments: repeatedText.repeat(3) } }] }),
    chatDelta({}, 'tool_calls'),
  ];
  const data = chunks.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
  await withFetch(() => new Response(data, { headers: { 'content-type': 'text/event-stream' } }), async () => {
    const r = await streamChat({ baseUrl: 'http://x/v1', body: {} });
    assert.equal(r.finishReason, 'tool_calls');
    assert.equal(r.content, repeatedText.repeat(2));
    assert.equal(r.reasoning, repeatedText.repeat(2));
    assert.equal(r.toolCalls[0].function.arguments, repeatedText.repeat(3));
  });
});

test('streamChat does not interrupt an already completed reply', async () => {
  const text = repeatedText.repeat(3);
  const data = sse([{ type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'output_text', text }] }] } }]);
  await withFetch(() => new Response(data, { headers: { 'content-type': 'text/event-stream' } }), async () => {
    const r = await streamChat({ baseUrl: 'http://x/v1', body: {}, dialect: 'responses' });
    assert.equal(r.content, text);
  });
});

test('streamChat error fields', async () => {
  const apiErr = '{"error":{"message":"nope","code":"previous_response_not_found","param":"previous_response_id"}}';
  await withFetch(() => new Response(apiErr, { status: 404 }), async () => {
    await assert.rejects(streamChat({ baseUrl: 'http://x/v1', body: {}, dialect: 'responses' }),
      (e) => e.status === 404 && e.code === 'previous_response_not_found' && e.param === 'previous_response_id'
        && e.apiError === true && e.message === 'HTTP 404: nope');
  });
  await withFetch(() => new Response('Not Found', { status: 404 }), async () => {
    await assert.rejects(streamChat({ baseUrl: 'http://x/v1', body: {}, dialect: 'responses' }),
      (e) => e.status === 404 && e.apiError === false && e.message === 'HTTP 404: Not Found');
  });
});

test('chainRecovery: what a failed request means for the dialect and the chain', () => {
  const missing = err({ status: 404, apiError: false, message: 'HTTP 404: Not Found' });
  const notFound = err({ status: 404, apiError: true, code: 'previous_response_not_found', message: NOT_FOUND_MSG });
  const unsupported = err({ status: 400, apiError: true, message: 'HTTP 400: previous_response_id is not supported; send the whole conversation' });
  assert.equal(chainRecovery(missing, { dialect: 'responses', chained: false }), 'use_chat');
  assert.equal(chainRecovery(missing, { dialect: 'chat', chained: false }), null, 'chat has no fallback');
  assert.equal(chainRecovery(err({ status: 404, apiError: true, code: 'model_not_found' }), { dialect: 'responses', chained: false }), null);
  assert.equal(chainRecovery(notFound, { dialect: 'responses', chained: true }), 'resend');
  assert.equal(chainRecovery(notFound, { dialect: 'responses', chained: false }), null, 'a full request that fails is an ordinary error');
  assert.equal(chainRecovery(unsupported, { dialect: 'responses', chained: true }), 'stop_chaining');
  assert.equal(chainRecovery(err({ status: 400, message: 'HTTP 400: bad image' }), { dialect: 'responses', chained: true }), null);
});

test('effortsOf: llm-launcher reasoning levels, weakest first, starting on the default', () => {
  const launcher = (levels, def) => ({ reasoning: { supported_efforts: levels, default_effort: def, default_enabled: def != null, mandatory: !levels.includes('none') } });
  assert.deepEqual(effortsOf(launcher(['xhigh', 'medium', 'low', 'none'], 'medium')), { levels: ['none', 'low', 'medium', 'xhigh'], initial: 'medium' });
  // A null default_effort means thinking is off by default.
  assert.deepEqual(effortsOf(launcher(['high', 'none'], null)), { levels: ['none', 'high'], initial: 'none' });
  // Unknown names keep the server's order, after the known ones.
  assert.deepEqual(effortsOf(launcher(['turbo', 'high', 'warp', 'low'], 'low')).levels, ['low', 'high', 'turbo', 'warp']);
});

test('effortsOf: no menu without at least two levels', () => {
  assert.equal(effortsOf({}), null);
  assert.equal(effortsOf({ reasoning: {} }), null);
  assert.equal(effortsOf({ reasoning: { supported_efforts: ['high'], default_effort: 'high' } }), null);
  assert.equal(effortsOf({ reasoning: { supported_efforts: ['high', 'high', ''] } }), null);
});

test('effortsOf: an unlisted or missing default falls back to medium, else the weakest that thinks', () => {
  assert.equal(effortsOf({ reasoning: { supported_efforts: ['high', 'medium', 'none'] } }).initial, 'medium');
  assert.equal(effortsOf({ reasoning: { supported_efforts: ['high', 'low', 'none'], default_effort: 'xhigh' } }).initial, 'low');
  assert.equal(effortsOf({ reasoning: { supported_efforts: ['high', 'low', 'none'], default_enabled: false } }).initial, 'none');
});

test('effortLabel: "none" reads as Off; unknown names pass through', () => {
  assert.deepEqual(['none', 'xhigh', 'turbo'].map(effortLabel), ['Off', 'Extra high', 'turbo']);
});

test("a model's status comes from llama.cpp router mode's status object", async () => {
  const data = [{ id: 'a', status: { value: 'loaded', args: ['llama-server'] } }, { id: 'b', status: 'loaded' }, { id: 'c' }];
  await withFetch(() => Response.json({ data }), async () => {
    const models = await listModels({ baseUrl: 'http://x/v1' });
    assert.deepEqual(models.map((m) => m.status), ['loaded', null, null]);
  });
});
