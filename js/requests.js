import { prepareHistory, coalesceMessages, estimateTokens } from './content.js';
import { normalizeToolIds } from './items.js';
import { buildResponsesBody } from './responses.js';
import { toolDefs, TOOL_SYSTEM_HINT } from './tools.js';

/** Frozen prefix plus whole live messages: nothing in the middle shifts between compactions. */
export function sendableHistory(state, from, toolsOn) {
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

/**
 * The next request. On a chaining server it sends only the messages after state.chainHead, with
 * previous_response_id; otherwise the whole history, trimmed. Besides the body:
 *   used    media the request carries (for fallbackFor)
 *   chained whether it relies on the chain head
 *   held    estimated tokens the server will hold once it has the input (instructions and tools excluded)
 *   rebase  for a chained request, {held}: estimate including instructions and tools
 *   fixed   estimated instructions and tools, shared by the candidate and held comparison
 */
export function buildRequest(state) {
  const toolsOn = state.toolsSupported;
  const system = [state.cfg.system, toolsOn && TOOL_SYSTEM_HINT].filter(Boolean).join('\n\n');
  const tools = toolsOn ? toolDefs({ vision: state.caps.vision }) : undefined;
  const responses = state.api.dialect === 'responses';
  const head = responses && state.api.chain !== false && state.chainHead?.sent < state.messages.length ? state.chainHead : null;
  const history = sendableHistory(state, head ? head.sent : 0, toolsOn);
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
  // Fixed units: held accumulates across requests and must stay comparable with fresh estimates.
  const held = (head?.held ?? 0) + estimateTokens(history);
  const fixed = estimateTokens([{ role: 'system', content: system + (tools ? JSON.stringify(tools) : '') }]);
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
