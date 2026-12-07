// Regexes from tool calls run off the UI thread; the caller terminates a stalled search.
const MATCH_LIMIT = 12;
const CONTEXT = 100;
const MATCH_TEXT_LIMIT = 180;

self.onmessage = ({ data: { text, find, flags, start } }) => {
  const regex = new RegExp(find, `gu${flags ?? ''}`);
  regex.lastIndex = start;
  const snippets = [];
  let line = 1, newline = text.indexOf('\n'), count = 0;
  for (let match; (match = regex.exec(text));) {
    const start = match.index, end = start + match[0].length;
    while (newline !== -1 && newline < start) {
      line++;
      newline = text.indexOf('\n', newline + 1);
    }
    let from = Math.max(0, start - CONTEXT);
    let to = Math.min(text.length, Math.min(end, start + MATCH_TEXT_LIMIT) + CONTEXT);
    if (text.codePointAt(from - 1) > 0xffff) from--;
    if (text.codePointAt(to - 1) > 0xffff) to++;
    let snippet = snippets.at(-1);
    if (snippet && from <= snippet.to) snippet.to = Math.max(snippet.to, to);
    else snippets.push(snippet = { from, to, matches: [] });
    snippet.matches.push({ line, start, end });
    // RegExp.exec doesn't advance past an empty match. Advance by a Unicode code point.
    if (start === end) regex.lastIndex += text.codePointAt(end) > 0xffff ? 2 : 1;
    if (++count === MATCH_LIMIT) {
      self.postMessage({ snippets, next: regex.lastIndex <= text.length ? regex.lastIndex : null });
      return;
    }
  }
  self.postMessage({ snippets, next: null });
};
