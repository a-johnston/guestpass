// Optional request features the server may reject. If a failure matches an active feature's rule,
// the feature is switched off for the session and the request is retried. `caps` entries switch off
// state.caps[key].
// Pure, so it is unit tested under Node.
//
// Media entries come first (their errors often mention "tool" or "content" too) and are stricter:
// switching vision or documents off is sticky and wrong if the failure was really a proxy page,
// a crash while processing an image, or a too-large request.

export const FALLBACKS = [
  { key: 'toolImages', media: true, when: (u) => u.toolImages, match: /image|content|multimodal|array/i },
  { key: 'documents', media: true, caps: true, when: (u) => u.files, match: /file|document|content|type/i, notice: 'This server can’t read attached files, so text files are sent inline and other files are skipped.' },
  { key: 'vision', media: true, caps: true, when: (u) => u.images, match: /image|vision|multimodal|mmproj/i, notice: 'This model doesn’t accept images, so images and screenshots are off for this session.' },
  { key: 'toolsSupported', rejects: toolsRejection, notice: 'Tool calls are disabled for this session.' },
  { key: 'sendReasoning', match: /reasoning/i },
  { key: 'requestUsage', match: /stream_options|include_usage/i },
];

const HTML_PAGE = /^\s*<|<html|<!doctype/i;
const NOT_A_CAPABILITY = /context|too (long|large)|exceed|out of memory|\boom\b|timeout|timed out/i;
const TOOL_FEATURE = '(?:tools(?: param(?:eter)?)?|tool (?:calls?|calling|use)|function (?:calls?|calling))';
const TOOL_TARGET = '(?:model|server|backend|endpoint|API)';
const TOOL_REJECTIONS = [
  new RegExp(`^${TOOL_FEATURE} requires? --jinja\\b`, 'i'),
  /^(?:unsupported|unknown|unrecognized) (?:request )?(?:parameter|field)\s*:?\s*['"`]?tools['"`]?(?=[.!;]|$)/i,
  new RegExp(`^(?:(?:this|the|selected) )?${TOOL_TARGET} (?:does not|doesn['’]t) support ${TOOL_FEATURE}(?=[.!;]|$)`, 'i'),
  new RegExp(`^${TOOL_FEATURE} (?:(?:is|are) )?(?:not (?:supported|available|enabled)|unsupported|disabled)(?: (?:by|for|on) (?:this|the|selected) ${TOOL_TARGET})?(?=[.!;]|$)`, 'i'),
];

/** A tool-history/schema error (e.g. `input` or `tools[0]`) isn't a missing capability. */
function toolsRejection(err) {
  const message = err.message.replace(/^HTTP \d+:\s*/i, '').trim();
  if (HTML_PAGE.test(message) || NOT_A_CAPABILITY.test(message) || (err.param && err.param !== 'tools')) return false;
  if (err.param === 'tools' && ['unsupported_parameter', 'unknown_parameter'].includes(err.code)) return true;
  return TOOL_REJECTIONS.some((pattern) => pattern.test(message));
}

/** Whether an error can mean "this server rejects that kind of media" (a 4xx stating a reason). */
function mediaRejection(err) {
  return err.status >= 400 && err.status < 500 && err.status !== 413
    && !HTML_PAGE.test(err.message) && !NOT_A_CAPABILITY.test(err.message);
}

/**
 * The fallback to apply for a failed request, or null.
 * @param {Error & {status?:number, code?:string, param?:string}} err
 * @param {{images:boolean, toolImages:boolean, files:boolean}} used media the request carried
 * @param {(f:object) => boolean} isOn whether a fallback's feature is still on
 */
export function fallbackFor(err, used, isOn) {
  if (!(err.status >= 400 && err.status < 600)) return null;
  return FALLBACKS.find((f) => isOn(f)
    && (!f.when || f.when(used))
    && (!f.media || mediaRejection(err))
    && (f.rejects ? f.rejects(err) : f.match.test(err.message))) || null;
}
