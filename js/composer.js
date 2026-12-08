import { createAttachmentTray } from './attachments.js';
import { pickImageMime, canEncodeWebp } from './media.js';

/** One-click prompts on the empty chat; each exercises a different part of the tool set. */
const STARTER_PROMPTS = [
  'Generate an SVG of a pelican riding a bicycle',
  'Plot a sine wave with sliders for amplitude and frequency',
  'Build a small snake game in a side pane',
  'Make a color picker widget that changes the background of a second widget',
];
const PROMPT_MAX_PX = 240;

export function createComposer({ state, el, $, h, document, onSubmit, onBusyChange, submitNow, runTurn,
  createTray = createAttachmentTray,
}) {
  function updatePlaceholder() {
    el.prompt.placeholder = state.busy || state.conn === 'pending' ? 'Queue Message' : 'Message';
  }

  /** The format images are encoded in before sending: WebP for basalt where the browser can, else JPEG. */
  const imageMime = () => pickImageMime({ basalt: state.caps.basalt, canWebp: canEncodeWebp() });

  let tray = null;
  let submitting = false; // waiting for attachments still being compressed

  function wire() {
    const form = $('composer');
    updatePlaceholder();
    tray = createTray({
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
      onSubmit(); // sending is a clear "take me to the latest"
      if (state.busy || state.conn === 'pending') {
        enqueue(text, parts); // during a run: steering; while connecting: sent once the model is known
      } else {
        submitNow(text, parts);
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
    onBusyChange();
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

  function restoreQueue() {
    // Stop means stop: hand queued text back for editing instead of sending it.
    const queued = takeQueue();
    el.prompt.value = [...queued.map((q) => q.text), el.prompt.value].filter(Boolean).join('\n\n');
    tray.restore(queued.flatMap((q) => q.parts));
    autosize();
  }

  return { wire, updatePlaceholder, setBusy, stop, imageMime, takeQueue, restoreQueue, autosize,
    get hasDraft() { return !!el.prompt.value.trim() || tray?.count > 0; },
  };
}
