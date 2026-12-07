import { test } from 'node:test';
import assert from 'node:assert/strict';

// frames.js listens for frame messages at import; tools.js only needs that to not throw here.
globalThis.window ??= { addEventListener() {} };
const { runTool, TOOL_DEFS } = await import('../js/tools.js');

test('recall definition and dispatch', async () => {
  const def = TOOL_DEFS.find((d) => d.function.name === 'recall')?.function;
  assert.ok(def);
  assert.equal(def.parameters.required, undefined);
  assert.deepEqual(Object.keys(def.parameters.properties), ['id', 'search', 'page']);
  assert.equal(await runTool('recall', { id: 'r1' }, { recall: (a) => a.id }), 'r1');
});

test('web_fetch is offered without vision and dispatches separately from widgets', async () => {
  const { toolDefs, RENDER_TOOLS } = await import('../js/tools.js');
  assert.ok(toolDefs({ vision: false }).some((d) => d.function.name === 'web_fetch'));
  assert.equal(RENDER_TOOLS.has('web_fetch'), false);
  assert.match(await runTool('web_fetch', '{"id":"not-a-response"}', {}), /unknown or expired web response id/);
});

test('page renders and edits reject copied history placeholders before touching a page', async () => {
  const { OMITTED_MARKER, compactHistory } = await import('../js/compact.js');
  const history = (name, args) => [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c', type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
    { role: 'tool', tool_call_id: 'c', content: 'Edited "doom" (lines 1-2); reloaded.' },
  ];
  const page = compactHistory(history('inline', { id: 'doom', html: 'x'.repeat(20000) }), { window: 1800 });
  const edit = compactHistory(history('edit', { id: 'doom', start: 1, end: 2, new: 'x'.repeat(20000) }), { window: 1800 });
  const pageArgs = JSON.parse(page.messages[1].tool_calls[0].function.arguments);
  const editArgs = JSON.parse(edit.messages[1].tool_calls[0].function.arguments);
  assert.ok(pageArgs.html.includes(OMITTED_MARKER));
  assert.ok(editArgs.new.includes(OMITTED_MARKER));
  for (const [name, args] of [['inline', pageArgs], ['pane', pageArgs], ['edit', editArgs]]) {
    assert.match(await runTool(name, args, {}), /history placeholder, not page source/);
  }
});

test('edit rejects placeholder replacements even without an existing page', async () => {
  assert.match(await runTool('edit', { id: 'doom', start: 1, new: '[not page source: edit of lines 1–2]' }, {}), /history placeholder, not page source/);
});

const inlineDef = TOOL_DEFS.find((d) => d.function.name === 'inline').function;

test('inline requires an id and no longer takes a height', () => {
  assert.deepEqual(inlineDef.parameters.required, ['id', 'html']);
  assert.equal(inlineDef.parameters.properties.height, undefined);
});

test('draft mode renders hidden, cannot be exposed by a normal render, and can be queued or discarded', async () => {
  const ops = [], drafts = new Map(), live = new Map();
  const ui = {
    drafts: {
      has: (id) => drafts.has(id), render: (w) => drafts.set(w.id, w), remove: (id) => drafts.delete(id),
      publish: (id) => ops.push(id),
    },
    inline: { has: (id) => live.has(id) }, mountInline: (w) => live.set(w.id, w),
    panes: { has: (id) => id === 'side' },
  };
  const args = { id: 'demo', title: 'Demo', html: '<p>hi</p>' };
  assert.equal(inlineDef.parameters.properties.draft.type, 'boolean');
  assert.match(await runTool('inline', { ...args, draft: 'true' }, ui), /^Error:.*boolean/);
  assert.equal(live.size, 0);
  assert.match(await runTool('inline', { ...args, draft: true }, ui), /Rendered hidden draft "demo"/);
  assert.deepEqual(drafts.get('demo'), args);
  assert.match(await runTool('inline', args, ui), /^Error:.*hidden draft/);
  assert.match(await runTool('pane', args, ui), /^Error:.*hidden draft/);
  assert.match(await runTool('inline', { ...args, id: 'side', draft: true }, ui), /^Error:.*open as a pane/);
  assert.match(await runTool('publish', args, ui), /^Queued draft "demo"/);
  assert.deepEqual(ops, ['demo']);
  assert.equal(live.size, 0);
  assert.equal(await runTool('close', args, ui), 'Discarded draft "demo".');
  assert.match(await runTool('publish', args, ui), /^Error: no hidden draft/);
  assert.match(await runTool('inline', args, ui), /^Rendered widget "demo"/);
  assert.match(await runTool('inline', { ...args, draft: true }, ui), /^Error:.*already visible/);
});

test('inline without a usable id is refused instead of getting a made-up one', async () => {
  const mounted = [];
  const ui = { mountInline: (w) => mounted.push(w), inline: { has: () => false }, panes: { has: () => false } };
  for (const id of [undefined, '', '   ']) {
    assert.equal(await runTool('inline', { id, html: '<p>hi</p>' }, ui), 'Error: "id" is required.');
  }
  assert.equal(mounted.length, 0);
});

test('read_console says whether a silent page has loaded, and whether it has logged errors', async () => {
  const { createFrame, getFrame, removeFrame } = await import('../js/frames.js');
  const had = globalThis.document;
  globalThis.document = { createElement: () => ({ setAttribute() {}, remove() {} }) };
  try {
    createFrame('quiet', '<p>hi</p>');
    const f = getFrame('quiet');
    assert.equal(await runTool('read_console', { id: 'quiet' }, {}), '(no new console output; the page is still loading)');
    f.ready = true;
    assert.equal(await runTool('read_console', { id: 'quiet', wait: 100 }, {}), '(no new console output after 100 ms; the page has loaded, with no errors)');
    f.logs.push({ level: 'error', text: 'Uncaught boom' }, { level: 'log', text: 'hi' });
    assert.match(await runTool('read_console', { id: 'quiet' }, {}), /\[error\] Uncaught boom\n\[log\] hi$/);
    assert.equal(await runTool('read_console', { id: 'quiet' }, {}), '(2 earlier lines already read)\n(no new console output; the page has loaded; it has logged 1 error)');
  } finally {
    removeFrame('quiet');
    globalThis.document = had;
  }
});
