// Minimal client for an OpenAI-compatible API: the model list, and replies streamed from either
// the Responses API or chat completions (the "dialect"), plus classifiers for their errors.
import { createSSEParser, createAccumulator, createResponsesAccumulator, hasTextLoop } from './stream.js';

function headers(apiKey) {
  const h = { 'Content-Type': 'application/json' };
  if (apiKey) h.Authorization = `Bearer ${apiKey}`;
  return h;
}

/**
 * Turns an opaque fetch failure into something actionable. The message never names the server:
 * share-link recipients see it, and the link shouldn't reveal the address it connects to.
 */
export function explainNetworkError(err, baseUrl) {
  if (err?.name === 'AbortError') return err;
  if (!(err instanceof TypeError)) return err;
  let target;
  try { target = new URL(baseUrl); } catch { return new Error('Invalid server URL.'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
  if (location.protocol === 'https:' && target.protocol === 'http:' && !loopback) {
    return new Error('Blocked: this page is served over HTTPS, so browsers refuse to call a plain-HTTP server. Put the server behind TLS (e.g. a Caddy reverse proxy).');
  }
  return new Error(`The server didn't answer, or the browser blocked its reply. Check that it is up, its TLS certificate is valid, and it sends CORS headers allowing this origin (${location.origin}) and the Authorization header.`);
}

export async function listModels({ baseUrl, apiKey, signal }) {
  let res;
  try {
    res = await fetch(`${baseUrl}/models`, { headers: headers(apiKey), signal });
  } catch (e) {
    throw explainNetworkError(e, baseUrl);
  }
  if (!res.ok) throw new Error(`GET /models failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  const json = await res.json();
  // Keep the server's order: chats start on the model the server lists first.
  return (json.data || json.models || [])
    .map((m) => ({
      id: m.id || m.name,
      name: typeof m.name === 'string' && m.name.trim() ? m.name.trim() : null,
      contextLength: contextLengthOf(m),
      // OpenRouter-style, also reported by basalt: ["text", "image", …]
      inputModalities: Array.isArray(m.architecture?.input_modalities) ? m.architecture.input_modalities : null,
      effort: effortsOf(m),
      // llama.cpp's router mode, and llm-launcher's bridge: "loaded", "loading", "unloaded", …
      status: typeof m.status?.value === 'string' ? m.status.value : null,
    }))
    .filter((m) => m.id);
}

/** Effort names weakest first; names outside it keep the server's order after them. */
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_LABELS = { none: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };

/**
 * The reasoning efforts a /models entry offers (OpenRouter's `reasoning` object, as llm-launcher
 * reports it), or null unless there are at least two to choose from. levels: weakest first.
 * initial: the server's default (default_enabled: false means "none"), else medium, else the
 * weakest level that thinks.
 */
export function effortsOf(m) {
  const listed = m?.reasoning?.supported_efforts;
  if (!Array.isArray(listed)) return null;
  const rank = (e) => { const i = EFFORT_ORDER.indexOf(e); return i === -1 ? EFFORT_ORDER.length : i; };
  const levels = [...new Set(listed.filter((e) => typeof e === 'string' && e))]
    .map((e, i) => ({ e, i }))
    .sort((a, b) => rank(a.e) - rank(b.e) || a.i - b.i)
    .map(({ e }) => e);
  if (levels.length < 2) return null;
  const { default_effort: named, default_enabled: enabled } = m.reasoning;
  const initial = [named, enabled === false && 'none', 'medium'].find((e) => e && levels.includes(e))
    ?? levels.find((e) => e !== 'none');
  return { levels, initial };
}

export const effortLabel = (e) => EFFORT_LABELS[e] ?? e;

/** Context window as reported by various servers' /models entries, if any. */
export function contextLengthOf(m) {
  const n = m?.meta?.n_ctx ?? m?.max_model_len ?? m?.context_length ?? m?.context_window ?? m?.meta?.n_ctx_train;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** llama.cpp-style servers (and basalt) describe themselves at <root>/props. Best effort; null if absent. */
export async function fetchProps({ baseUrl, apiKey }) {
  try {
    const res = await fetch(`${baseUrl.replace(/\/v1$/, '')}/props`, { headers: headers(apiKey) });
    if (!res.ok) return null;
    const json = await res.json();
    return json && typeof json === 'object' ? json : null;
  } catch {
    return null;
  }
}

/** basalt's /v1/status: unlike /props, it is under /v1, so basalt sends CORS headers for it. */
export async function fetchStatus({ baseUrl, apiKey }) {
  try {
    const res = await fetch(`${baseUrl}/status`, { headers: headers(apiKey) });
    if (!res.ok) return null;
    const json = await res.json();
    return json && typeof json === 'object' ? json : null;
  } catch {
    return null;
  }
}

/** Basalt reads documents from 0.3.3; before that it dropped file parts without an error. */
const BASALT_DOCUMENTS_SINCE = [0, 3, 3];

function versionAtLeast(version, min) {
  const v = String(version ?? '').split('.').map((n) => parseInt(n, 10));
  for (let i = 0; i < min.length; i++) {
    const n = Number.isFinite(v[i]) ? v[i] : 0;
    if (n !== min[i]) return n > min[i];
  }
  return true;
}

/**
 * What the model and server accept, from a /models entry, /props and basalt's /v1/status (any may
 * be missing; a browser usually can't read basalt's /props). vision is null when nobody says:
 * callers treat that as "try it".
 */
export function capabilitiesFrom(model, props, status = null) {
  let vision = null;
  if (Array.isArray(model?.inputModalities)) vision = model.inputModalities.includes('image');
  else if (typeof props?.modalities?.vision === 'boolean') vision = props.modalities.vision;
  const basaltCaps = props?.basalt?.capabilities;
  const basaltStatus = status?.service === 'basalt';
  const n = props?.default_generation_settings?.n_ctx;
  return {
    vision,
    documents: (Array.isArray(basaltCaps) && basaltCaps.includes('documents'))
      || (basaltStatus && versionAtLeast(status.engine, BASALT_DOCUMENTS_SINCE)),
    basalt: !!props?.basalt || basaltStatus,
    contextLength: model?.contextLength || (Number.isFinite(n) && n > 0 ? n : null),
  };
}

/**
 * A request failed because the server has no such route (a bare 404/405 page), as opposed to an
 * error from a route that exists: the proxy answers an unknown model with a JSON 404.
 */
export function isMissingRoute(err) {
  return (err?.status === 404 || err?.status === 405) && !err.apiError;
}

/**
 * Why a request carrying previous_response_id failed, if because of it: 'not_found' (the server
 * forgot that response: resend the full history) or 'unsupported' (the server can't chain).
 */
export function chainError(err) {
  if (err?.code === 'previous_response_not_found') return 'not_found';
  if (!(err?.status >= 400 && err.status < 500) || !/previous_response_id/i.test(err.message)) return null;
  return /not found|evicted/i.test(err.message) ? 'not_found' : 'unsupported';
}

/**
 * How to retry a failed request on another path, or null if nothing changes:
 *   'use_chat'      the server has no /responses: switch to chat completions
 *   'resend'        the server forgot the chain head: resend the full history
 *   'stop_chaining' the server refuses previous_response_id: resend the full history, always
 */
export function chainRecovery(err, { dialect, chained }) {
  if (dialect === 'responses' && isMissingRoute(err)) return 'use_chat';
  if (!chained) return null;
  return { not_found: 'resend', unsupported: 'stop_chaining' }[chainError(err)] ?? null;
}

/**
 * The connection indicator's text: the model (if given) and the API carrying the conversation. Stateful
 * means the server keeps responses, so only new messages are sent; `chain` is null until the
 * first reply says.
 */
export function connectionLabel({ model, dialect, chain }) {
  const api = dialect === 'chat' ? 'stateless Chat Completions API'
    : chain === true ? 'stateful Responses API'
    : chain === false ? 'stateless Responses API'
    : 'Responses API';
  return `Connected${model ? ` to ${model}` : ''} using the ${api}`;
}

export class GenerationLoopError extends Error {
  name = 'GenerationLoopError';
}

/**
 * Streams one reply. dialect 'chat' posts to /chat/completions; 'responses' posts `body` as is
 * to /responses. onUpdate receives the partial accumulated reply ({content, reasoning,
 * toolCalls, …}) as it arrives. Resolves to the final reply; for 'responses' it also carries
 * responseId and stored. HTTP errors carry status, any API error code and parameter, and apiError
 * (the body was a JSON error object, i.e. the route exists). A detected text loop cancels the
 * stream and throws GenerationLoopError after delivering the last partial reply.
 */
export async function streamChat({ baseUrl, apiKey, body, signal, onUpdate, dialect = 'chat' }) {
  const responses = dialect === 'responses';
  let res;
  try {
    res = await fetch(`${baseUrl}/${responses ? 'responses' : 'chat/completions'}`, {
      method: 'POST',
      headers: headers(apiKey),
      body: JSON.stringify(responses ? body : { ...body, stream: true }),
      signal,
    });
  } catch (e) {
    throw explainNetworkError(e, baseUrl);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let msg = text;
    let apiErr = null;
    try {
      const e = JSON.parse(text).error;
      if (e && typeof e === 'object') apiErr = e;
      msg = e?.message || text;
    } catch {}
    const err = new Error(`HTTP ${res.status}: ${String(msg).slice(0, 500) || res.statusText}`);
    err.status = res.status;
    err.apiError = !!apiErr;
    if (apiErr?.code) err.code = apiErr.code;
    if (typeof apiErr?.param === 'string') err.param = apiErr.param;
    throw err;
  }

  const acc = responses ? createResponsesAccumulator() : createAccumulator();
  const type = res.headers.get('content-type') || '';
  if (!type.includes('text/event-stream') && type.includes('json')) {
    const json = await res.json(); // server ignored stream:true
    acc.apply(responses ? { type: 'response.completed', response: json } : json);
    onUpdate?.(acc.result());
    return acc.result();
  }

  let contentLength = 0, reasoningLength = 0;
  const parser = createSSEParser((data) => {
    let chunk;
    try { chunk = JSON.parse(data); } catch { return; } // non-JSON keepalives etc.
    acc.apply(chunk);
    const partial = acc.result();
    onUpdate?.(partial);
    if (!partial.finishReason && (
      (partial.content.length > contentLength && hasTextLoop(partial.content)) ||
      (partial.reasoning.length > reasoningLength && hasTextLoop(partial.reasoning))
    )) throw new GenerationLoopError('Stopped because the model was repeating itself.');
    contentLength = partial.content.length;
    reasoningLength = partial.reasoning.length;
  });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parser.push(decoder.decode(value, { stream: true }));
    }
    parser.push(decoder.decode());
    parser.end();
    return acc.result();
  } catch (e) {
    // Throwing leaves any later events in this chunk unprocessed. Cancel fetch's body as well.
    reader.cancel().catch(() => {});
    throw e;
  } finally {
    reader.releaseLock();
  }
}
