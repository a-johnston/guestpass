// Execute the actual app wiring without booting the DOM; only rendering and I/O are replaced.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as content from '../js/content.js';
import * as compaction from '../js/compact.js';
import * as items from '../js/items.js';
import { assertWireHistory } from './helpers/history.js';
import { runRecall } from '../js/recall.js';
import { buildResponsesBody } from '../js/responses.js';
import { fallbackFor } from '../js/fallbacks.js';
import { chainRecovery, connectionLabel, capabilitiesFrom, effortLabel, GenerationLoopError } from '../js/api.js';
globalThis.window ??= { addEventListener() {} };
const tools = await import('../js/tools.js');
const source = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '').replace(/\ninit\(\);\s*$/, '');
const reply = (extra = {}) => ({ content: 'done', reasoning: '', toolCalls: [], usage: { total_tokens: 700 }, finishReason: 'stop', stored: false, ...extra });
const node = () => ({
  hidden: false, dataset: {}, style: {}, children: [], listeners: {},
  setAttribute() {}, querySelector: () => node(), focus() {},
  addEventListener(type, handler) { this.listeners[type] = handler; },
  classList: { contains: () => false, toggle() {} },
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); },
  append(...children) { for (const child of children) { child.parent = this; this.children.push(child); } },
  replaceChildren(...children) { this.children = []; this.append(...children); },
});
function app(responses = [], onTool = null, extra = {}) {
  const requests = [], notices = [], executed = [], views = [], restored = [], frames = new Map();
  const removeFrame = (id) => { frames.get(id)?.iframe.remove(); frames.delete(id); };
  let compactionRuns = 0;
  const context = vm.createContext({
    ...content, ...compaction, ...items, ...tools, runRecall, buildResponsesBody, fallbackFor, chainRecovery, connectionLabel, capabilitiesFrom, effortLabel, GenerationLoopError,
    compactHistory: (...args) => { compactionRuns++; return compaction.compactHistory(...args); },
    document: { getElementById: node, createElement: node }, createPaneManager: () => ({ has: () => false, ids: () => [] }),
    renderMarkdown() {}, mediaRow: () => node(),
    createFrame: (id, html, options) => { removeFrame(id); const iframe = node(); frames.set(id, { iframe, html, options }); return iframe; },
    getFrame: (id) => frames.get(id), removeFrame, structuredClone, AbortController, AbortSignal, performance,
    setTimeout: (...args) => setTimeout(...args), clearTimeout: (id) => clearTimeout(id), // late-bound: mock timers apply
    streamChat: async (req) => { requests.push(structuredClone(req.body)); const next = responses.shift(); if (next instanceof Error) throw next; return typeof next === 'function' ? await next(req) : next || reply(); },
    runTool: async (name, args, ui) => { executed.push(name); if (onTool) await onTool(name, args, executed.length, ui); return name === 'recall' ? ui.recall(JSON.parse(args)) : 'ran'; },
    notices, views, restored, node,
    ...extra,
  });
  vm.runInContext(source + `
    setBusy = () => {}; followScroll = () => {};
    tray = { restore(parts) { restored.push(...parts); } };
    notice = (text) => { notices.push(text); return { append() {} }; };
    createAssistantView = () => {
      const view = { extras: node(), waiting() {}, update() {}, remove() {}, finish(p) { this.text = p.content; }, thinkingMs() { return 0; }, addToolCall() { return { done() {} }; }, fail(e) { throw e; } };
      views.push(view);
      return view;
    };
    globalThis.app = { state, sendableHistory, adoptCompaction, buildRequest, runTurn, clearMedia, updateClearMedia, pushUser, stop, selectModel, renderModelPicker, renderModelNote, showWaiting, newSession, autosize, el };
  `, context);
  return { ...context.app, requests, notices, executed, views, restored, frames, get compactionRuns() { return compactionRuns; } };
}
test('user messages render finished Markdown and copy its original source', async () => {
  const rendered = [], copied = [];
  const a = app([], null, {
    renderMarkdown: (body, text, { final }) => rendered.push({ body, text, final }),
    navigator: { clipboard: { writeText: async (text) => copied.push(text) } },
    setTimeout() {},
  });
  const text = '# Heading\n\nSome **bold** text';
  a.pushUser(text);
  const [message] = a.el.messages.children;
  const [body, footer] = message.children;
  assert.equal(body.className, 'md');
  assert.deepEqual(rendered, [{ body, text, final: true }]);
  assert.equal(footer.className, 'msg-actions');
  const [copy] = footer.children;
  await copy.listeners.click();
  assert.deepEqual(copied, [text]);
  assert.equal(copy.textContent, 'Copied');
  assert.equal(a.state.messages[0].content, text);
});

test('attachment-only user messages have no Markdown body or copy footer', () => {
  const media = node();
  const a = app([], null, { mediaRow: () => media });
  a.pushUser('', [{ type: 'file', file: { filename: 'notes.txt' } }]);
  assert.deepEqual(a.el.messages.children[0].children, [media]);
});

test('textarea measurement retains the chat scroll position', () => {
  const { el: { prompt, messages }, autosize } = app();
  messages.scrollTop = 300;
  Object.assign(prompt, { offsetHeight: 44, clientHeight: 42 });
  Object.defineProperty(prompt, 'scrollHeight', { get() {
    assert.equal(prompt.style.height, 'auto');
    messages.scrollTop = 200; // the temporarily taller history clamps its scroll position
    return 132;
  } });
  autosize();
  assert.equal(prompt.style.height, '134px');
  assert.equal(messages.scrollTop, 300);
});

const history = () => [{ role: 'user', content: 'go' }, ...Array.from({ length: 10 }, () => ({ role: 'assistant', content: '', reasoning: 'First. ' + 'x'.repeat(3900) + '. Last.' }))];

const widget = { id: 'demo', title: 'Demo', html: '<p>draft</p>' };
const withTool = (name, args) => reply({ content: '', toolCalls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });

function draftTool(name, raw, n, ui) {
  const args = JSON.parse(raw);
  if (name === 'inline') ui.drafts.render(args);
  if (name === 'edit') ui.rerender(args.id, args.new);
  if (name === 'publish') ui.drafts.publish(args.id);
  if (name === 'close') ui.drafts.remove(args.id);
}

test('a draft stays outside the transcript through edits and appears only with the completed final reply', async () => {
  const pages = [];
  const a = app([
    withTool('inline', widget), withTool('edit', { id: widget.id, new: '<p>finished</p>' }), withTool('publish', widget),
    () => {
      assert.equal(a.state.inline.size, 0);
      assert.equal(a.el.draftHost.children.length, 1);
      assert.ok(a.views.every((v) => v.extras.children.length === 0));
      assert.equal(a.frames.get(widget.id).options.draft, true);
      return reply({ content: 'Here it is.' });
    },
  ], (name, raw, n, ui) => {
    draftTool(name, raw, n, ui);
    pages.push([ui.canRerender(widget.id), ui.listPages()[0]?.kind]);
  });
  a.pushUser('Make a widget');
  await a.runTurn();
  assert.deepEqual(pages, [[true, 'draft'], [true, 'draft'], [true, 'draft']]);
  assert.equal(a.state.drafts.size, 0);
  assert.equal(a.el.draftHost.children.length, 0);
  assert.equal(a.frames.get(widget.id).html, '<p>finished</p>');
  assert.equal(a.frames.get(widget.id).options.draft, false);
  assert.equal(a.views.at(-1).text, 'Here it is.');
  assert.equal(a.views.at(-1).extras.children[0], a.state.inline.get(widget.id).card);
});

test('unfinished replies and invalidated publications never show a draft', async () => {
  for (const interruption of ['stop', 'length', 'edit', 'close', 'queue']) {
    const a = app([
      withTool('inline', widget), withTool('publish', widget),
      interruption === 'edit' ? withTool('edit', { id: widget.id, new: '<p>unreviewed</p>' })
        : interruption === 'close' ? withTool('close', widget)
        : () => {
          if (interruption === 'stop') a.state.stopRequested = true;
          if (interruption === 'queue') a.state.queue.push({ text: 'Actually, wait.', el: node(), parts: [] });
          return interruption === 'length' ? reply({ finishReason: 'length', usage: null }) : reply();
        },
    ], draftTool);
    a.pushUser('Make a widget');
    await a.runTurn();
    assert.equal(a.state.inline.size, 0, interruption);
    assert.equal(a.state.drafts.has(widget.id), interruption !== 'close', interruption);
    assert.equal(a.frames.has(widget.id), interruption !== 'close', interruption);
    await a.runTurn();
    assert.equal(a.state.inline.size, 0, 'an unrelated later reply does not revive the publication');
  }
});

const loopPartial = { ...withTool('inline', widget), content: 'Partial answer', reasoning: 'Some thinking' };
const loopReply = ({ onUpdate }) => {
  onUpdate(loopPartial);
  throw new GenerationLoopError();
};

test('a loop keeps partial text, drops unfinished calls, and resumes with a Harness message', async () => {
  const a = app([loopReply, reply({ content: 'Continuing.' })]);
  a.pushUser('Start the task');
  await a.runTurn();
  assert.equal(a.requests.length, 2);
  const recovery = a.requests[1].input;
  assert.equal(recovery.at(-1).role, 'user');
  assert.match(recovery.at(-1).content[0].text, /^Harness: Looping detected;.*Continue the task/);
  assert.ok(!recovery.some((item) => item.type === 'function_call'));
  assert.equal(a.views[0].text, loopPartial.content);
  assert.equal(a.state.messages[1].content, loopPartial.content);
  assert.equal(a.state.messages[1].reasoning, loopPartial.reasoning);
  assert.equal(a.executed.length, 0);
  assert.equal(a.views.at(-1).text, 'Continuing.');
});

test('three consecutive loops stop automatic recovery and return the queue to the user', async () => {
  const followUp = 'Please continue the task.';
  const part = { type: 'text', text: 'queued attachment' };
  const a = app([
    loopReply, loopReply,
    (req) => {
      a.state.queue.push({ text: followUp, parts: [part], el: node() });
      loopReply(req);
    },
    loopReply, reply({ content: 'Continuing.' }),
  ]);
  a.state.api.dialect = 'chat';
  a.pushUser('Start the task');
  await a.runTurn();
  assert.equal(a.requests.length, 3, 'two automatic retries and no fourth request');
  assert.equal(a.requests[2].messages.filter((m) => m.role === 'user' && m.content.startsWith('Harness:')).length, 2);
  assert.match(a.notices.at(-1), /3 consecutive replies looped.*Send a message to continue/);
  assert.equal(a.state.stream, null);
  assert.equal(a.state.queue.length, 0);
  assert.equal(a.el.prompt.value, followUp);
  assert.deepEqual(a.restored, [part]);
  a.pushUser(a.el.prompt.value);
  await a.runTurn();
  assert.equal(a.requests.length, 5, 'a user follow-up starts a fresh recovery budget');
  assert.equal(a.views.at(-1).text, 'Continuing.');
});

test('successful tool rounds reset the loop streak and automatic recovery keeps approved drafts', async () => {
  const a = app([
    loopReply, loopReply, withTool('inline', widget), withTool('publish', widget),
    loopReply, loopReply,
    () => {
      assert.equal(a.state.inline.size, 0, 'the draft is kept hidden until a complete reply');
      return reply();
    },
  ], draftTool);
  a.pushUser('Make a widget');
  await a.runTurn();
  assert.equal(a.requests.length, 7);
  assert.deepEqual(a.executed, ['inline', 'publish']);
  assert.equal(a.state.inline.size, 1);
});

test('manual Stop during a recovery attempt does not trigger another reply', async () => {
  const a = app([loopReply, ({ signal }) => { a.stop(); signal.throwIfAborted(); }]);
  a.pushUser('Start the task');
  await a.runTurn();
  assert.equal(a.requests.length, 2);
  assert.equal(a.state.stopRequested, true);
  assert.equal(a.notices.length, 0);
});

test('sendable history only grows between frozen compactions', () => {
  const a = app(); a.state.messages = history();
  a.adoptCompaction('quiet');
  const sent = JSON.stringify(a.sendableHistory(0, true));
  a.state.messages[1].reasoning = 'changed locally';
  a.state.messages.push({ role: 'user', content: 'next' }, { role: 'assistant', content: 'live' });
  const grown = a.sendableHistory(0, true);
  assert.equal(JSON.stringify(grown.slice(0, -2)), sent);
  assert.equal(grown.at(-1).content, 'live');
  assert.equal(a.state.chainHead, null);
});
test('live history has no sliding trims and a trailing user stays live', () => {
  const a = app(); a.state.thinkingMode = 'turn';
  a.state.messages = [{ role: 'user', content: 'go' }, { role: 'assistant', content: '', reasoning: 'old' }, { role: 'user', content: 'next' }];
  assert.equal(a.sendableHistory(0, true)[1].reasoning_content, 'old');
  a.adoptCompaction('quiet');
  assert.equal(a.state.compaction.upTo, 2);
  a.pushUser('merged');
  assert.match(content.contentText(a.sendableHistory(0, true).at(-1).content), /next\n\nmerged/);
});
test('frozen and live user boundaries merge without mutating the snapshot', () => {
  const a = app(); a.state.sendReasoning = false;
  a.state.messages = [{ role: 'user', content: 'first' }, { role: 'assistant', content: '', reasoning: 'not sent' }];
  a.adoptCompaction('quiet');
  const frozen = JSON.stringify(a.state.compaction);
  a.pushUser('second');
  const history = a.sendableHistory(0, true);
  assert.equal(history.length, 1);
  assert.equal(content.contentText(history[0].content), 'first\n\nsecond');
  assert.equal(JSON.stringify(a.state.compaction), frozen);
});
test('full sends repair reused ids but chained tool results keep the server id', () => {
  const a = app();
  const call = (name) => ({ id: 'call_0', type: 'function', function: { name, arguments: '{}' } });
  a.state.messages = [
    { role: 'user', content: 'first' }, { role: 'assistant', content: '', tool_calls: [call('kv')] },
    { role: 'tool', tool_call_id: 'call_0', content: 'first result' },
    { role: 'user', content: 'second' }, { role: 'assistant', content: '', tool_calls: [call('read')] },
    { role: 'tool', tool_call_id: 'call_0', content: 'second result' },
  ];
  const sent = a.sendableHistory(0, true);
  assertWireHistory(sent);
  assert.equal(sent[2].content, 'first result');
  assert.equal(sent[5].content, 'second result');
  a.state.chainHead = { id: 'server-response', sent: 5, held: 100 };
  const chained = a.buildRequest().body;
  assert.equal(chained.previous_response_id, 'server-response');
  assert.equal(chained.input[0].call_id, 'call_0');
  a.adoptCompaction('quiet');
  const frozen = JSON.stringify(a.state.compaction);
  a.state.messages.push({ role: 'user', content: 'third' }, { role: 'assistant', content: '', tool_calls: [call('kv')] },
    { role: 'tool', tool_call_id: 'call_0', content: 'third result' });
  assertWireHistory(a.sendableHistory(0, true));
  assert.equal(JSON.stringify(a.state.compaction), frozen);
});
test('a reused id in a later stored reply starts a fresh uniquely paired chain', async () => {
  const call = (name) => ({ id: 'call_0', type: 'function', function: { name, arguments: '{}' } });
  const a = app([
    reply({ toolCalls: [call('kv')], stored: true, responseId: 'first' }),
    reply({ toolCalls: [call('read')], stored: true, responseId: 'second' }),
    reply(),
  ]);
  a.state.messages = [{ role: 'user', content: 'go' }];
  await a.runTurn();
  assert.equal(a.requests[1].previous_response_id, 'first');
  assert.equal(a.requests[1].input[0].call_id, 'call_0');
  assert.equal(a.requests[2].previous_response_id, undefined);
  const calls = a.requests[2].input.filter((i) => i.type === 'function_call').map((i) => i.call_id);
  const results = a.requests[2].input.filter((i) => i.type === 'function_call_output').map((i) => i.call_id);
  assert.equal(new Set(calls).size, 2);
  assert.deepEqual(results, calls);
});
test('the connection dot tooltip follows what the server turns out to support', async () => {
  const refused = Object.assign(new Error('HTTP 400: previous_response_id is not supported'), { status: 400, apiError: true });
  const missing = Object.assign(new Error('HTTP 404: Not Found'), { status: 404 });
  const a = app([reply({ stored: true, responseId: 'r1' }), refused, reply(), missing, reply()]);
  a.state.conn = 'ok'; a.state.cfg.model = 'qfn';
  a.state.messages = [{ role: 'user', content: 'go' }];
  await a.runTurn();
  assert.equal(a.el.status.title, 'Connected to qfn using the stateful Responses API');
  a.pushUser('again');
  await a.runTurn();
  assert.equal(a.el.status.title, 'Connected to qfn using the stateless Responses API');
  a.pushUser('once more');
  await a.runTurn();
  assert.equal(a.el.status.title, 'Connected to qfn using the stateless Chat Completions API');
});
test('a reply with duplicate batch ids forces a full paired resend instead of chaining', async () => {
  const calls = ['kv', 'read'].map((name) => ({ id: 'call_0', type: 'function', function: { name, arguments: '{}' } }));
  const a = app([reply({ toolCalls: calls, stored: true, responseId: 'duplicate-batch' }), reply()]);
  a.state.messages = [{ role: 'user', content: 'go' }];
  await a.runTurn();
  assert.equal(a.requests[1].previous_response_id, undefined);
  const input = a.requests[1].input;
  const callIds = input.filter((i) => i.type === 'function_call').map((i) => i.call_id);
  const resultIds = input.filter((i) => i.type === 'function_call_output').map((i) => i.call_id);
  assert.equal(new Set(callIds).size, 2);
  assert.deepEqual(resultIds, callIds);
});
test('frozen and live assistant boundaries merge without changing the frozen prefix', () => {
  const a = app();
  a.state.messages = [{ role: 'user', content: 'go' }, { role: 'assistant', content: 'before', reasoning: 'first reason' }];
  a.adoptCompaction('quiet');
  const frozen = JSON.stringify(a.state.compaction);
  a.state.messages.push({ role: 'assistant', content: 'after', reasoning: 'second reason' });
  const sent = a.sendableHistory(0, true);
  assertWireHistory(sent);
  assert.equal(sent[1].content, 'before\n\nafter');
  assert.equal(sent[1].reasoning_content, 'first reason\n\nsecond reason');
  assert.equal(JSON.stringify(a.state.compaction), frozen);
});
test('automatic compaction also runs without Responses chaining', async () => {
  const a = app(); a.state.api.dialect = 'chat'; a.state.messages = history();
  a.state.context = { used: 10000, max: 12000, reported: true, floor: 0 };
  await a.runTurn();
  assert.ok(a.state.compaction);
  assert.match(a.notices[0], /^Compacted the history sent to the model:/);
  assert.ok(a.requests[0].messages.reduce((n, m) => n + (m.reasoning_content?.length || 0), 0) < 20000);
});
test('length: learn window, skip broken call, sanitize resend, continue once', async () => {
  const broken = { id: 'cut', type: 'function', function: { name: 'edit', arguments: '{"id":"a' } };
  const a = app([reply({ toolCalls: [broken], finishReason: 'length', usage: { total_tokens: 3000 }, stored: true, responseId: 'r1' }), reply()]);
  a.state.messages = history();
  await a.runTurn();
  assert.equal(a.state.context.max, 3000);
  assert.equal(a.requests.length, 2);
  assert.equal(a.executed.length, 0);
  assert.equal(a.requests[1].previous_response_id, undefined);
  for (const item of a.requests[1].input.filter((i) => i.type === 'function_call')) assert.doesNotThrow(() => JSON.parse(item.arguments));
  assert.ok(a.state.messages.find((m) => m.tool_calls)?.tool_calls[0].cutOff);
  assert.match(a.state.messages.find((m) => m.role === 'tool').content, /^Error: this call was cut off at the context limit and was not run\. Make it again\.$/);
  assert.match(a.notices.find((n) => n.startsWith('Reached')), /context limit at 3k/);
});
test('length without tools adds nudge and retries only once per turn', async () => {
  const cut = reply({ finishReason: 'length', usage: { total_tokens: 3000 } });
  const a = app([cut, cut]); a.state.messages = [{ role: 'user', content: 'go' }];
  await a.runTurn();
  assert.equal(a.requests.length, 2);
  assert.equal(a.state.messages.filter((m) => m.role === 'user').length, 2);
  assert.equal(a.state.messages.findLast((m) => m.role === 'user').content, 'Your previous reply was cut off at the context limit. Older history has been compacted; continue where you left off.');
});
test('length well below a known window is an output cap, not a context-limit retry', async () => {
  for (const reported of [true, false]) {
    const a = app([reply({ finishReason: 'length', usage: { total_tokens: 5000 } })]);
    a.state.messages = [{ role: 'user', content: 'go' }];
    a.state.context = { used: 1000, max: 131072, reported, floor: 0 };
    await a.runTurn();
    assert.equal(a.requests.length, 1);
    assert.equal(a.state.context.max, 131072);
    assert.equal(a.state.compaction, null);
    assert.equal(a.notices.length, 0);
    assert.equal(a.state.messages.filter((m) => m.role === 'user').length, 1);
  }
});
test('length without fresh usage cannot reuse a stale full-window count', async () => {
  const a = app([reply({ finishReason: 'length', usage: null })]);
  a.state.messages = [{ role: 'user', content: 'go' }];
  a.state.context = { used: 131072, max: 131072, reported: true, floor: 0 };
  await a.runTurn();
  assert.equal(a.requests.length, 1);
  assert.equal(a.notices.length, 0);
});
test('length near a known context window still compacts and continues', async () => {
  const a = app([reply({ finishReason: 'length', usage: { total_tokens: 120000 } }), reply()]);
  a.state.messages = [{ role: 'user', content: 'go' }];
  a.state.context = { used: 1000, max: 131072, reported: true, floor: 0 };
  await a.runTurn();
  assert.equal(a.requests.length, 2);
  assert.ok(a.notices.some((n) => n.startsWith('Reached the context limit')));
});
test('output-capped calls still get safe arguments without a context-limit claim', async () => {
  const a = app([reply({ finishReason: 'length', usage: { total_tokens: 5000 }, toolCalls: [
    { id: 'cap', type: 'function', function: { name: 'edit', arguments: '{"id":"a' } },
  ] }), reply()]);
  a.state.messages = [{ role: 'user', content: 'go' }];
  a.state.context = { used: 1000, max: 131072, reported: true, floor: 0 };
  await a.runTurn();
  assert.equal(a.executed.length, 0);
  assert.equal(a.state.compaction, null);
  assert.equal(a.notices.length, 0);
  assert.match(a.state.messages.find((m) => m.role === 'tool').content, /cut off at the output limit/);
  assert.equal(a.requests[1].input.find((i) => i.type === 'function_call').arguments, '{}');
});
test('learned output cap invalidated, reported window untouched', async () => {
  for (const reported of [false, true]) {
    const a = app([reply({ usage: { total_tokens: 5000 } })]);
    a.state.messages = [{ role: 'user', content: 'go' }];
    a.state.context = { max: 3000, used: 100, floor: 0, reported };
    await a.runTurn();
    assert.equal(a.state.context.max, reported ? 3000 : null);
    assert.equal(a.state.context.floor, reported ? 0 : 5000);
  }
});
test('tools fallback shows the disabled state and recomputes frozen stubs without recall', async () => {
  const error = Object.assign(new Error('tools param requires --jinja flag'), { status: 500 });
  const a = app([error, reply()]); a.state.messages = history(); a.state.context.max = 6000;
  a.state.conn = 'ok';
  a.state.cfg.system = 'Keep my custom instructions.';
  a.renderModelPicker();
  assert.equal(a.el.toolStatus.textContent, 'Enabled');
  a.adoptCompaction('quiet');
  assert.match(JSON.stringify(a.state.compaction.messages), /recall/);
  await a.runTurn();
  assert.equal(a.state.toolsSupported, false);
  assert.equal(a.el.toolStatus.textContent, 'Disabled');
  assert.match(a.notices[0], /Tool calls are disabled for this session.*tools param requires --jinja flag/);
  assert.equal(a.requests[1].instructions, a.state.cfg.system);
  assert.equal(a.requests[1].tools, undefined);
  assert.doesNotMatch(JSON.stringify(a.requests[1]), /recall/);
});
test('a tool-history error after compaction is surfaced without disabling previously working tools', async () => {
  const error = Object.assign(new Error('HTTP 400: Supply one result for every pending tool call in the same request.'), {
    status: 400, apiError: true, code: 'invalid_request', param: 'input',
  });
  const called = withTool('kv', {});
  Object.assign(called, { stored: true, responseId: 'before-compact', usage: { total_tokens: 5000 } });
  const a = app([called, error]); a.state.messages = history();
  a.state.context = { used: 0, max: 6000, reported: true, floor: 0 };
  a.state.conn = 'ok';
  a.state.cfg.system = 'Keep my custom instructions.';
  a.renderModelPicker();
  await assert.rejects(a.runTurn(), (e) => e === error);
  assert.deepEqual(a.executed, ['kv']);
  assert.ok(a.state.compaction);
  assert.equal(a.requests.length, 2, 'no silent retry without tools');
  assert.equal(a.requests[1].previous_response_id, undefined);
  assert.equal(a.requests[1].instructions, a.requests[0].instructions);
  assert.match(a.requests[1].instructions, /Older steps may be compacted into stubs with recall ids/);
  assert.deepEqual(a.requests[1].tools, a.requests[0].tools);
  assert.ok(a.requests[1].tools.some((t) => t.name === 'recall'));
  assert.equal(a.state.toolsSupported, true);
  assert.equal(a.el.toolStatus.textContent, 'Enabled');
});
test('manual compaction in a partially completed multi-call batch keeps all pairs live', async () => {
  const calls = ['a', 'b'].map((id) => ({ id, type: 'function', function: { name: 'kv', arguments: '{}' } }));
  const a = app([reply({ toolCalls: calls, stored: true, responseId: 'before-compact' }), reply()], (name, args, n) => {
    if (n === 2) {
      assert.equal(a.state.messages.at(-1).tool_call_id, 'a');
      a.clearMedia();
      assert.equal(a.state.messages[a.state.compaction.upTo].tool_calls[0].id, 'a');
    }
  });
  a.state.messages = history(); a.state.context.max = 6000;
  await a.runTurn();
  assert.equal(a.requests[1].previous_response_id, undefined);
  const input = a.requests[1].input;
  const called = input.filter((i) => i.type === 'function_call').map((i) => i.call_id).sort();
  const answered = input.filter((i) => i.type === 'function_call_output').map((i) => i.call_id).sort();
  assert.deepEqual(called, ['a', 'b']);
  assert.deepEqual(answered, called);
});
test('manual compaction during streaming cannot resurrect the old chain', async () => {
  const a = app([() => { a.clearMedia(); return reply({ stored: true, responseId: 'old' }); }]);
  a.state.messages = history();
  await a.runTurn();
  assert.equal(a.state.chainHead, null);
});
test('Compact button skips full compaction analysis while media is clearable', () => {
  const a = app();
  a.state.messages = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(1000000) }, meta: { kind: 'attachment', bytes: 750000, width: 320, height: 320 } }] }];
  a.updateClearMedia();
  assert.equal(a.el.clearMedia.disabled, false);
  assert.equal(a.el.ctxHint.textContent, '(saves 100 tokens)');
  assert.equal(a.compactionRuns, 0);
});
test('context counter flags compacting and its details say what Compact frees', () => {
  const a = app(); a.state.messages = history(); a.state.context.max = 6000;
  a.updateClearMedia();
  assert.equal(a.el.ctx.hidden, false); // nothing counted yet, but it's the way to reach Compact
  assert.equal(a.el.ctx.dataset.compact, 'yes');
  assert.match(a.el.ctxHint.textContent, /^\(saves [\d.]+k tokens\)$/);
  a.clearMedia();
  assert.equal(a.el.ctx.dataset.compact, '');
  assert.equal(a.el.clearMedia.hidden, false);
  assert.equal(a.el.clearMedia.disabled, true);
  assert.equal(a.el.ctxHint.textContent, '(saves 0 tokens)');
});
test('Compact button does not count the unfreezable live suffix as savings', () => {
  const a = app(); a.state.messages = [{ role: 'user', content: 'x'.repeat(8000) }];
  a.updateClearMedia();
  assert.equal(a.el.clearMedia.disabled, true);
});
test('manual button compacts text-only histories and recall sees full originals', async () => {
  const a = app([reply({ toolCalls: [{ id: 'rec', type: 'function', function: { name: 'recall', arguments: '{"id":"r1"}' } }] }), reply()]);
  a.state.messages = history(); a.state.context.max = 6000;
  a.updateClearMedia(); assert.equal(a.el.clearMedia.disabled, false);
  a.clearMedia(); assert.ok(a.state.compaction);
  assert.match(a.notices[0], /^Compacted the history sent/);
  await a.runTurn();
  const result = a.state.messages.find((m) => m.role === 'tool');
  assert.match(result.content, /x{100}/);
});

const MODELS = [
  { id: 'a', name: 'Model A', contextLength: 8000, inputModalities: ['text', 'image'], effort: { levels: ['none', 'low', 'medium', 'xhigh'], initial: 'medium' } },
  { id: 'b', name: null, contextLength: 32000, inputModalities: ['text'], effort: { levels: ['none', 'low', 'high'], initial: 'none' } },
  { id: 'c', name: null, contextLength: null, inputModalities: null, effort: null },
];
function withModels(a) {
  a.state.models = structuredClone(MODELS);
  a.state.cfg.model = 'a';
  a.state.effort = 'medium';
  return a;
}
test('the chosen model and effort go out with every request, in either dialect', () => {
  const a = withModels(app()); a.state.messages = [{ role: 'user', content: 'hi' }];
  let body = a.buildRequest().body;
  assert.deepEqual([body.model, body.reasoning], ['a', { effort: 'medium' }]);
  a.state.api.dialect = 'chat';
  body = a.buildRequest().body;
  assert.deepEqual([body.model, body.reasoning_effort], ['a', 'medium']);
  a.selectModel('c');
  body = a.buildRequest().body;
  assert.deepEqual([body.model, 'reasoning_effort' in body], ['c', false]);
});
test('switching models drops the chain and takes on the new model\'s window and vision', () => {
  const a = withModels(app()); a.state.messages = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }, { role: 'user', content: 'more' }];
  a.state.chainHead = { id: 'resp_1', sent: 2, held: 10 };
  a.selectModel('b');
  assert.equal(a.state.chainHead, null);
  assert.equal(a.buildRequest().body.previous_response_id, undefined);
  assert.equal(a.buildRequest().body.input.length, 3);
  assert.deepEqual([a.state.context.max, a.state.caps.vision], [32000, false]);
  a.selectModel('c');
  assert.deepEqual([a.state.context.max, a.state.context.reported, a.state.caps.vision], [null, false, null]);
});
test('a switch starts on the new model\'s default effort unless the user picked one it has', () => {
  const a = withModels(app());
  a.selectModel('b');
  assert.equal(a.state.effort, 'none', 'untouched: the new default');
  a.state.effort = a.state.effortPick = 'low';
  a.selectModel('a');
  assert.equal(a.state.effort, 'low', 'picked and offered: kept');
  a.state.effort = a.state.effortPick = 'xhigh';
  a.selectModel('b');
  assert.equal(a.state.effort, 'none', 'picked but not offered: the default');
  a.selectModel('a');
  assert.equal(a.state.effort, 'xhigh', 'back on a model that offers it: the pick again');
});
test('the model stays put while a reply runs', () => {
  const a = withModels(app()); a.state.busy = true;
  a.selectModel('b');
  assert.equal(a.state.cfg.model, 'a');
});
test('the model note warns of the load and the resend only while a switch is pending', async () => {
  const a = withModels(app()); a.state.lastModel = 'a';
  a.renderModelNote();
  assert.equal(a.el.modelNote.hidden, true, 'the model the server has');
  a.selectModel('b'); a.renderModelNote();
  assert.equal(a.el.modelNote.hidden, false);
  assert.equal(a.el.modelNote.textContent, 'Your next message will wait while the server loads b.');
  a.state.messages = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }, { role: 'user', content: 'more' }];
  a.state.context.used = 12345; a.renderModelNote();
  assert.equal(a.el.modelNote.textContent, 'Your next message will wait while the server loads b and reprocesses the chat so far (~12.3k tokens).');
  a.selectModel('a'); a.renderModelNote();
  assert.equal(a.el.modelNote.hidden, true, 'switched back before sending');
  a.selectModel('b');
  await a.runTurn();
  assert.deepEqual([a.state.lastModel, a.el.modelNote.hidden], ['b', true], 'b answered: it is loaded now');
});
test('a waiting request says what it waits on: a switch, then the load and the prompt from the model status', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const statuses = ['loading', 'loading', 'loaded'];
  let polls = 0;
  const a = withModels(app([], null, { listModels: async () => { polls++; return [{ id: 'b', status: statuses.shift() }]; } }));
  a.state.lastModel = 'a';
  a.state.models[1].status = 'unloaded';
  const shown = [];
  const view = { waiting: (text) => shown.push(text) };
  a.showWaiting(view, 'a');
  assert.deepEqual(shown, [], 'already loaded, and no status to poll');
  const stop = a.showWaiting(view, 'b');
  assert.deepEqual(shown, ['Switching to b…']);
  t.mock.timers.tick(500); await flush();
  assert.equal(shown.at(-1), 'Loading b…');
  for (let i = 0; i < 4; i++) { t.mock.timers.tick(1000); await flush(); }
  assert.equal(shown.at(-1), 'Reading the prompt…');
  assert.equal(polls, 3, 'loaded: no more polls');
  stop();
  const stopEarly = a.showWaiting(view, 'b');
  stopEarly();
  t.mock.timers.tick(5000); await flush();
  assert.equal(polls, 3, 'first output before the first poll: never polled');
});
test('New Session starts over on the same connection, model and learned limits', () => {
  let cleared = 0, reset = 0, clearedWeb = 0;
  const a = withModels(app([], null, {
    createPaneManager: () => ({ clear() { cleared++; }, count: 0 }),
    resetFrames: () => { reset++; },
    clearWebSnapshots: () => { clearedWeb++; },
  }));
  a.state.messages = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }];
  a.adoptCompaction('quiet');
  a.state.chainHead = { id: 'resp_1', sent: 2, held: 10 };
  a.state.context.used = 500; a.state.context.max = 8000;
  a.state.toolImages = false;
  a.state.modelsUsed.add('a');
  a.state.inline.set('w', {}); a.state.mirrors.set('w', 'w-pane'); a.state.drafts.set('draft', {});
  a.newSession();
  assert.deepEqual([a.state.messages.length, a.state.compaction, a.state.chainHead, a.state.context.used], [0, null, null, null]);
  assert.deepEqual([a.state.modelsUsed.size, a.state.inline.size, a.state.mirrors.size, a.state.drafts.size], [0, 0, 0, 0]);
  assert.deepEqual([cleared, reset, clearedWeb], [1, 1, 1]);
  assert.deepEqual([a.state.cfg.model, a.state.effort, a.state.context.max, a.state.toolImages], ['a', 'medium', 8000, false]);
  a.state.busy = true; a.state.messages = [{ role: 'user', content: 'hi' }];
  a.newSession();
  assert.equal(a.state.messages.length, 1, 'not while a reply runs');
});
