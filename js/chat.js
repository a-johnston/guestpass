import { normalizeBaseUrl } from './config.js';
import { clearWebSnapshots } from './web-fetch.js';
import { createPaneManager } from './panes.js';
import { sessionToMarkdown } from './session.js';
import { mergeContent, userContent } from './content.js';
import { createDom } from './dom.js';
import { createComposer } from './composer.js';
import { createConnection } from './connection.js';
import { createContextView } from './context-view.js';
import { createTranscript } from './transcript.js';
import { createTurn } from './turn.js';
import { createWidgets } from './widgets.js';

/** Builds one in-memory chat. mount() binds page events and connects to the server. */
export function createChat({ shared = {}, window = globalThis.window,
  document = window.document, services = {},
} = {}) {
  const { $, h, copyText } = createDom(document, window?.navigator?.clipboard);

  // All state lives in memory only. Nothing is written to localStorage/sessionStorage/cookies,
  // and the address bar only changes when the user presses Connect. So leaving the page loses the
  // chat (it asks first), and New Session starts over on the same connection.
  const state = {
    cfg: { apiKey: '', model: '', system: '', ...shared, baseUrl: normalizeBaseUrl(shared.baseUrl) },
    // Optional request features. Each is on until the server rejects a request because of it;
    // then it is dropped for the rest of the session (see FALLBACKS).
    toolsSupported: true,
    sendReasoning: true, // reasoning_content on assistant messages (see thinkingMode)
    thinkingMode: 'all', // at compaction: 'turn' keeps only the current turn; 'all' keeps every turn
    requestUsage: true, // stream_options.include_usage, for the context counter
    toolImages: true, // images inside tool results; off: sent in a user message after them
    // From the selected /models entry and /props. vision: null = not reported (tried until rejected).
    caps: { vision: null, documents: false, basalt: false },
    /** The server's model list (see listModels); state.cfg.model is the selected id. */
    models: [],
    server: { props: null, status: null }, // /props and /v1/status, fetched at connect
    effort: null, // reasoning effort sent with each request; null when the model offers no choice
    effortPick: null, // the effort the user chose: kept across models that offer it
    // The model the server last answered with (at connect: the one its list says is loaded, else
    // the chosen one). Choosing another means a load and a full resend: see renderModelNote.
    lastModel: null,
    modelsUsed: new Set(), // for the saved session's header
    context: { used: null, max: null, reported: false, floor: 0 },
    compaction: null, // {messages, upTo}: independent send-shape snapshot; local history stays whole
    // Which API the server speaks, detected per connection: 'responses' until /responses turns out
    // to be missing. chain: whether it keeps responses for previous_response_id (null = not known yet).
    api: { dialect: 'responses', chain: null },
    // The last response the server keeps: the next request sends only messages from index `sent`
    // on. held estimates the context the server holds (see shouldCompact). Null: send everything.
    /** @type {{id:string, sent:number, held:number} | null} */
    chainHead: null,
    conn: 'pending', // model list: 'pending' (messages queue) | 'ok' | 'failed'
    messages: [],
    busy: false,
    stream: null, // AbortController of the in-flight completion request
    stopRequested: false, // Stop: end the run
    interrupt: false, // Send now: end the current stream, then continue with the queue
    /** Messages typed during a run; delivered at the next model call. @type {{text:string, parts:object[], el:HTMLElement}[]} */
    queue: [],
  };

  const el = {
    messages: $('messages'),
    draftHost: $('widget-drafts'),
    empty: $('empty'),
    prompt: $('prompt'),
    stop: $('stop-btn'),
    queue: $('queue'),
    status: $('status'),
    connPop: $('conn-pop'),
    connText: $('conn-text'),
    connRetry: $('conn-retry'),
    connOptions: $('conn-options'),
    modelSelect: $('model-select'),
    effortField: $('effort-field'),
    effortSelect: $('effort-select'),
    toolStatus: $('tool-status'),
    modelNote: $('model-note'),
    ctx: $('ctx'),
    ctxPop: $('ctx-pop'),
    ctxUsed: $('ctx-used'),
    ctxSpeed: $('ctx-speed'),
    ctxHint: $('ctx-compact-hint'),
    clearMedia: $('clear-media'),
    newSession: $('new-session'),
    newSessionHint: $('new-session-hint'),
    panesShow: $('panes-show'),
    resizer: $('resizer'),
    aside: $('panes'),
  };

  const panes = (services.createPaneManager ?? createPaneManager)({
    aside: el.aside,
    tabs: $('pane-tabs'),
    body: $('pane-body'),
    onChange: () => {
      el.panesShow.hidden = panes.count === 0 || panes.visible;
      el.resizer.hidden = !panes.visible;
    },
  });

  // Views hold their own DOM state; the turn loop coordinates them and the session history.
  const widgets = createWidgets({ panes, draftHost: el.draftHost, h,
    frameRegistry: services.frameRegistry,
    followScroll: () => transcript.followScroll(),
  });
  const transcript = createTranscript({ messages: el.messages, empty: el.empty, h, copyText,
    runPreview: widgets.runPreview, openPreview: widgets.openPreview,
    renderMarkdown: services.renderMarkdown, mediaRow: services.mediaRow, scheduleFrame: services.scheduleFrame,
  });
  const context = createContextView({ state, el, notice: transcript.notice, compact: services.compactHistory });
  const connection = createConnection({ state, el, h, notice: transcript.notice, updateContext: context.updateContext,
    listModels: services.listModels, fetchProps: services.fetchProps, fetchStatus: services.fetchStatus,
    onStatusChange: () => composer.updatePlaceholder(),
    onReady: () => { if (state.queue.length && !state.busy) turn.run(); },
  });
  const composer = createComposer({ state, el, $, h, document, createTray: services.createTray,
    onSubmit: transcript.resumeFollowing,
    onBusyChange: connection.renderModelPicker,
    submitNow: (text, parts) => { pushUser(text, parts); turn.run(); },
    runTurn: () => turn.run(),
  });
  const turn = createTurn({ state, context, transcript, widgets, composer, connection, pushUser,
    streamChat: services.streamChat, runTool: services.runTool,
  });

  const hasChat = () => state.messages.length > 0 || state.queue.length > 0 || panes.count > 0;
  const unsaved = () => hasChat() || composer.hasDraft;

  function mount() {
    $('app').hidden = false;
    composer.wire();
    wireLayout();
    transcript.wireScrollFollow();
    wireSaveShortcut();
    connection.wire(wirePopover);
    wireContextDetails();
    const connecting = connection.connect();
    el.prompt.focus();
    return connecting;
  }

  /** Adds a user message; consecutive user messages are merged in the API history (some chat templates require alternation). */
  function pushUser(text, parts = []) {
    transcript.addUserMessage(text, parts);
    const content = userContent(text, parts);
    const last = state.messages.at(-1);
    if (last?.role === 'user') last.content = mergeContent(last.content, content);
    else state.messages.push({ role: 'user', content });
    context.updateClearMedia();
  }

  const popovers = [];

  /** btn toggles pop, one popover open at a time; outside clicks and Esc close it. Returns setOpen. */
  function wirePopover(btn, pop, onOpen) {
    const setOpen = (open) => {
      if (open) {
        popovers.forEach((other) => other !== setOpen && other(false));
        onOpen?.();
      }
      pop.hidden = !open;
      btn.setAttribute('aria-expanded', String(open));
    };
    popovers.push(setOpen);
    btn.addEventListener('click', (e) => { e.stopPropagation(); setOpen(pop.hidden); });
    document.addEventListener('click', (e) => { if (!pop.hidden && !pop.contains(e.target)) setOpen(false); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !pop.hidden) { setOpen(false); btn.focus(); } });
    return setOpen;
  }

  /** The counter toggles the context details. */
  function wireContextDetails() {
    const setOpen = wirePopover(el.ctx, el.ctxPop, () => { context.renderContextDetails(); armNewSession(false); });
    // Closing after Compact leaves its notice in the chat in view.
    el.clearMedia.addEventListener('click', () => { context.clearMedia(); setOpen(false); });
    // Nothing keeps a chat, so with one to lose the first click only asks again.
    el.newSession.addEventListener('click', () => {
      if (state.busy) return;
      if (hasChat() && !newSessionArmed) return armNewSession(true);
      newSession();
      setOpen(false);
    });
    el.ctxPop.addEventListener('change', (e) => {
      if (e.target.name === 'think-mode') state.thinkingMode = e.target.value;
    });
  }

  let newSessionArmed = false;

  /** New Session's button, or (armed) its confirmation that this chat will be lost. */
  function armNewSession(armed) {
    newSessionArmed = armed;
    el.newSession.classList.toggle('danger', armed);
    el.newSession.textContent = armed ? 'Discard Chat' : 'New Session';
    el.newSessionHint.textContent = armed ? 'It isn’t saved anywhere: ⌘/Ctrl+S saves it first.' : '';
  }

  /**
   * Starts over on the same connection, model and settings: the chat, queue, widgets, panes,
   * shared store and saved web responses go. A message being written stays. Not while a reply runs.
   */
  function newSession() {
    if (state.busy) return;
    composer.takeQueue();
    widgets.reset();
    (services.clearWebSnapshots ?? clearWebSnapshots)();
    state.messages = [];
    state.compaction = null;
    state.chainHead = null;
    state.context.used = null;
    state.modelsUsed = new Set();
    transcript.reset();
    context.reset();
    connection.renderModelNote(); // no chat left to reprocess
    el.prompt.focus();
  }

  function wireSaveShortcut() {
    // Only reaches us when focus is in this page; keys pressed inside a widget or pane frame stay there.
    window.addEventListener('keydown', (e) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 's') return;
      e.preventDefault(); // never fall through to the browser's "Save Page As"
      if (state.messages.length) saveSession();
    });
  }

  function saveSession() {
    const md = sessionToMarkdown(state.messages, { model: [...state.modelsUsed].join(', ') || state.cfg.model, system: state.cfg.system });
    const url = URL.createObjectURL(new Blob([md], { type: 'text/markdown' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: 'session.md' });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function wireLayout() {
    el.panesShow.addEventListener('click', () => panes.show());
    $('panes-hide').addEventListener('click', () => panes.hide());

    el.resizer.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      el.resizer.setPointerCapture(e.pointerId);
      document.body.classList.add('resizing');
      const move = (ev) => {
        const w = Math.min(Math.max(window.innerWidth - ev.clientX, 280), window.innerWidth - 320);
        document.documentElement.style.setProperty('--pane-width', `${w}px`);
      };
      const up = () => {
        document.body.classList.remove('resizing');
        el.resizer.removeEventListener('pointermove', move);
        el.resizer.removeEventListener('pointerup', up);
      };
      el.resizer.addEventListener('pointermove', move);
      el.resizer.addEventListener('pointerup', up);
    });
  }

  return { mount, unsaved, state, pushUser, newSession, composer, connection, context, turn };
}
