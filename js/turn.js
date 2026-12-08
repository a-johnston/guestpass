import { streamChat as stream, GenerationLoopError, chainRecovery } from './api.js';
import { runTool as invokeTool, RENDER_TOOLS, sanitizeId } from './tools.js';
import { fallbackFor } from './fallbacks.js';
import { COMPACTION } from './compact.js';
import { runRecall } from './recall.js';
import { estimateTokens } from './content.js';

const MAX_TOOL_ROUNDS = 25; // granular tools (edit/read) take more rounds; Continue resumes past it
const MAX_CONSECUTIVE_LOOPS = 3; // the original loop plus two automatic retries
const LOOP_RECOVERY_PROMPT = 'Harness: Looping detected; the previous response was cut off. Continue the task without repeating the previous text.';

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

export function createTurn({ state, context, transcript, widgets, composer, connection, pushUser,
  streamChat = stream, runTool = invokeTool,
}) {
  const { notice } = transcript;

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
  async function run() {
    composer.setBusy(true);
    state.stopRequested = false;
    let rounds = 0;
    let consecutiveLoops = 0;
    let continuedAtLimit = false; // one recovery per run prevents a no-progress retry loop
    // Only present the versions explicitly approved in this run, after a complete final reply.
    const publications = new Map();
    try {
      for (;;) {
        const queued = composer.takeQueue();
        if (queued.length) {
          publications.clear();
          queued.forEach((q) => pushUser(q.text, q.parts));
          rounds = 0;
        }
        if (rounds++ >= MAX_TOOL_ROUNDS) {
          notice(`Paused after ${MAX_TOOL_ROUNDS} tool rounds in a row.`, 'warn', {
            label: 'Continue',
            run: (button) => {
              if (state.busy) return;
              button.remove();
              run(); // history ends with the last tool results, so this just takes the next step
            },
          });
          return;
        }

        const ctrl = new AbortController();
        state.stream = ctrl;
        state.interrupt = false;
        const view = transcript.createAssistantView();
        let partial = null;
        let result;
        const started = performance.now();
        let firstToken = 0; // first real output (role-only / empty chunks don't count)
        const req = context.prepareRequest();
        const snapshot = state.compaction;
        const { body, used, chained, held } = req;
        const { dialect } = state.api;
        const stopWaiting = connection.showWaiting(view, body.model);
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
                connection.answeredBy(body.model);
              }
              partial = p;
              view.update(p);
              context.showLiveContext(p, firstToken);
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
            connection.showConnection();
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
            if (state.compaction) context.adoptCompaction('quiet');
            view.remove();
            if (fallback.key === 'toolsSupported') {
              connection.renderToolStatus();
              notice(`${fallback.notice} Server response: ${e.message}`, 'warn');
            } else if (fallback.notice) notice(fallback.notice, 'warn');
            rounds--;
            continue;
          }
          view.fail(e, () => { view.remove(); run(); });
          return;
        } finally {
          stopWaiting();
        }
        state.stream = null;
        consecutiveLoops = 0;
        if (body.model) state.modelsUsed.add(body.model);
        connection.answeredBy(body.model);
        context.recordUsage(result);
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
        const stats = computeStats({ started, firstToken, ended, usage: result.usage, timings: result.timings });
        context.setReplyStats(stats);
        view.finish(result, { stats });
        const msg = withThinking({ role: 'assistant', content: result.content }, result.reasoning, view);
        if (result.toolCalls.length) msg.tool_calls = result.toolCalls;
        state.messages.push(msg);
        if (dialect === 'responses') {
          if (state.api.chain !== false) state.api.chain = result.stored;
          connection.showConnection();
          const reply = { role: 'assistant', content: result.content, reasoning_content: result.reasoning, tool_calls: result.toolCalls };
          // A results-only delta cannot repair reused ids in the server's stored history.
          // Fall back to the full send, where both sides can be assigned unique wire ids.
          const callIds = new Set(result.toolCalls.map((c) => c.id));
          const uniqueCalls = callIds.size === result.toolCalls.length;
          const reusedCalls = callIds.size > 0 && state.messages.some((previous) => previous !== msg &&
            previous.tool_calls?.some((c) => callIds.has(c.id)));
          state.chainHead = result.stored && state.api.chain && uniqueCalls && !reusedCalls && snapshot === state.compaction && !result.toolCalls.some((c) => c.cutOff)
            ? { id: result.responseId, sent: state.messages.length, held: held + estimateTokens([reply]) }
            : null;
        }
        for (const call of result.toolCalls) {
          const chip = view.addToolCall(call);
          let output;
          try {
            output = call.cutOff
              ? `Error: this call was cut off at the ${atContextLimit ? 'context' : 'output'} limit and was not run. Make it again.`
              : await runTool(call.function.name, call.function.arguments, {
                ...widgets.toolUi(view, chip, publications),
                imageMime: composer.imageMime,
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
          context.updateClearMedia();
        }
        if (state.stopRequested) return;
        if (atContextLimit && !continuedAtLimit) {
          continuedAtLimit = true;
          context.adoptCompaction('limit');
          if (!result.toolCalls.length) pushUser('Your previous reply was cut off at the context limit. Older history has been compacted; continue where you left off.');
          continue;
        }
        if (!result.toolCalls.length) {
          if (state.queue.length) continue;
          if (result.finishReason === 'stop') widgets.publishApproved(view, publications);
          return;
        }
      }
    } finally {
      state.stream = null;
      context.updateContext(); // drop any live estimate left by an interrupted or failed stream
      if (state.stopRequested && state.queue.length) composer.restoreQueue();
      composer.setBusy(false);
    }
  }

  return { run };
}
