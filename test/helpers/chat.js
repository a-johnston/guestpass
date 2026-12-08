// Real chat wiring against a small DOM stand-in and controlled I/O.
import { createChat } from '../../js/chat.js';
import { buildRequest, sendableHistory } from '../../js/requests.js';
import { compactHistory } from '../../js/compact.js';

export const reply = (extra = {}) => ({ content: 'done', reasoning: '', toolCalls: [], usage: { total_tokens: 700 }, finishReason: 'stop', stored: false, ...extra });

export function node(textContent = '') {
  const el = {
    value: '', className: '', textContent, hidden: false, dataset: {}, style: {}, children: [], listeners: {},
    scrollHeight: 0, scrollTop: 0, clientHeight: 0, offsetHeight: 0,
    setAttribute() {}, focus() {},
    addEventListener(type, handler) { this.listeners[type] = handler; },
    querySelector(selector) {
      return this.children.find((child) => child.classList.contains(selector.slice(1)))
        ?? this.children.map((child) => child.querySelector(selector)).find(Boolean);
    },
    remove() {
      if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
      this.parent = null;
    },
    append(...children) {
      for (let child of children) {
        if (typeof child === 'string') child = node(child);
        child.remove();
        child.parent = this;
        this.children.push(child);
      }
    },
    replaceChildren(...children) {
      for (const child of [...this.children]) child.remove();
      this.append(...children);
    },
  };
  el.classList = {
    contains: (name) => el.className.split(' ').includes(name),
    add: (name) => { if (!el.classList.contains(name)) el.className = `${el.className} ${name}`.trim(); },
    remove: (name) => { el.className = el.className.split(' ').filter((c) => c !== name).join(' '); },
    toggle: (name, on) => { if (on) el.classList.add(name); else el.classList.remove(name); },
  };
  return el;
}

export function app(responses = [], onTool = null, { navigator, mount = false, resetFrames, ...extra } = {}) {
  const requests = [], executed = [], restored = [], frames = new Map(), nodes = new Map();
  const get = (id) => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); };
  const document = { getElementById: get, createElement: () => node(), addEventListener() {} };
  const removeFrame = (id) => { frames.get(id)?.iframe.remove(); frames.delete(id); };
  let compactionRuns = 0;
  const chat = createChat({
    document, window: { navigator, addEventListener() {} },
    services: {
      compactHistory: (...args) => { compactionRuns++; return compactHistory(...args); },
      renderMarkdown: (el, text) => { el.textContent = text; }, mediaRow: () => node(), scheduleFrame() {},
      createTray: () => ({ async ready() {}, take: () => [], restore: (parts) => restored.push(...parts) }),
      createPaneManager: () => ({ has: () => false, ids: () => [], count: 0, clear() {} }),
      frameRegistry: {
        createFrame: (id, html, options) => { removeFrame(id); const iframe = node(); frames.set(id, { iframe, html, options }); return iframe; },
        getFrame: (id) => frames.get(id), removeFrame,
        resetFrames: () => { for (const id of frames.keys()) removeFrame(id); resetFrames?.(); },
      },
      streamChat: async (req) => {
        requests.push(structuredClone(req.body));
        const next = responses.shift();
        if (next instanceof Error) throw next;
        return typeof next === 'function' ? next(req) : next || reply();
      },
      runTool: async (name, args, ui) => {
        executed.push(name);
        if (onTool) await onTool(name, args, executed.length, ui);
        return name === 'recall' ? ui.recall(JSON.parse(args)) : 'ran';
      },
      ...extra,
    },
  });
  const { state, composer, connection, context, turn } = chat;
  const el = {
    messages: get('messages'), draftHost: get('widget-drafts'), prompt: get('prompt'), queue: get('queue'),
    status: get('status'), toolStatus: get('tool-status'), modelNote: get('model-note'),
    ctx: get('ctx'), ctxHint: get('ctx-compact-hint'), clearMedia: get('clear-media'),
  };
  if (!mount) composer.wire();
  return {
    ...chat, el, runTurn: turn.run, stop: composer.stop, autosize: composer.autosize,
    submit: async (text) => { el.prompt.value = text; await get('composer').listeners.submit({ preventDefault() {} }); },
    sendableHistory: (from, toolsOn) => sendableHistory(state, from, toolsOn), buildRequest: () => buildRequest(state),
    adoptCompaction: context.adoptCompaction, clearMedia: context.clearMedia, updateClearMedia: context.updateClearMedia,
    selectModel: connection.selectModel, renderModelPicker: connection.renderModelPicker,
    renderModelNote: connection.renderModelNote, showWaiting: connection.showWaiting,
    requests, executed, restored, frames,
    get compactionRuns() { return compactionRuns; },
    get notices() { return el.messages.children.filter((n) => n.classList.contains('notice')).map((n) => n.textContent); },
    get views() {
      return el.messages.children.filter((n) => n.classList.contains('assistant')).map((root) => ({
        root, text: root.children[1].textContent, widgets: root.children[2].children.filter((n) => n.classList.contains('widget')),
      }));
    },
    get inlineCount() { return this.views.flatMap((view) => view.widgets).length; },
  };
}
