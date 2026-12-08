import {
  listModels as requestModels, fetchProps as requestProps, fetchStatus as requestStatus,
  capabilitiesFrom, connectionLabel, effortLabel,
} from './api.js';
import { formatTokens } from './session.js';

const CONNECT_TIMEOUT_MS = 10000;
const STATUS_POLL_MS = 1000;

export function createConnection({ state, el, h, notice, updateContext, onStatusChange, onReady,
  listModels = requestModels, fetchProps = requestProps, fetchStatus = requestStatus,
}) {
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
    onStatusChange();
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
      onStatusChange();
      // Capabilities before the first send: they decide how attachments and tools are offered.
      const [props, status] = await Promise.all([fetchProps({ baseUrl, apiKey }), fetchStatus({ baseUrl, apiKey })]);
      state.server = { props, status };
      applyModelCaps();
      updateContext();
      onReady();
    } catch (e) {
      state.conn = 'failed';
      onStatusChange();
      const why = e.name === 'TimeoutError' ? `No response after ${CONNECT_TIMEOUT_MS / 1000} s.` : e.message;
      const reason = `Couldn't connect. ${why}${/[.!?]$/.test(why) ? '' : '.'}`;
      setStatus('warn', reason);
      const waiting = state.queue.length ? ' Your queued message is waiting: retry, or use its "Send now" to try without a model.' : '';
      connectNotice = notice(`${reason}${waiting}`, 'warn', { label: 'Retry', run: connect });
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

  /** The connection dot opens what it's connected to, with the model and thinking menus. */
  function wire(wirePopover) {
    wirePopover(el.status, el.connPop, renderModelPicker);
    el.connRetry.addEventListener('click', connect);
    el.modelSelect.addEventListener('change', () => selectModel(el.modelSelect.value));
    el.effortSelect.addEventListener('change', () => {
      state.effort = state.effortPick = el.effortSelect.value;
    });
  }

  return { connect, wire, selectModel, renderModelPicker, renderModelNote, renderToolStatus, answeredBy, showConnection, showWaiting };
}
