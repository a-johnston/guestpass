import { compactHistory, shouldCompact, learnWindow, COMPACTION } from './compact.js';
import { clearableSummary, markCleared, estimateTokens } from './content.js';
import { buildRequest, sendableHistory } from './requests.js';
import { RENDER_TOOLS } from './tools.js';
import { formatTokens } from './session.js';

export function createContextView({ state, el, notice, compact = compactHistory }) {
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

  let charsPerToken = 4; // calibrated from usage for live estimates only
  let lastLiveUpdate = 0;
  /** Throttled live estimate while a reply streams (servers only report usage at the end). */
  function showLiveContext(p, firstToken) {
    const now = performance.now();
    if (now - lastLiveUpdate < 250) return;
    lastLiveUpdate = now;
    const tokens = Math.round(streamedChars(p) / charsPerToken);
    const secs = firstToken ? (now - firstToken) / 1000 : 0;
    updateContext({ tokens, tps: secs > 0.5 ? tokens / secs : null });
  }

  /** Learns this server/model's chars-per-token from a finished reply, for the next live estimate. */
  function calibrateCharsPerToken(p, usage) {
    const out = usage?.completion_tokens;
    if (!out || out < 20) return;
    const ratio = streamedChars(p) / out;
    if (ratio > 0.5 && ratio < 12) charsPerToken = charsPerToken * 0.5 + ratio * 0.5;
  }

  const compactionCandidate = () => compact(state.messages, {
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
      const compacted = candidate.after + estimateTokens(sendableHistory(state, candidate.upTo, state.toolsSupported));
      const saved = estimateTokens(sendableHistory(state, 0, state.toolsSupported)) - compacted;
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

  function prepareRequest() {
    let req = buildRequest(state);
    if (state.context.max && state.context.used >= COMPACTION.highMark * state.context.max) {
      const candidate = compactionCandidate();
      const compacted = req.fixed + candidate.after + estimateTokens(sendableHistory(state, candidate.upTo, state.toolsSupported));
      const held = req.rebase?.held ?? req.fixed + estimateTokens(sendableHistory(state, 0, state.toolsSupported));
      if (shouldCompact({ used: state.context.used, max: state.context.max, held, compacted })) {
        adoptCompaction('auto', candidate);
        req = buildRequest(state);
      }
    }
    return req;
  }

  function recordUsage(result) {
    if (!result.usage) return;
    const u = result.usage;
    state.context.used = u.total_tokens ?? (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0);
    calibrateCharsPerToken(result, u);
    if (!state.context.reported) Object.assign(state.context, learnWindow(state.context, { finishReason: result.finishReason, used: state.context.used }));
  }

  function setReplyStats(stats) {
    lastStats = stats;
    updateContext(); // drop the live estimate and show the most recently reported usage
  }

  function reset() {
    lastStats = null;
    updateContext();
  }

  return { updateContext, renderContextDetails, showLiveContext, setReplyStats, updateClearMedia, clearMedia, adoptCompaction, prepareRequest, recordUsage, reset };
}
