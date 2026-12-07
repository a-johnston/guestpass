// Web responses are kept separately from widgets and tool history. Only the requested slice
// goes to the model; subsequent reads/searches never re-request the URL.
const MAX_BYTES = 256 * 1024;
const MAX_SNAPSHOTS = 8;
const PAGE_CHARS = 6000;
const FETCH_TIMEOUT_MS = 10000;
const SEARCH_TIMEOUT_MS = 1500;
const snapshots = new Map();
let nextId = 0;

/** Drops saved responses so they can't be read by a new chat. */
export function clearWebSnapshots() {
  snapshots.clear();
}

export async function runWebFetch(args) {
  const { url, id, find, flags, offset = 0, length = PAGE_CHARS } = args ?? {};
  if ((url == null) === (id == null)) return 'Error: supply exactly one of url or id.';
  if (!Number.isSafeInteger(offset) || offset < 0) return 'Error: offset must be a nonnegative integer.';
  if (!Number.isSafeInteger(length) || length < 1 || length > PAGE_CHARS) {
    return `Error: length must be between 1 and ${PAGE_CHARS}.`;
  }
  const searching = find != null;
  if ((!searching && flags != null) || (searching && args.length != null)) {
    return 'Error: flags is for regex search; length is for reading.';
  }
  if (searching) {
    if (typeof find !== 'string' || !find.length || find.length > 256) {
      return 'Error: find must be a regex pattern of 1–256 characters.';
    }
    if (flags != null && (typeof flags !== 'string' || !/^[ims]*$/.test(flags))) {
      return 'Error: supported regex flags are i, m, and s.';
    }
    try { new RegExp(find, `gu${flags ?? ''}`); } catch { return 'Error: invalid regex pattern or flags.'; }
  }

  try {
    let entry;
    if (url != null) {
      const target = publicUrl(url);
      if (!target) return 'Error: expected an HTTPS URL (max 2048 characters) with a public hostname and no credentials.';
      const response = await fetchInSandbox(target);
      if (response.skipped) return `HTTP ${response.status} · ${response.type}: this is not a supported text response.`;
      const responseId = `web-${++nextId}`;
      entry = { id: responseId, ...response };
      snapshots.set(responseId, entry);
      if (snapshots.size > MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value);
    } else {
      entry = snapshots.get(id);
      if (!entry) return 'Error: unknown or expired web response id.';
    }

    const { text, capped, status, type } = entry;
    const header = `${entry.id} · HTTP ${status} · ${type || 'no content type'} · ${text.length} UTF-16 units${capped ? ' · body capped at 256 KiB; only the prefix is available' : ''}`;
    if (offset > text.length) return `${header}\nError: offset is past the end of the available response.`;
    const start = boundary(text, offset);
    if (searching) {
      try {
        const { snippets, next } = await searchInWorker({ text, find, flags, start });
        const results = snippets.map(({ from, to, matches }) => {
          const locations = matches.map(({ line, start, end }) => `line ${line} [${start}, ${end})`).join(', ');
          return `Matches: ${locations}\nSnippet [${from}, ${to}):\n${text.slice(from, to)}`;
        });
        const more = next == null ? '' : ` Continue scanning with id="${entry.id}", offset=${next}, and the same find/flags.`;
        return `${header}\n${results.length ? `${results.length} snippet(s) from offset ${start}.` : `No matches from offset ${start}.`}${more}${results.length ? `\n\n${results.join('\n\n')}` : ''}`;
      } catch (e) {
        return `${header}\nError: ${e.message}`;
      }
    }
    const end = boundary(text, Math.min(start + length, text.length));
    const more = end < text.length ? ` Continue with id="${entry.id}", offset=${end}.` : '';
    return `${header}\nText [${start}, ${end}).${more}\n${text.slice(start, end)}`;
  } catch (e) {
    return `Error: ${e.message}`;
  }
}

// Don't split a supplementary character at a tool boundary. Offsets otherwise use JS string indexes.
function boundary(text, offset) {
  const c = text.charCodeAt(offset), prev = text.charCodeAt(offset - 1);
  return c >= 0xdc00 && c <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff ? offset + 1 : offset;
}

// An input guard, not a DNS or network sandbox: browsers still decide whether a request can be made/read.
function publicUrl(input) {
  if (typeof input !== 'string' || input.length > 2048) return null;
  try {
    const url = new URL(input);
    const host = url.hostname.replace(/\.$/, '');
    if (url.protocol !== 'https:' || url.username || url.password ||
        !/\.[a-z][a-z\d-]*$/i.test(host) || /(?:^|\.)(localhost|local|internal|home\.arpa)$/i.test(host)) return null;
    url.hash = '';
    return url.href;
  } catch { return null; }
}

function fetchInSandbox(url) {
  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.hidden = true;
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    // No model or remote text is interpolated into the document. This frame has no widget/kv bridge.
    frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; connect-src https:"><script>(${sandboxFetch})(${MAX_BYTES}, ${FETCH_TIMEOUT_MS - 1000})</script>`;
    const finish = (done, value) => {
      clearTimeout(timer);
      window.removeEventListener('message', receive);
      frame.remove();
      done(value);
    };
    const receive = (e) => {
      if (!frame.contentWindow || e.source !== frame.contentWindow || e.origin !== 'null') return;
      const result = e.data;
      if (result?.error) finish(reject, new Error(result.error));
      else if (typeof result?.status === 'number') finish(resolve, result);
    };
    const timer = setTimeout(() => finish(reject, new Error('web fetch timed out.')), FETCH_TIMEOUT_MS);
    window.addEventListener('message', receive);
    frame.addEventListener('load', () => frame.contentWindow?.postMessage({ url }, '*'), { once: true });
    document.body.append(frame);
  });
}

// Serialized into the fixed srcdoc above. Keep this function self-contained.
function sandboxFetch(maxBytes, timeout) {
  window.addEventListener('message', async function receive(e) {
    if (e.source !== parent || typeof e.data?.url !== 'string') return;
    window.removeEventListener('message', receive);
    const reply = (data) => parent.postMessage(data, e.origin === 'null' ? '*' : e.origin);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const response = await fetch(e.data.url, {
        method: 'GET', mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer',
        redirect: 'error', cache: 'no-store', signal: ctrl.signal,
      });
      const type = (response.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase().slice(0, 120);
      const status = response.status;
      if (response.body && type && !/^text\//.test(type) &&
          !/^application\/(?:json|javascript|x-javascript|x-ndjson|xml|yaml)$/.test(type) && !/\+(json|xml)$/.test(type)) {
        reply({ status, type, skipped: true });
        return;
      }
      let text = '', capped = false;
      if (response.body) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let remaining = maxBytes;
        while (true) {
          const { done, value } = await reader.read();
          if (done) { text += decoder.decode(); break; }
          const kept = value.subarray(0, remaining);
          remaining -= kept.length;
          text += decoder.decode(kept, { stream: true });
          // Don't flush a partial UTF-8 character at the cap.
          if (value.length > kept.length) { capped = true; break; }
        }
      }
      reply({ status, type, text, capped });
    } catch {
      reply({ error: ctrl.signal.aborted ? 'web fetch timed out.' : 'web fetch failed (browser policy such as CORS, a redirect, or a network error).' });
    } finally {
      clearTimeout(timer);
      ctrl.abort(); // Also stop any unread body after reaching the cap or skipping its type.
    }
  });
}

function searchInWorker(query) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./web-search-worker.js', import.meta.url));
    const finish = (done, value) => { clearTimeout(timer); worker.terminate(); done(value); };
    const timer = setTimeout(() => finish(reject, new Error('regex search timed out; try a simpler pattern.')), SEARCH_TIMEOUT_MS);
    worker.onmessage = (e) => finish(resolve, e.data);
    worker.onerror = (e) => { e.preventDefault(); finish(reject, new Error('could not run regex search.')); };
    worker.postMessage(query);
  });
}
