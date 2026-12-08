import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRequest, sendableHistory } from '../js/requests.js';
import { contentText } from '../js/content.js';

const call = { id: 'call_1', type: 'function', function: { name: 'screenshot', arguments: '{"id":"demo"}' } };
const user = { role: 'user', content: 'Check the widget' };
const assistant = { role: 'assistant', content: '', tool_calls: [call] };
const tool = {
  role: 'tool', tool_call_id: call.id,
  content: [{ type: 'text', text: 'Screenshot of demo' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }],
};

function requestState(overrides) {
  return {
    cfg: { model: 'example', system: 'Look carefully.' }, effort: 'low',
    toolsSupported: true, toolImages: true, requestUsage: true, sendReasoning: true,
    caps: { vision: true, documents: false }, api: { dialect: 'responses', chain: true },
    messages: [user, assistant, tool], chainHead: null, compaction: null,
    ...overrides,
  };
}

test('a chained request retains the server call ID and reports media after shaping', () => {
  const state = requestState({ toolImages: false, chainHead: { id: 'resp_1', sent: 2, held: 100 } });
  const before = structuredClone(state);
  const request = buildRequest(state);
  assert.equal(request.chained, true);
  assert.equal(request.body.previous_response_id, 'resp_1');
  const [output, carrier] = request.body.input;
  assert.equal(request.body.input.length, 2);
  assert.equal(output.type, 'function_call_output');
  assert.equal(output.call_id, call.id);
  assert.equal(carrier.role, 'user');
  assert.equal(carrier.content[1].type, 'input_image');
  assert.deepEqual(request.used, { images: true, toolImages: false, files: false });
  assert.equal(request.rebase.held, request.fixed + request.held);
  assert.deepEqual(state, before);
});

test('excluding tools coalesces frozen and live user messages without changing the local history', () => {
  const state = requestState({
    toolsSupported: false,
    compaction: { messages: [user, assistant, tool], upTo: 3 },
    messages: [user, assistant, tool, { role: 'user', content: 'Keep going' }],
  });
  const before = structuredClone(state);
  const history = sendableHistory(state, 0, false);
  assert.equal(history.length, 1);
  assert.equal(history[0].role, 'user');
  assert.equal(contentText(history[0].content), 'Check the widget\n\nKeep going');
  const { body, used } = buildRequest(state);
  assert.equal(body.instructions, state.cfg.system);
  assert.equal(body.tools, undefined);
  assert.deepEqual(used, { images: false, toolImages: false, files: false });
  assert.deepEqual(state, before);
});
