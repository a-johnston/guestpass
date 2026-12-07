import { readShareFromHash, normalizeBaseUrl, buildShareLink } from './config.js';
import { listModels, streamChat, GenerationLoopError, fetchProps, fetchStatus, capabilitiesFrom, chainRecovery, connectionLabel, effortLabel } from './api.js';
import { toolDefs, TOOL_SYSTEM_HINT, RENDER_TOOLS, runTool, sanitizeId } from './tools.js';
import { createFrame, removeFrame, getFrame, resetFrames } from './frames.js';
import { clearWebSnapshots } from './web-fetch.js';
import { createPaneManager } from './panes.js';
import { renderMarkdown } from './markdown.js';
import { sessionToMarkdown, formatDuration, formatSeconds } from './session.js';
import { prepareHistory, mergeContent, coalesceMessages, userContent, clearableSummary, markCleared, estimateTokens } from './content.js';
import { normalizeToolIds } from './items.js';
import { buildResponsesBody } from './responses.js';
import { pickImageMime, canEncodeWebp } from './media.js';
import { createAttachmentTray, mediaRow } from './attachments.js';
import { fallbackFor } from './fallbacks.js';
import { compactHistory, shouldCompact, learnWindow, COMPACTION } from './compact.js';
import { runRecall } from './recall.js';

const MAX_TOOL_ROUNDS = 25; // granular tools (edit/read) take more rounds; Continue resumes past it
const MAX_CONSECUTIVE_LOOPS = 3; // the original loop plus two automatic retries
const LOOP_RECOVERY_PROMPT = 'Harness: Looping detected; the previous response was cut off. Continue the task without repeating the previous text.';

/** One-click prompts on the empty chat; each exercises a different part of the tool set. */
const STARTER_PROMPTS = [
  'Generate an SVG of a pelican riding a bicycle',
  'Plot a sine wave with sliders for amplitude and frequency',
  'Build a small snake game in a side pane',
  'Make a color picker widget that changes the background of a second widget',
];
const PROMPT_MAX_PX = 240;
const $ = (id) => document.getElementById(id);

// The page has two faces: without a `#<payload>` link it is a link builder; with one it is the chat.
// All state lives in memory only. Nothing is written to localStorage/sessionStorage/cookies,
// and the address bar only changes when the user presses Connect. So leaving the page loses the
// chat (it asks first), and New Session starts over on the same connection.
const state = {
  cfg: { baseUrl: '', apiKey: '', model: '', system: '' },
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
  charsPerToken: 4, // streamed chars per output token, calibrated from usage; for live estimates
  messages: [],
  busy: false,
  stream: null, // AbortController of the in-flight completion request
  stopRequested: false, // Stop: end the run
  interrupt: false, // Send now: end the current stream, then continue with the queue
  /** Messages typed during a run; delivered at the next model call. @type {{text:string, parts:object[], el:HTMLElement}[]} */
  queue: [],
  /** Inline widgets by id, so re-rendering an id replaces the old one. @type {Map<string, {card:HTMLElement, chip:{note:Function}|null}>} */
  inline: new Map(),
  drafts: new Map(), // hidden widgets by id, kept available across turns
  /** Panes the user opened from a widget (⧉), by widget id: they follow its new source. @type {Map<string, string>} */
  mirrors: new Map(),
};

const el = {
  messages: $('messages'),
  draftHost: $('widget-drafts'),
  empty: $('empty'),
  prompt: $('prompt'),
  send: $('send-btn'),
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
  cfgStatus: $('cfg-status'),
  resizer: $('resizer'),
  aside: $('panes'),
};

const panes = createPaneManager({
  aside: el.aside,
  tabs: $('pane-tabs'),
  body: $('pane-body'),
  onChange: () => {
    el.panesShow.hidden = panes.count === 0 || panes.visible;
    el.resizer.hidden = !panes.visible;
  },
});

// ---------------------------------------------------------------- startup

const LEAVE_WARNING = 'Leave this chat? It isn’t saved anywhere, so it and its pages will be lost. ⌘/Ctrl+S saves it as session.md first.';
let leaving = false; // the user already agreed to lose the chat: don't ask again on the way out

/** Whether there's a conversation to lose: nothing outlives the page. */
const hasChat = () => state.messages.length > 0 || state.queue.length > 0 || panes.count > 0;
/** Whether leaving loses anything, counting a message still being written. */
const unsaved = () => hasChat() || !!el.prompt.value.trim() || tray?.count > 0;

function init() {
  // Connect, Back/Forward, or pasting another link into this tab: start over with the new hash.
  // Declined, the address bar goes back to the link this chat runs on.
  const here = location.href;
  window.addEventListener('hashchange', () => {
    if (unsaved() && !confirm(LEAVE_WARNING)) return history.replaceState(null, '', here);
    leaving = true;
    location.reload();
  });
  // Closing the tab, reloading or following a link away: the browser asks, in its own words.
  window.addEventListener('beforeunload', (e) => {
    if (leaving || !unsaved()) return;
    e.preventDefault();
    e.returnValue = true; // browsers before the preventDefault() form
  });

  let shared = null;
  let linkError = null;
  try {
    shared = readShareFromHash(location.hash);
  } catch (e) {
    linkError = e;
  }

  if (!shared) {
    $('setup').hidden = false;
    wireSetup();
    if (linkError) showSetupStatus('error', linkError.message);
    $('cfg-baseurl').focus();
    return;
  }

  $('app').hidden = false;
  state.cfg = { ...state.cfg, ...shared, baseUrl: normalizeBaseUrl(shared.baseUrl) };
  wireComposer();
  wireLayout();
  wireScrollFollow();
  wireSaveShortcut();
  wireConnectionDetails();
  wireContextDetails();
  connect();
  el.prompt.focus();
}

const CONNECT_TIMEOUT_MS = 10000;
let connectNotice = null; // the failure notice with a Retry button, removed by the next attempt

/**
 * Fetches the model list. Messages typed meanwhile are queued (state.conn === 'pending') and sent
 * once it succeeds, since most servers need the model field. On failure the queue is kept: the
 * notice offers a retry, and a queued message's "Send now" tries without a model anyway.
 */
async function connect() {
  connectNotice?.remove();
  connectNotice = null;
  state.conn = 'pending';
  state.api = { dialect: 'responses', chain: null };
  state.chainHead = null;
  setStatus('pending', 'Connecting…');
  renderModelPicker();
  updatePlaceholder();
  const { baseUrl, apiKey } = state.cfg;
  try {
    const models = await listModels({ baseUrl, apiKey, signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS) });
    // Links don't carry a model (it made them long): start on the server's first one, switchable
    // from the connection details. If the server lists none, the field is omitted and it picks.
    state.models = models;
    state.cfg.model = models[0]?.id || '';
    state.effort = models[0]?.effort?.initial ?? null;
    state.lastModel = models.find((m) => m.status === 'loaded')?.id || state.cfg.model || null;
    state.conn = 'ok';
    showConnection();
    renderModelPicker();
    updatePlaceholder();
    // Capabilities before the first send: they decide how attachments and tools are offered.
    const [props, status] = await Promise.all([fetchProps({ baseUrl, apiKey }), fetchStatus({ baseUrl, apiKey })]);
    state.server = { props, status };
    applyModelCaps();
    updateContext();
    if (state.queue.length && !state.busy) runTurn();
  } catch (e) {
    state.conn = 'failed';
    updatePlaceholder();
    const why = e.name === 'TimeoutError' ? `No response after ${CONNECT_TIMEOUT_MS / 1000} s.` : e.message;
    const reason = `Couldn't connect. ${why}${/[.!?]$/.test(why) ? '' : '.'}`;
    setStatus('warn', reason);
    const waiting = state.queue.length ? ' Your queued message is waiting: retry, or use its "Send now" to try without a model.' : '';
    const n = connectNotice = notice(`${reason}${waiting}`, 'warn');
    const retry = h('button', 'ghost small', 'Retry');
    retry.type = 'button';
    retry.addEventListener('click', connect);
    n.append(' ', retry);
  }
}

const currentModel = () => state.models.find((m) => m.id === state.cfg.model) ?? null;
const modelName = (m) => m?.name || m?.id || '';

/** Capabilities and context window of the selected model (the server-wide parts from connect). */
function applyModelCaps() {
  const caps = capabilitiesFrom(currentModel() ?? {}, state.server.props, state.server.status);
  state.caps = { vision: caps.vision, documents: caps.documents, basalt: caps.basalt };
  state.context.max = caps.contextLength;
  state.context.reported = caps.contextLength != null;
  state.context.floor = 0;
}

/**
 * Switches the model for the next request. Its capabilities and window replace the old model's.
 * chat-bridge refuses a model change within a stored response chain, so the next request starts
 * a new chain with the whole history.
 */
function selectModel(id) {
  const m = state.models.find((x) => x.id === id);
  if (!m || id === state.cfg.model || state.busy) return;
  state.cfg.model = id;
  state.chainHead = null;
  state.effort = !m.effort ? null : m.effort.levels.includes(state.effortPick) ? state.effortPick : m.effort.initial;
  applyModelCaps();
  updateContext();
  showConnection();
  renderModelPicker();
}

/**
 * The connection details' model and thinking menus. One model: shown, but disabled. Fewer than
 * two efforts: no thinking menu. The model can't change while a reply runs: tool rounds would
 * otherwise switch backends mid-turn.
 */
function renderModelPicker() {
  const option = (value, text, title) => Object.assign(h('option', null, text), { value, title: title || '' });
  el.connOptions.hidden = state.conn !== 'ok';
  if (state.conn !== 'ok') return;
  const { models } = state;
  const sel = el.modelSelect;
  sel.replaceChildren(...(models.length
    ? models.map((m) => option(m.id, modelName(m), m.name ? m.id : ''))
    : [option('', 'Server default')]));
  sel.value = state.cfg.model;
  sel.disabled = models.length < 2 || state.busy;
  sel.title = models.length > 1 && state.busy ? 'Switch models once the reply finishes' : '';
  const choice = currentModel()?.effort;
  el.effortField.hidden = !choice;
  if (choice) {
    el.effortSelect.replaceChildren(...choice.levels.map((e) => option(e, effortLabel(e))));
    el.effortSelect.value = state.effort;
  }
  renderToolStatus();
  renderModelNote();
}

function renderToolStatus() {
  const text = state.toolsSupported ? 'Enabled' : 'Disabled';
  if (el.toolStatus.textContent !== text) el.toolStatus.textContent = text;
}

/**
 * The warning under the menus while the chosen model isn't the one the server last answered with:
 * the next request waits for the server to load it and, since a switch resends the whole chat,
 * to read everything again.
 */
function renderModelNote() {
  const { model } = state.cfg;
  el.modelNote.hidden = !model || !state.lastModel || model === state.lastModel;
  if (el.modelNote.hidden) return;
  const name = modelName(currentModel()) || model;
  const used = state.context.used;
  el.modelNote.textContent = state.messages.length
    ? `Your next message will wait while the server loads ${name} and reprocesses the chat so far${used ? ` (~${formatTokens(used)} tokens)` : ''}.`
    : `Your next message will wait while the server loads ${name}.`;
}

/** Records that `model` answered: the server has it loaded now. */
function answeredBy(model) {
  if (!model || model === state.lastModel) return;
  state.lastModel = model;
  renderModelNote();
}

/** The dot's state and label; detail is the popover's text (defaults to the label). */
function setStatus(kind, text, detail = text) {
  el.status.dataset.state = kind;
  el.status.setAttribute('aria-label', text);
  el.status.title = text;
  el.connText.textContent = detail;
  el.connRetry.hidden = kind !== 'warn';
}

/** The connected dot's text, refreshed as replies reveal whether the server keeps responses. */
function showConnection() {
  // The popover shows the model in its menu, so its text leaves the model out.
  if (state.conn === 'ok') setStatus('ok', connectionLabel({ model: modelName(currentModel()) || state.cfg.model, ...state.api }), connectionLabel({ ...state.api }));
}
/** While a reply streams: {tokens, tps} estimated from the text so far, else null. */
let liveContext = null;
/** Estimated tokens saved by manual compaction, or null when compaction is unavailable. */
let compactSavings = null;
/** Stats of the last finished reply, for the speed line in the context details. */
let lastStats = null;

/**
 * Top-bar counter: tokens in the latest request (prompt + reply), out of the window if known.
 * While generating, `live` adds an estimate of the reply so far ("~"); the exact count replaces
 * it when the server's usage report arrives. Speed and Compact live in the details it opens.
 */
function updateContext(live = null) {
  liveContext = live;
  if (live) renderContext();
  else updateClearMedia(); // renders too
}

const contextUsed = () => (liveContext ? (state.context.used ?? 0) + liveContext.tokens : state.context.used);

function renderContext() {
  const { max } = state.context;
  const used = contextUsed();
  // Always shown, even with nothing counted yet ("–"): it's the way to Compact and the compaction options.
  el.ctx.dataset.compact = compactSavings !== null ? 'yes' : '';
  if (!el.ctxPop.hidden) renderContextDetails();
  const count = used == null ? '–' : `${liveContext ? '~' : ''}${formatTokens(used)}`;
  el.ctx.textContent = `${count}${max ? ` / ${formatTokens(max)}` : ''}`;
  el.ctx.setAttribute('aria-label', `Context: ${used ?? 'unknown'} of ${max ?? 'unknown'} tokens${compactSavings !== null ? ', compacting available' : ''}`);
  el.ctx.dataset.level = max && used != null ? (used / max >= 0.9 ? 'high' : used / max >= 0.75 ? 'mid' : '') : '';
}

/** The context details popover: exact counts, speed, and Compact with what it would free. */
function renderContextDetails() {
  const { max } = state.context;
  const used = contextUsed();
  const n = (x) => `${liveContext ? '~' : ''}${x.toLocaleString()}`;
  el.ctxUsed.textContent = used == null
    ? (max ? `– of ${max.toLocaleString()} tokens` : 'not reported yet')
    : max ? `${n(used)} of ${max.toLocaleString()} tokens (${Math.round((used / max) * 100)}%)`
      : `${n(used)} tokens, window unknown`;
  el.ctxSpeed.textContent = liveContext?.tps ? `~${Math.round(liveContext.tps)} tok/s (estimate)`
    : lastStats?.tps ? `${lastStats.tps.toFixed(1)} tok/s (last reply${lastStats.tpsSource === 'server' ? ', server' : ''})`
      : '–';
  const saves = compactSavings ?? 0;
  el.ctxHint.textContent = `(saves ${formatTokens(saves)} ${saves === 1 ? 'token' : 'tokens'})`;
}

const streamedChars = (p) => p.content.length + p.reasoning.length + p.toolCalls.reduce((n, c) => n + (c.function.arguments?.length || 0), 0);

let lastLiveUpdate = 0;
/** Throttled live estimate while a reply streams (servers only report usage at the end). */
function showLiveContext(p, firstToken) {
  const now = performance.now();
  if (now - lastLiveUpdate < 250) return;
  lastLiveUpdate = now;
  const tokens = Math.round(streamedChars(p) / state.charsPerToken);
  const secs = firstToken ? (now - firstToken) / 1000 : 0;
  updateContext({ tokens, tps: secs > 0.5 ? tokens / secs : null });
}

/** Learns this server/model's chars-per-token from a finished reply, for the next live estimate. */
function calibrateCharsPerToken(p, usage) {
  const out = usage?.completion_tokens;
  if (!out || out < 20) return;
  const ratio = streamedChars(p) / out;
  if (ratio > 0.5 && ratio < 12) state.charsPerToken = state.charsPerToken * 0.5 + ratio * 0.5;
}

function formatTokens(n) {
  if (n < 1000) return String(n);
  if (n < 100000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return `${Math.round(n / 1000)}k`;
}

// ---------------------------------------------------------------- setup (link builder)

function readSetupForm() {
  return {
    baseUrl: normalizeBaseUrl($('cfg-baseurl').value),
    apiKey: $('cfg-apikey').value.trim(),
    system: $('cfg-system').value,
  };
}

function showSetupStatus(kind, text) {
  el.cfgStatus.dataset.kind = kind;
  el.cfgStatus.textContent = text;
}

let modelsRequest = 0;
async function refreshModels() {
  const cfg = readSetupForm();
  if (!cfg.baseUrl) return;
  const req = ++modelsRequest;
  showSetupStatus('', 'Connecting…');
  try {
    const models = await listModels(cfg);
    if (req !== modelsRequest) return;
    showSetupStatus('ok', `Connected — ${models.length} model${models.length === 1 ? '' : 's'} available.`);
  } catch (e) {
    if (req !== modelsRequest) return;
    showSetupStatus('error', e.message);
  }
  updateShareLink();
}

/** The link for the form as filled in, or '' while the URL is still incomplete (e.g. mid-typing). */
function currentLink() {
  const cfg = readSetupForm();
  if (!cfg.baseUrl) return '';
  try {
    return buildShareLink(location.href, cfg);
  } catch {
    return '';
  }
}

function updateShareLink() {
  $('share-link').value = currentLink();
}

function wireSetup() {
  const form = $('setup-form');
  form.addEventListener('input', updateShareLink);
  // Checked automatically: `change` fires on blur/commit, so typing a URL doesn't spam requests.
  $('cfg-baseurl').addEventListener('change', refreshModels);
  $('cfg-apikey').addEventListener('change', refreshModels);

  $('copy-share').addEventListener('click', async () => {
    const input = $('share-link');
    if (!input.value) return;
    try {
      await navigator.clipboard.writeText(input.value);
      flash($('copy-share'), 'Copied');
    } catch {
      input.select();
      flash($('copy-share'), 'Press ⌘/Ctrl+C');
    }
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const link = currentLink();
    if (link) location.href = link; // the hashchange handler reloads into chat mode
  });
}

/** Copies text, falling back to execCommand where the async clipboard API is unavailable (non-HTTPS). */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = Object.assign(document.createElement('textarea'), { value: text });
    ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
    return ok;
  }
}

function flash(btn, text) {
  const old = btn.textContent;
  btn.textContent = text;
  setTimeout(() => (btn.textContent = old), 1500);
}

// ---------------------------------------------------------------- composer + queue

const IDLE_PLACEHOLDER = 'Message';
const BUSY_PLACEHOLDER = 'Queue Message';
const CONNECTING_PLACEHOLDER = 'Queue Message';

function updatePlaceholder() {
  el.prompt.placeholder = state.busy ? BUSY_PLACEHOLDER : state.conn === 'pending' ? CONNECTING_PLACEHOLDER : IDLE_PLACEHOLDER;
}

/** The format images are encoded in before sending: WebP for basalt where the browser can, else JPEG. */
const imageMime = () => pickImageMime({ basalt: state.caps.basalt, canWebp: canEncodeWebp() });

let tray = null;
let submitting = false; // waiting for attachments still being compressed

function wireComposer() {
  const form = $('composer');
  updatePlaceholder();
  tray = createAttachmentTray({
    tray: $('attachments'),
    input: $('attach-input'),
    button: $('attach-btn'),
    // The whole page: a file dropped beside the chat would otherwise open in the tab and lose it.
    dropTarget: document.body,
    pasteTarget: el.prompt,
    getOptions: () => ({ caps: state.caps, mime: imageMime() }),
  });
  el.prompt.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    } else if (e.key === 'Escape' && state.busy) {
      stop();
    }
  });
  el.prompt.addEventListener('input', autosize);
  el.stop.addEventListener('click', stop);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (submitting) return;
    const text = el.prompt.value.trim();
    if (!text && !tray.count && !tray.pending) return;
    submitting = true;
    try {
      await tray.ready(); // an image still compressing goes with this message
    } finally {
      submitting = false;
    }
    const parts = tray.take();
    if (!text && !parts.length) return; // everything still pending failed to attach
    el.prompt.value = '';
    autosize();
    following = true; // sending is a clear "take me to the latest"
    if (state.busy || state.conn === 'pending') {
      enqueue(text, parts); // during a run: steering; while connecting: sent once the model is known
    } else {
      pushUser(text, parts);
      runTurn();
    }
  });
  autosize();

  // Starter prompts go through the normal submit path (so they queue while connecting).
  for (const text of STARTER_PROMPTS) {
    const b = h('button', 'starter', text);
    b.type = 'button';
    b.addEventListener('click', () => {
      el.prompt.value = text;
      form.requestSubmit();
    });
    $('starters').append(b);
  }
}

function autosize() {
  const p = el.prompt;
  const messages = el.messages;
  const scrollTop = messages.scrollTop;
  p.style.height = 'auto';
  // scrollHeight excludes the border; with border-box sizing, leaving it out makes the box
  // 2px short, so the textarea overflows and flashes a scrollbar on every keystroke.
  const full = p.scrollHeight + (p.offsetHeight - p.clientHeight);
  p.style.height = `${Math.min(full, PROMPT_MAX_PX)}px`;
  p.style.overflowY = full > PROMPT_MAX_PX ? 'auto' : 'hidden';
  // Measuring at one row temporarily enlarges the chat viewport and can clamp its scroll offset.
  messages.scrollTop = scrollTop;
}

function setBusy(busy) {
  state.busy = busy;
  el.stop.hidden = !busy;
  el.newSession.disabled = busy;
  el.newSession.title = busy ? 'Start a new session once the reply finishes' : '';
  updatePlaceholder();
  renderModelPicker();
  if (!busy) el.prompt.focus();
}

function stop() {
  state.stopRequested = true;
  state.stream?.abort();
}

function enqueue(text, parts = []) {
  const item = { text, parts, el: h('div', 'queued') };
  const now = h('button', 'ghost small', 'Send now');
  now.type = 'button';
  now.title = 'Interrupt the current response and send queued messages';
  now.addEventListener('click', () => {
    if (!state.busy) return runTurn(); // still connecting, or it failed: send now regardless
    state.interrupt = true;
    state.stream?.abort(); // if tools are running instead, the queue goes out right after them
  });
  const del = h('button', 'icon-btn', '×');
  del.type = 'button';
  del.title = 'Remove from queue';
  del.setAttribute('aria-label', 'Remove from queue');
  del.addEventListener('click', () => {
    state.queue = state.queue.filter((q) => q !== item);
    item.el.remove();
    el.queue.hidden = state.queue.length === 0;
  });
  item.el.append(h('span', 'queued-label', 'Queued'), h('div', 'queued-text', text));
  if (parts.length) item.el.append(h('span', 'queued-count', `+${parts.length} attachment${parts.length === 1 ? '' : 's'}`));
  item.el.append(now, del);
  state.queue.push(item);
  el.queue.append(item.el);
  el.queue.hidden = false;
}

function takeQueue() {
  const items = state.queue.splice(0);
  items.forEach((i) => i.el.remove());
  el.queue.hidden = true;
  return items.map(({ text, parts }) => ({ text, parts }));
}

/** Adds a user message; consecutive user messages are merged in the API history (some chat templates require alternation). */
function pushUser(text, parts = []) {
  addUserMessage(text, parts);
  const content = userContent(text, parts);
  const last = state.messages.at(-1);
  if (last?.role === 'user') last.content = mergeContent(last.content, content);
  else state.messages.push({ role: 'user', content });
  updateClearMedia();
}

// ---------------------------------------------------------------- conversation

/** Frozen prefix plus whole live messages: nothing in the middle shifts between compactions. */
function sendableHistory(from, toolsOn) {
  const { messages: frozen = [], upTo = 0 } = state.compaction || {};
  const live = state.messages.slice(Math.max(from, upTo)).map(({ reasoning, thinkingMs, ...m }) => ({
    ...m, ...(reasoning && state.sendReasoning ? { reasoning_content: reasoning } : {}),
  }));
  let history = [...(from < upTo ? frozen : []), ...live];
  if (!toolsOn) {
    history = history.filter((m) => m.role !== 'tool')
      .map(({ tool_calls, ...m }) => m)
      .filter((m) => m.role !== 'assistant' || m.content || m.reasoning_content);
  }
  // Dropped messages can expose either dialogue-role boundary. Reused server call ids
  // also need unique wire ids on full sends; results-only chain tails keep their server ids.
  history = normalizeToolIds(coalesceMessages(history));
  return prepareHistory(history, {
    vision: state.caps.vision,
    documents: state.caps.documents,
    toolImages: state.toolImages,
  });
}

const compactionCandidate = () => compactHistory(state.messages, {
  window: state.context.max ?? COMPACTION.nominalWindow,
  thinkingMode: state.thinkingMode, sendReasoning: state.sendReasoning, tools: state.toolsSupported,
});

function adoptCompaction(reason, candidate = compactionCandidate()) {
  state.compaction = { messages: candidate.messages, upTo: candidate.upTo };
  state.chainHead = null;
  const before = formatTokens(candidate.before), after = formatTokens(candidate.after);
  if (reason === 'limit') {
    notice(`Reached the context limit at ${formatTokens(state.context.max)}. Compacted the history sent to the model (~${before} → ~${after} tokens) and continued.`);
  } else if (reason !== 'quiet') {
    notice(`Compacted the history sent to the model: ~${before} → ~${after} tokens. The chat still shows everything.`);
  }
}

// Fixed units, not the calibrated state.charsPerToken: held is summed over many requests and must
// stay comparable with a fresh estimate; shouldCompact scales both to the server's count anyway.
const estimate = (messages) => estimateTokens(messages);

/**
 * The next request. On a chaining server it sends only the messages after state.chainHead, with
 * previous_response_id; otherwise the whole history, trimmed. Besides the body:
 *   used    media the request carries (for fallbackFor)
 *   chained whether it relies on the chain head
 *   held    estimated tokens the server will hold once it has the input (instructions and tools excluded)
 *   rebase  for a chained request, {held}: estimate including instructions and tools
 *   fixed   estimated instructions and tools, shared by the candidate and held comparison
 */
function buildRequest() {
  const toolsOn = state.toolsSupported;
  const system = [state.cfg.system, toolsOn && TOOL_SYSTEM_HINT].filter(Boolean).join('\n\n');
  const tools = toolsOn ? toolDefs({ vision: state.caps.vision }) : undefined;
  const responses = state.api.dialect === 'responses';
  const head = responses && state.api.chain !== false && state.chainHead?.sent < state.messages.length ? state.chainHead : null;
  const history = sendableHistory(head ? head.sent : 0, toolsOn);
  // Sent every time: a request that names no effort gets the server's default, not the one shown.
  const { model } = state.cfg, { effort } = state;
  let body;
  if (responses) {
    body = buildResponsesBody({ instructions: system, messages: history, tools, model, effort, previousResponseId: head?.id });
  } else {
    body = { messages: system ? [{ role: 'system', content: system }, ...history] : history };
    if (model) body.model = model;
    if (effort) body.reasoning_effort = effort;
    if (tools) body.tools = tools;
    if (state.requestUsage) body.stream_options = { include_usage: true };
  }
  const held = (head?.held ?? 0) + estimate(history);
  const fixed = estimate([{ role: 'system', content: system + (tools ? JSON.stringify(tools) : '') }]);
  const rebase = head ? { held: fixed + held } : null;
  return { body, used: mediaUsed(history), chained: !!head, held, fixed, rebase };
}

/** Which kinds of media a request carries, so a rejection can be pinned on the right one. */
function mediaUsed(history) {
  const used = { images: false, toolImages: false, files: false };
  for (const m of history) {
    if (!Array.isArray(m.content)) continue;
    for (const p of m.content) {
      if (p.type === 'image_url') { used.images = true; if (m.role === 'tool') used.toolImages = true; }
      if (p.type === 'file') used.files = true;
    }
  }
  return used;
}

/**
 * Enable manual compaction for clearable media or worthwhile text savings.
 * With clearable media, its size stands in for the savings (skipping a full compaction pass).
 */
function updateClearMedia() {
  const media = clearableSummary(state.messages, { renderTools: RENDER_TOOLS });
  if (media.items > 0) {
    compactSavings = media.tokens;
  } else {
    const candidate = compactionCandidate();
    const compacted = candidate.after + estimate(sendableHistory(candidate.upTo, state.toolsSupported));
    const saved = estimate(sendableHistory(0, state.toolsSupported)) - compacted;
    compactSavings = saved >= 1000 ? saved : null;
  }
  el.clearMedia.disabled = compactSavings === null;
  renderContext();
}

function clearMedia() {
  markCleared(state.messages, RENDER_TOOLS);
  adoptCompaction('manual');
  updateClearMedia();
}

/** Marks earlier renders of `id` as superseded by `latest` (honoured at compaction). */
function markSuperseded(id, latest) {
  for (const m of state.messages) {
    for (const c of m.tool_calls || []) {
      if (c === latest || c.superseded || !RENDER_TOOLS.has(c.function?.name)) continue;
      try { if (sanitizeId(JSON.parse(c.function.arguments).id) === id) c.superseded = true; } catch {}
    }
  }
}

/** Whether a request feature (see fallbacks.js) is still on for this session. */
const fallbackOn = (f) => (f.caps ? state.caps[f.key] !== false : state[f.key]);

/** Attaches a reply's thinking (text + duration) for the transcript; buildRequest strips it. */
function withThinking(msg, reasoning, view) {
  if (reasoning) {
    msg.reasoning = reasoning;
    msg.thinkingMs = view.thinkingMs();
  }
  return msg;
}

/**
 * Runs model calls until the model answers without tool calls and nothing is queued.
 * Queued messages are added to the history before each call, so they steer the next step.
 */
async function runTurn() {
  setBusy(true);
  state.stopRequested = false;
  let rounds = 0;
  let consecutiveLoops = 0;
  let continuedAtLimit = false; // one recovery per run prevents a no-progress retry loop
  // Only present the versions explicitly approved in this run, after a complete final reply.
  const publications = new Map();
  try {
    for (;;) {
      const queued = takeQueue();
      if (queued.length) {
        publications.clear();
        queued.forEach((q) => pushUser(q.text, q.parts));
        rounds = 0;
      }
      if (rounds++ >= MAX_TOOL_ROUNDS) {
        const n = notice(`Paused after ${MAX_TOOL_ROUNDS} tool rounds in a row. `, 'warn');
        const more = h('button', 'ghost small', 'Continue');
        more.type = 'button';
        more.addEventListener('click', () => {
          if (state.busy) return;
          more.remove();
          runTurn(); // history ends with the last tool results, so this just takes the next step
        });
        n.append(more);
        return;
      }

      const ctrl = new AbortController();
      state.stream = ctrl;
      state.interrupt = false;
      const view = createAssistantView();
      let partial = null;
      let result;
      const started = performance.now();
      let firstToken = 0; // first real output (role-only / empty chunks don't count)
      let req = buildRequest();
      if (state.context.max && state.context.used >= COMPACTION.highMark * state.context.max) {
        const candidate = compactionCandidate();
        const compacted = req.fixed + candidate.after + estimate(sendableHistory(candidate.upTo, state.toolsSupported));
        const held = req.rebase?.held ?? req.fixed + estimate(sendableHistory(0, state.toolsSupported));
        if (shouldCompact({ used: state.context.used, max: state.context.max, held, compacted })) {
          adoptCompaction('auto', candidate);
          req = buildRequest();
        }
      }
      const snapshot = state.compaction;
      const { body, used, chained, held } = req;
      const { dialect } = state.api;
      const stopWaiting = showWaiting(view, body.model);
      try {
        result = await streamChat({
          baseUrl: state.cfg.baseUrl,
          apiKey: state.cfg.apiKey,
          body,
          dialect,
          signal: ctrl.signal,
          onUpdate: (p) => {
            if (!firstToken && (p.content || p.reasoning || p.toolCalls.length)) {
              firstToken = performance.now();
              stopWaiting();
              answeredBy(body.model);
            }
            partial = p;
            view.update(p);
            showLiveContext(p, firstToken);
          },
        });
      } catch (e) {
        state.stream = null;
        const looped = e instanceof GenerationLoopError;
        if (looped || e.name === 'AbortError') {
          // Keep what was said so far; half-streamed tool calls are dropped.
          const kept = { content: partial?.content || '', reasoning: partial?.reasoning || '', toolCalls: [], finishReason: null };
          if (kept.content || kept.reasoning) view.finish(kept, { stopped: true });
          else view.remove();
          if (kept.content) state.messages.push(withThinking({ role: 'assistant', content: kept.content }, kept.reasoning, view));
          if (looped && !state.stopRequested) {
            if (++consecutiveLoops < MAX_CONSECUTIVE_LOOPS) {
              pushUser(LOOP_RECOVERY_PROMPT);
              rounds--; // an interrupted reply doesn't count as a tool round
              continue;
            }
            state.stopRequested = true; // like Stop, return queued messages to the composer
            notice(`Stopped after ${consecutiveLoops} consecutive replies looped. Automatic recovery didn't work. Send a message to continue.`, 'warn');
          }
          if (state.interrupt && !state.stopRequested) {
            consecutiveLoops = 0;
            publications.clear();
            continue;
          }
          return;
        }
        // Retried silently on another path: chat completions, or the full history.
        const recovery = chainRecovery(e, { dialect, chained });
        if (recovery) {
          if (recovery === 'use_chat') state.api.dialect = 'chat';
          if (recovery === 'stop_chaining') state.api.chain = false;
          showConnection();
          state.chainHead = null;
          view.remove();
          rounds--;
          continue;
        }
        const fallback = fallbackFor(e, used, fallbackOn);
        if (fallback) {
          state.chainHead = null; // the server's copy holds what it now can't take
          if (fallback.caps) state.caps[fallback.key] = false;
          else state[fallback.key] = false;
          if (state.compaction) adoptCompaction('quiet');
          view.remove();
          if (fallback.key === 'toolsSupported') {
            renderToolStatus();
            notice(`${fallback.notice} Server response: ${e.message}`, 'warn');
          } else if (fallback.notice) notice(fallback.notice, 'warn');
          rounds--;
          continue;
        }
        view.fail(e, () => { view.remove(); runTurn(); });
        return;
      } finally {
        stopWaiting();
      }
      state.stream = null;
      consecutiveLoops = 0;
      if (body.model) state.modelsUsed.add(body.model);
      answeredBy(body.model);
      if (result.usage) {
        const u = result.usage;
        state.context.used = u.total_tokens ?? (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0);
        calibrateCharsPerToken(result, u);
        if (!state.context.reported) Object.assign(state.context, learnWindow(state.context, { finishReason: result.finishReason, used: state.context.used }));
      }
      // A default output cap can also finish with 'length'. Only fresh usage near the
      // window justifies compacting or adding a context-limit nudge to the transcript.
      const atContextLimit = result.finishReason === 'length' && result.usage &&
        state.context.max > 0 && state.context.used >= COMPACTION.limitMark * state.context.max;
      if (result.finishReason === 'length') {
        for (const call of result.toolCalls) {
          try { JSON.parse(call.function.arguments); } catch { call.cutOff = true; }
        }
      }
      const ended = performance.now();
      lastStats = computeStats({ started, firstToken, ended, usage: result.usage, timings: result.timings });
      updateContext(); // exact figure replaces the live estimate (or clears it if usage wasn't sent)
      view.finish(result, { stats: lastStats });
      const msg = withThinking({ role: 'assistant', content: result.content }, result.reasoning, view);
      if (result.toolCalls.length) msg.tool_calls = result.toolCalls;
      state.messages.push(msg);
      if (dialect === 'responses') {
        if (state.api.chain !== false) state.api.chain = result.stored;
        showConnection();
        const reply = { role: 'assistant', content: result.content, reasoning_content: result.reasoning, tool_calls: result.toolCalls };
        // A results-only delta cannot repair reused ids in the server's stored history.
        // Fall back to the full send, where both sides can be assigned unique wire ids.
        const callIds = new Set(result.toolCalls.map((c) => c.id));
        const uniqueCalls = callIds.size === result.toolCalls.length;
        const reusedCalls = callIds.size > 0 && state.messages.some((previous) => previous !== msg &&
          previous.tool_calls?.some((c) => callIds.has(c.id)));
        state.chainHead = result.stored && state.api.chain && uniqueCalls && !reusedCalls && snapshot === state.compaction && !result.toolCalls.some((c) => c.cutOff)
          ? { id: result.responseId, sent: state.messages.length, held: held + estimate([reply]) }
          : null;
      }
      for (const call of result.toolCalls) {
        const chip = view.addToolCall(call);
        let output;
        try {
          output = call.cutOff
            ? `Error: this call was cut off at the ${atContextLimit ? 'context' : 'output'} limit and was not run. Make it again.`
            : await runTool(call.function.name, call.function.arguments, {
            mountInline: (w) => mountInlineWidget(view, chip, w),
            inline: {
              has: (id) => state.inline.has(id),
              remove: (id) => removeInlineWidget(id, 'removed'),
              expand: (id) => { const e = state.inline.get(id); if (e) setWidgetCollapsed(e.card, false); },
            },
            drafts: {
              has: (id) => state.drafts.has(id),
              render: renderDraft,
              remove: removeDraft,
              publish: (id) => publications.set(id, state.drafts.get(id)),
            },
            canRerender: (id) => state.inline.has(id) || state.drafts.has(id) || panes.has(id),
            rerender: rerenderPage,
            mirrorOf,
            listPages,
            panes,
            imageMime,
            recall: (args) => runRecall(state.messages, args),
          });
        } catch (e) {
          output = `Error: ${e.message}`;
        }
        // A screenshot comes back as text plus image parts; everything else is a string.
        const text = typeof output === 'string' ? output : output.text;
        const images = typeof output === 'string' ? [] : output.images;
        chip.done(text);
        state.messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: images.length
            ? [{ type: 'text', text }, ...images.map((i) => ({ type: 'image_url', image_url: { url: i.dataUrl }, meta: i.meta }))]
            : text,
        });
        if (RENDER_TOOLS.has(call.function.name) && !text.startsWith('Error:')) {
          try {
            const id = sanitizeId(JSON.parse(call.function.arguments).id);
            if (id) markSuperseded(id, call);
          } catch {}
        }
        updateClearMedia();
      }
      if (state.stopRequested) return;
      if (atContextLimit && !continuedAtLimit) {
        continuedAtLimit = true;
        adoptCompaction('limit');
        if (!result.toolCalls.length) pushUser('Your previous reply was cut off at the context limit. Older history has been compacted; continue where you left off.');
        continue;
      }
      if (!result.toolCalls.length) {
        if (state.queue.length) continue;
        if (result.finishReason === 'stop') {
          for (const [id, draft] of publications) {
            if (state.drafts.get(id) !== draft) continue; // edited, replaced or discarded since publish
            removeDraft(id);
            mountInlineWidget(view, null, draft);
          }
        }
        return;
      }
    }
  } finally {
    state.stream = null;
    updateContext(); // drop any live estimate left by an interrupted or failed stream
    if (state.stopRequested && state.queue.length) {
      // Stop means stop: hand queued text back for editing instead of sending it.
      const queued = takeQueue();
      el.prompt.value = [...queued.map((q) => q.text), el.prompt.value].filter(Boolean).join('\n\n');
      tray.restore(queued.flatMap((q) => q.parts));
      autosize();
    }
    setBusy(false);
  }
}

const STATUS_POLL_MS = 1000;

/** The pending reply's line for a model status from the server's list, or null to leave it be. */
function waitingText(status, name) {
  if (status === 'loading') return `Loading ${name}…`;
  if (status === 'downloading') return `Downloading ${name}…`;
  if (status === 'loaded') return 'Reading the prompt…';
  return null;
}

/**
 * Until a request's first output, says in the pending reply what it waits on: a model switch and,
 * on servers whose model list reports status (llama.cpp's router mode, llm-launcher's bridge), the
 * load and then the prompt being read. Polls the list for that, only while waiting. Returns stop.
 */
function showWaiting(view, id) {
  const model = state.models.find((m) => m.id === id);
  if (!model) return () => {};
  const name = modelName(model);
  if (id !== state.lastModel) view.waiting(`Switching to ${name}…`);
  if (model.status == null) return () => {};
  let stopped = false;
  let timer = 0;
  const poll = async () => {
    const { baseUrl, apiKey } = state.cfg;
    const status = await listModels({ baseUrl, apiKey, signal: AbortSignal.timeout(5 * STATUS_POLL_MS) })
      .then((list) => list.find((m) => m.id === id)?.status, () => null);
    if (stopped) return;
    const text = waitingText(status, name);
    if (text) view.waiting(text);
    if (status !== 'loaded') timer = setTimeout(poll, STATUS_POLL_MS); // loaded: it reads the prompt next
  };
  // A reply that starts quickly never polls.
  timer = setTimeout(poll, STATUS_POLL_MS / 2);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

function renderDraft(widget) {
  el.draftHost.append(widgetFrame(widget, { draft: true }));
  state.drafts.set(widget.id, widget);
}

function removeDraft(id) {
  if (state.drafts.delete(id)) removeFrame(id);
}

function mountInlineWidget(view, chip, widget) {
  if (state.inline.has(widget.id)) removeInlineWidget(widget.id, 'replaced');
  const card = widgetCard(widget);
  view.extras.append(card);
  state.inline.set(widget.id, { card, chip, widget });
  updateMirror(widget.id, widget);
  followScroll();
}

/** The open pane mirroring widget `id`, if any. */
function mirrorOf(id) {
  if (state.drafts.has(id)) return null;
  const pane = state.mirrors.get(id);
  if (pane && panes.has(pane)) return pane;
  state.mirrors.delete(id);
  return null;
}

/** Reloads the widget's mirror pane with its new source, in place (it doesn't take focus). */
function updateMirror(id, { title, html }) {
  const pane = mirrorOf(id);
  if (pane) panes.update(pane, title || id, html);
}

/** Open pages for read() without an id, with their current source size. */
function listPages() {
  const lines = (id) => (getFrame(id)?.html || '').split('\n').length;
  const mirrored = new Map([...state.mirrors.keys()].map((w) => [mirrorOf(w), w]));
  return [
    ...[...state.inline].map(([id, e]) => ({ id, kind: 'inline', title: e.widget?.title || '', lines: lines(id) })),
    ...[...state.drafts].map(([id, w]) => ({ id, kind: 'draft', title: w.title || '', lines: lines(id) })),
    ...panes.ids().map((id) => ({ id, kind: 'pane', title: panes.titleOf(id) || '', lines: lines(id), mirrorOf: mirrored.get(id) ?? null })),
  ];
}

/** Reloads a page with edited source where it already is: a widget keeps its place in the chat. */
function rerenderPage(id, html) {
  const entry = state.inline.get(id);
  if (entry) {
    entry.widget = { ...entry.widget, html };
    const card = widgetCard({ ...entry.widget, collapsed: entry.card.classList.contains('collapsed') });
    entry.card.replaceWith(card);
    entry.card = card;
    updateMirror(id, entry.widget);
  } else if (state.drafts.has(id)) {
    renderDraft({ ...state.drafts.get(id), html });
  } else if (panes.has(id)) {
    panes.open(id, panes.titleOf(id), html);
  }
}

/** Removes a live inline widget; its tool-call line stays, marked with `reason`. */
function removeInlineWidget(id, reason) {
  const entry = state.inline.get(id);
  if (!entry) return;
  removeFrame(id);
  entry.card.remove();
  entry.chip?.note(reason);
  state.inline.delete(id);
}

// ---------------------------------------------------------------- message views

// Auto-follow is a sticky mode rather than "near the bottom": any upward scroll by the user
// (wheel, keys, touch, scrollbar drag) turns it off, and reaching the bottom turns it back on.
// A proximity rule kept yanking the view back whenever you'd scrolled up only a little.
let following = true;

function wireScrollFollow() {
  const m = el.messages;
  let lastTop = m.scrollTop;
  const atBottom = () => m.scrollHeight - m.scrollTop - m.clientHeight <= 8;
  m.addEventListener('wheel', (e) => { if (e.deltaY < 0) following = false; }, { passive: true });
  m.addEventListener('scroll', () => {
    if (atBottom()) following = true;
    else if (m.scrollTop < lastTop - 1) following = false; // moved up; content shrinking keeps us at the bottom instead
    lastTop = m.scrollTop;
  }, { passive: true });
}

function followScroll() {
  if (following) el.messages.scrollTop = el.messages.scrollHeight;
}

function append(node) {
  el.empty.hidden = true;
  el.messages.append(node);
  followScroll();
  return node;
}

function h(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text != null) n.textContent = text;
  return n;
}

function addUserMessage(text, parts = []) {
  const msg = h('div', 'msg user');
  if (text) {
    const body = h('div', 'md');
    renderMarkdown(body, text, { final: true });
    msg.append(body);
  }
  if (parts.length) msg.append(mediaRow(parts));
  const footer = buildFooter(text);
  if (footer) msg.append(footer);
  append(msg);
}

function notice(text, kind = 'info') {
  return append(h('div', `notice ${kind}`, text));
}


let codeRunCounter = 0;

/**
 * Always-visible message footer: Copy (raw markdown) and, for replies, an expandable stats
 * summary. Rounds that only called tools get stats but no Copy. Returns null if empty.
 */
function buildFooter(content, stats) {
  if (!content && !stats) return null;
  const row = h('div', 'msg-actions');
  if (content) {
    const copy = h('button', 'msg-btn', '⧉ Copy');
    copy.type = 'button';
    copy.addEventListener('click', async () => flash(copy, (await copyText(content)) ? 'Copied' : 'Copy failed'));
    row.append(copy);
  }
  if (stats) {
    const summary = [stats.output != null && `${stats.output.toLocaleString()} tok`, stats.tps && `${stats.tps.toFixed(1)} tok/s`]
      .filter(Boolean).join(' · ') || `${(stats.total / 1000).toFixed(1)} s`;
    const btn = h('button', 'msg-btn stats-btn', `ⓘ ${summary}`);
    btn.type = 'button';
    btn.setAttribute('aria-expanded', 'false');
    const detail = h('div', 'stats-detail');
    detail.hidden = true;
    detail.textContent = [
      stats.prompt != null && `Prompt ${stats.prompt.toLocaleString()} tok`,
      stats.output != null && `Output ${stats.output.toLocaleString()} tok`,
      stats.ttft != null && `First token ${(stats.ttft / 1000).toFixed(2)} s`,
      stats.tps && `${stats.tps.toFixed(1)} tok/s${stats.tpsSource === 'server' ? ' (server)' : ''}`,
      stats.thinking && `Thought ${formatDuration(stats.thinking)}`,
      `Total ${(stats.total / 1000).toFixed(1)} s`,
    ].filter(Boolean).join(' · ');
    btn.addEventListener('click', () => {
      detail.hidden = !detail.hidden;
      btn.setAttribute('aria-expanded', String(!detail.hidden));
    });
    row.append(btn, detail);
  }
  return row;
}

/**
 * Timing + token stats for one completion. Token counts come from the server's usage report;
 * speed prefers the server's own decode rate (llama.cpp-style `timings`), else output tokens over
 * the time from first token to end as measured here (which includes network jitter).
 */
function computeStats({ started, firstToken, ended, usage, timings }) {
  const output = usage?.completion_tokens ?? null;
  const serverTps = timings?.predicted_per_second;
  let tps = null;
  let tpsSource = null;
  if (Number.isFinite(serverTps) && serverTps > 0) { tps = serverTps; tpsSource = 'server'; }
  else if (output && firstToken && ended - firstToken > 50) { tps = output / ((ended - firstToken) / 1000); tpsSource = 'client'; }
  return {
    prompt: usage?.prompt_tokens ?? null,
    output,
    ttft: firstToken ? firstToken - started : null,
    tps,
    tpsSource,
    thinking: 0, // filled in by the view, which knows when thinking ended
    total: ended - started,
  };
}

/** Wraps a finished code block in a card with a header: language, Copy, and Run/Open for HTML. */
function decorateCode(pre, code, { lang, runnable }, host) {
  const card = h('div', 'code-block');
  const head = h('div', 'code-head');
  head.append(h('span', 'code-lang', lang));
  const button = (label, onClick) => {
    const b = h('button', 'code-btn', label);
    b.type = 'button';
    b.addEventListener('click', () => onClick(b));
    head.append(b);
  };
  if (runnable) {
    const nextId = () => {
      let id = `code-${++codeRunCounter}`;
      while (getFrame(id)) id = `code-${++codeRunCounter}`;
      return id;
    };
    button('▶ Run', () => host.append(widgetCard({ id: nextId(), title: 'Code preview', html: code })));
    button('⧉ Open in pane', () => { const id = nextId(); panes.open(id, `Preview ${codeRunCounter}`, code); });
  }
  button('Copy', async (b) => flash(b, (await copyText(code)) ? 'Copied' : 'Copy failed'));
  pre.replaceWith(card);
  card.append(head, pre);
}

function createAssistantView() {
  const root = append(h('div', 'msg assistant pending'));
  const thinking = h('details', 'reasoning'); // starts collapsed; only the user opens it
  thinking.hidden = true;
  const thinkingSummary = h('summary', null, 'Thinking…');
  const thinkingText = h('div', 'reasoning-text');
  thinking.append(thinkingSummary, thinkingText);
  const body = h('div', 'md');
  const extras = h('div', 'extras');
  root.append(thinking, body, extras);

  let latest = null;
  let scheduled = false;
  let finished = false;

  let thinkStart = 0;
  let thinkEnd = 0;
  let ticker = null; // refreshes the live "Thinking for N seconds…" header

  const endThinking = () => {
    if (thinkStart && !thinkEnd) thinkEnd = performance.now();
    clearInterval(ticker);
    ticker = null;
  };
  const trackThinking = (p) => {
    if (p.reasoning && !thinkStart) {
      thinkStart = performance.now();
      ticker = setInterval(updateThinkingSummary, 1000);
    }
    if (thinkStart && !thinkEnd && (p.content || p.toolCalls.length)) endThinking();
  };
  const updateThinkingSummary = () => {
    if (thinkEnd) {
      thinkingSummary.textContent = `Thought for ${formatDuration(thinkEnd - thinkStart)}`;
    } else {
      const s = Math.floor((performance.now() - thinkStart) / 1000);
      thinkingSummary.textContent = s < 1 ? 'Thinking…' : `Thinking for ${formatSeconds(s)}…`;
    }
  };

  const render = () => {
    scheduled = false;
    if (!latest || finished) return;
    if (latest.reasoning) {
      thinking.hidden = false;
      thinkingText.textContent = latest.reasoning;
      updateThinkingSummary();
    }
    renderMarkdown(body, latest.content);
    const pendingCalls = latest.toolCalls.map((c) => c.function.name).filter(Boolean);
    root.dataset.calling = pendingCalls.length ? `Preparing ${pendingCalls.join(', ')}…` : '';
    if (latest.content || latest.reasoning || pendingCalls.length) root.classList.remove('pending');
    followScroll();
  };

  return {
    extras,
    /** What the request waits on before any output, e.g. "Loading Model A…". */
    waiting(text) {
      body.dataset.waiting = text;
    },
    update(p) {
      latest = p;
      trackThinking(p);
      if (!scheduled) { scheduled = true; requestAnimationFrame(render); }
    },
    finish(p, { stopped = false, stats = null } = {}) {
      latest = p;
      trackThinking(p);
      endThinking();
      if (stats) stats.thinking = thinkStart ? thinkEnd - thinkStart : 0; // exact now that thinking has ended
      render();
      finished = true; // a still-queued animation-frame render must not overwrite the final one
      root.classList.remove('pending');
      root.dataset.calling = '';
      updateThinkingSummary();
      renderMarkdown(body, p.content, { final: true, decorate: (pre, code, info) => decorateCode(pre, code, info, extras) });
      if (!p.content && !p.reasoning && !p.toolCalls.length) body.append(h('em', 'muted', '(empty response)'));
      if (stopped) body.append(h('div', 'muted small', '— interrupted'));
      if (p.finishReason === 'length') body.append(h('div', 'muted small', '— cut off (max tokens reached)'));
      const footer = buildFooter(p.content, stats);
      if (footer) root.append(footer);
    },
    addToolCall(call) {
      root.classList.remove('pending');
      const d = h('details', 'tool-call running');
      const sum = h('summary');
      let args = {};
      try { args = JSON.parse(call.function.arguments || '{}'); } catch {}
      const status = h('span', 'tool-status', 'running…');
      const name = call.function.name === 'inline' && args?.draft === true ? 'inline (draft)' : call.function.name;
      sum.append(h('span', 'tool-name', name), h('span', 'tool-target', args?.title || args?.id || ''), status);
      const argPre = h('pre', 'tool-args', truncate(call.function.arguments, 4000));
      const outPre = h('pre', 'tool-output');
      d.append(sum, argPre, outPre);
      extras.append(d);
      followScroll();
      let base = '';
      return {
        done(output) {
          d.classList.remove('running');
          const failed = /^Error:|\[error\]/m.test(output);
          d.classList.toggle('has-errors', failed);
          base = failed ? 'done · errors' : 'done';
          status.textContent = base;
          outPre.textContent = output;
        },
        /** Marks the call's widget as gone (replaced/removed) while keeping the line. */
        note(text) {
          d.classList.add('superseded');
          status.textContent = `${base || 'done'} · ${text}`;
        },
      };
    },
    fail(err, retry) {
      endThinking();
      root.classList.remove('pending');
      root.classList.add('error');
      body.textContent = err.message;
      const row = h('div', 'retry-row');
      const b = h('button', 'ghost small', 'Retry');
      b.type = 'button';
      b.addEventListener('click', retry);
      row.append(b);
      body.append(row);
    },
    thinkingMs: () => (thinkStart && thinkEnd ? thinkEnd - thinkStart : 0),
    remove: () => { endThinking(); root.remove(); },
  };
}

/** A frame's height before the page reports one; a page that fills its window keeps it. */
const WIDGET_START_PX = 480;

function widgetFrame({ id, title, html }, { draft = false } = {}) {
  const frame = createFrame(id, html, {
    draft, title: title || id,
    onResize: (px) => { frame.style.height = `${Math.max(px, 40)}px`; },
  });
  frame.style.height = `${WIDGET_START_PX}px`;
  return frame;
}

/**
 * An inline widget: a title bar that collapses it on click, over a frame sized to its page's
 * content. Collapsing shrinks a wrapper, not the frame, so the page keeps its viewport and never
 * reports a bogus height (a full-window page would otherwise stick at whatever it saw hidden).
 */
function widgetCard({ id, title, html, collapsed = false }) {
  const fig = h('figure', 'widget');
  const cap = h('figcaption');
  const label = h('button', 'widget-title', title || 'Widget');
  label.type = 'button';
  const pop = h('button', 'icon-btn', '⧉');
  pop.type = 'button';
  pop.title = 'Open in side pane';
  let companion;
  pop.addEventListener('click', (e) => {
    e.stopPropagation();
    const live = state.inline.get(id)?.card === fig;
    let paneId = live ? mirrorOf(id) : companion;
    if (!panes.has(paneId)) {
      paneId = `${id}-pane`;
      for (let n = 2; getFrame(paneId); n++) paneId = `${id}-pane-${n}`;
    }
    panes.open(paneId, title || id, html);
    // A model's widget: the pane follows its later renders, edits and patches (Run previews don't change).
    if (live) state.mirrors.set(id, paneId);
    else companion = paneId;
  });
  cap.append(label, pop);
  cap.addEventListener('click', () => setWidgetCollapsed(fig, !fig.classList.contains('collapsed')));
  const body = h('div', 'widget-body');
  body.append(widgetFrame({ id, title, html }));
  fig.append(cap, body);
  setWidgetCollapsed(fig, collapsed);
  return fig;
}

function setWidgetCollapsed(fig, on) {
  fig.classList.toggle('collapsed', on);
  fig.querySelector('.widget-title').setAttribute('aria-expanded', String(!on));
}

function truncate(s, n) {
  s = String(s ?? '');
  return s.length > n ? `${s.slice(0, n)}… (${s.length - n} more chars)` : s;
}

// ---------------------------------------------------------------- save (Cmd/Ctrl+S)

// ---------------------------------------------------------------- top-bar popovers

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

/** The connection dot opens what it's connected to, with the model and thinking menus. */
function wireConnectionDetails() {
  wirePopover(el.status, el.connPop, renderModelPicker);
  el.connRetry.addEventListener('click', connect);
  el.modelSelect.addEventListener('change', () => selectModel(el.modelSelect.value));
  el.effortSelect.addEventListener('change', () => {
    state.effort = state.effortPick = el.effortSelect.value;
  });
}

/** The counter toggles the context details. */
function wireContextDetails() {
  const setOpen = wirePopover(el.ctx, el.ctxPop, () => { renderContextDetails(); armNewSession(false); });
  // Closing after Compact leaves its notice in the chat in view.
  el.clearMedia.addEventListener('click', () => { clearMedia(); setOpen(false); });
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
  takeQueue();
  panes.clear();
  resetFrames(); // Also removes draft frames and Run previews.
  clearWebSnapshots();
  state.inline.clear();
  state.mirrors.clear();
  state.drafts.clear();
  state.messages = [];
  state.compaction = null;
  state.chainHead = null;
  state.context.used = null;
  state.modelsUsed = new Set();
  lastStats = null;
  el.messages.replaceChildren(el.empty);
  el.empty.hidden = false;
  following = true;
  updateContext();
  renderModelNote(); // no chat left to reprocess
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

// ---------------------------------------------------------------- layout: panes + resizer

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

init();
