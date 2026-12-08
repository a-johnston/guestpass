import { renderMarkdown as render } from './markdown.js';
import { mediaRow as renderMedia } from './attachments.js';
import { formatDuration, formatSeconds } from './session.js';
import { flash } from './dom.js';

function truncate(s, n) {
  s = String(s ?? '');
  return s.length > n ? `${s.slice(0, n)}… (${s.length - n} more chars)` : s;
}

export function createTranscript({ messages, empty, h, copyText, runPreview, openPreview,
  renderMarkdown = render, mediaRow = renderMedia, scheduleFrame = requestAnimationFrame,
}) {
  // Auto-follow is a sticky mode rather than "near the bottom": any upward scroll by the user
  // (wheel, keys, touch, scrollbar drag) turns it off, and reaching the bottom turns it back on.
  // A proximity rule kept yanking the view back whenever you'd scrolled up only a little.
  let following = true;

  function wireScrollFollow() {
    const m = messages;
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
    if (following) messages.scrollTop = messages.scrollHeight;
  }

  function append(node) {
    empty.hidden = true;
    messages.append(node);
    followScroll();
    return node;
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

  function notice(text, kind = 'info', action) {
    const n = append(h('div', `notice ${kind}`, text));
    if (action) {
      const b = h('button', 'ghost small', action.label);
      b.type = 'button';
      b.addEventListener('click', () => action.run(b));
      n.append(' ', b);
    }
    return n;
  }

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
      button('▶ Run', () => runPreview(host, code));
      button('⧉ Open in pane', () => openPreview(code));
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
        if (!scheduled) { scheduled = true; scheduleFrame(render); }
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

  function reset() {
    messages.replaceChildren(empty);
    empty.hidden = false;
    resumeFollowing();
  }

  function resumeFollowing() { following = true; }

  return { wireScrollFollow, followScroll, resumeFollowing, addUserMessage, notice, createAssistantView, reset };
}
