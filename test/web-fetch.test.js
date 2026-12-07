import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker as NodeWorker } from 'node:worker_threads';
import { runInNewContext } from 'node:vm';
import { runWebFetch, clearWebSnapshots } from '../js/web-fetch.js';

const url = 'https://example.com/data';
const responseId = (output) => output.match(/^web-\d+/)?.[0];
const body = (output) => output.split('\n').slice(2).join('\n');

// Run the actual srcdoc program with a stub network and message channel; no external services.
function stubBrowser(t, reply) {
  const attrs = {}, requests = [], listeners = new Set();
  const parent = { postMessage(data, target) {
    assert.equal(target, 'https://guestpass.example');
    for (const fn of listeners) fn({ source: frame.contentWindow, origin: 'null', data });
  } };
  const frame = {
    setAttribute: (key, value) => { attrs[key] = value; },
    addEventListener: (_, fn) => { frame.load = fn; },
    remove() { frame.removed = true; },
    contentWindow: { postMessage(data) {
      // Unrelated frames can't complete the request, even if they have opaque origins.
      for (const fn of listeners) fn({ source: {}, origin: 'null', data: { error: 'forged' } });
      frame.receive({ data, source: parent, origin: 'https://guestpass.example' });
    } },
  };
  const globals = { window: globalThis.window, document: globalThis.document, Worker: globalThis.Worker };
  t.after(() => Object.assign(globalThis, globals));
  globalThis.window = {
    addEventListener: (_, fn) => listeners.add(fn),
    removeEventListener: (_, fn) => listeners.delete(fn),
  };
  globalThis.document = {
    createElement: (tag) => { assert.equal(tag, 'iframe'); return frame; },
    body: { append(f) {
      frame.removed = false;
      runInNewContext(f.srcdoc.match(/<script>(.*)<\/script>/s)[1], {
        parent, setTimeout, clearTimeout, AbortController, TextDecoder,
        window: { addEventListener: (_, fn) => { frame.receive = fn; }, removeEventListener() {} },
        fetch: (target, options) => { requests.push({ target, options }); return reply(); },
      });
      f.load();
    } },
  };
  // Bridge the browser Worker API to a real, separately scheduled Node worker.
  globalThis.Worker = class {
    constructor(script) {
      this.inner = new NodeWorker(`
        const { parentPort, workerData } = require('node:worker_threads');
        const self = { postMessage: data => parentPort.postMessage(data) };
        require('node:vm').runInNewContext(require('node:fs').readFileSync(new URL(workerData), 'utf8'), { self });
        parentPort.on('message', data => self.onmessage({ data }));
      `, { eval: true, workerData: script.href });
      this.inner.on('message', (data) => this.onmessage({ data }));
      this.inner.on('error', () => this.onerror({ preventDefault() {} }));
    }
    postMessage(data) { this.inner.postMessage(data); }
    terminate() { this.inner.terminate(); }
  };
  return { requests, attrs, frame, listeners };
}

test('anonymous sandbox GET returns HTTP errors as text; paging reads the same response', async (t) => {
  const text = 'a'.repeat(5999) + '🌤️' + 'b'.repeat(18000);
  const { requests, attrs, frame, listeners } = stubBrowser(t, () => new Response(text, { status: 404 }));
  const first = await runWebFetch({ url: `${url}#not-sent` });
  const id = responseId(first);
  assert.ok(id);
  assert.match(first, /HTTP 404 · text\/plain/);
  assert.equal(attrs.sandbox, 'allow-scripts');
  assert.equal(attrs.referrerpolicy, 'no-referrer');
  assert.equal(frame.removed, true);
  assert.equal(listeners.size, 0);
  const [{ target, options: { signal, ...options } }] = requests;
  assert.equal(target, url);
  assert.ok(signal.aborted);
  assert.deepEqual({ ...options }, {
    method: 'GET', mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store',
  });
  assert.equal(body(first), text.slice(0, 6001)); // keep the surrogate pair intact
  let result = first, read = body(first);
  while (/offset=(\d+)/.test(result)) {
    const offset = Number(result.match(/offset=(\d+)/)[1]);
    result = await runWebFetch({ id, offset });
    read += body(result);
  }
  assert.equal(text, read);
  assert.equal(requests.length, 1);
});

test('byte cap, exact-cap response, binary, and browser/network error are distinct', async (t) => {
  const limit = 256 * 1024;
  let make = () => new Response('a'.repeat(limit - 1) + '🌤', { headers: { 'content-type': 'text/plain' } });
  stubBrowser(t, () => make());
  const capped = await runWebFetch({ url });
  assert.match(capped, /body capped at 256 KiB/);
  assert.equal(body(await runWebFetch({ id: responseId(capped), offset: limit - 2 })), 'a');
  make = () => new Response('a'.repeat(limit));
  assert.doesNotMatch(await runWebFetch({ url }), /capped/);
  make = () => new Response(new Uint8Array([0xff]), { headers: { 'content-type': 'image/png' } });
  assert.match(await runWebFetch({ url }), /HTTP 200 · image\/png: this is not a supported text response/);
  make = () => { throw new TypeError('Failed to fetch'); };
  assert.match(await runWebFetch({ url }), /browser policy such as CORS, a redirect, or a network error/);
});

test('regex can search on fetch, merge nearby context, and resume without requesting again', async (t) => {
  const text = 'Weather WEATHER\n' + 'x'.repeat(220) + ('WEATHER\n'.repeat(15)) + 'x'.repeat(10000);
  const { requests } = stubBrowser(t, () => new Response(text));
  const first = await runWebFetch({ url, find: '^weather| WEATHER', flags: 'im' });
  assert.match(first, /2 snippet\(s\)/);
  assert.match(first, /line 1 \[0, 7\), line 1 \[7, 15\)/);
  const offset = Number(first.match(/offset=(\d+)/)[1]);
  const id = responseId(first);
  const next = await runWebFetch({ id, find: '^weather| WEATHER', flags: 'im', offset });
  assert.match(next, /line 13 \[/);
  assert.doesNotMatch(next, /Continue scanning/);
  assert.match(await runWebFetch({ id, find: 'not present' }), /No matches/);
  const zero = await runWebFetch({ id, find: '(?=.)' });
  assert.match(zero, /line 1 \[0, 0\), line 1 \[1, 1\)/);
  assert.match(zero, /offset=12/);
  assert.ok(first.length < 8000);
  assert.equal(requests.length, 1);
});

test('regex watchdog terminates a stalled worker and leaves the response readable', async (t) => {
  stubBrowser(t, () => new Response('data'));
  const id = responseId(await runWebFetch({ url }));
  let terminated = false;
  globalThis.Worker = class { postMessage() {} terminate() { terminated = true; } };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = runWebFetch({ id, find: 'data' });
  t.mock.timers.tick(1500);
  assert.match(await result, /regex search timed out/);
  assert.equal(terminated, true);
  assert.equal(body(await runWebFetch({ id })), 'data');
});

test('invalid options and URLs fail before fetching; oldest response ids expire', async (t) => {
  const { requests } = stubBrowser(t, () => new Response('data'));
  for (const bad of ['http://example.com', 'file:///tmp/file', 'https://localhost', 'https://127.1',
    'https://[::1]', 'https://foo.home.arpa', 'https://name:pass@example.com']) {
    assert.match(await runWebFetch({ url: bad }), /^Error: expected an HTTPS URL/);
  }
  assert.match(await runWebFetch({ url, find: '(' }), /^Error: invalid regex/);
  assert.match(await runWebFetch({ url, find: 'a', flags: 'ii' }), /^Error: invalid regex/);
  assert.match(await runWebFetch({ url, id: 'web-1' }), /^Error: supply exactly one/);
  assert.match(await runWebFetch({ url, offset: -1 }), /^Error: offset/);
  assert.equal(requests.length, 0);
  const first = responseId(await runWebFetch({ url }));
  let last;
  for (let i = 0; i < 8; i++) last = responseId(await runWebFetch({ url }));
  assert.match(await runWebFetch({ id: first }), /^Error: unknown or expired/);
  assert.equal(body(await runWebFetch({ id: last })), 'data');
});

test('clearing saved web responses makes old IDs unreadable', async (t) => {
  stubBrowser(t, () => new Response('data'));
  const id = responseId(await runWebFetch({ url }));
  assert.ok(id);
  clearWebSnapshots();
  assert.match(await runWebFetch({ id }), /^Error: unknown or expired/);
  assert.notEqual(responseId(await runWebFetch({ url })), id);
});
