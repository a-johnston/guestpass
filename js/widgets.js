import * as frames from './frames.js';

/** A frame's height before the page reports one; a page that fills its window keeps it. */
const WIDGET_START_PX = 480;

export function createWidgets({ panes, draftHost, h, followScroll, frameRegistry = frames }) {
  const { createFrame, getFrame, removeFrame, resetFrames } = frameRegistry;
  const inline = new Map(); // live widget cards and their tool-call chips, by id
  const drafts = new Map(); // hidden widgets kept available across turns
  const mirrors = new Map(); // widget id → pane id
  let codeRunCounter = 0;

  function renderDraft(widget) {
    draftHost.append(widgetFrame(widget, { draft: true }));
    drafts.set(widget.id, widget);
  }

  function removeDraft(id) {
    if (drafts.delete(id)) removeFrame(id);
  }

  function mountInlineWidget(view, chip, widget) {
    if (inline.has(widget.id)) removeInlineWidget(widget.id, 'replaced');
    const card = widgetCard(widget);
    view.extras.append(card);
    inline.set(widget.id, { card, chip, widget });
    updateMirror(widget.id, widget);
    followScroll();
  }

  /** The open pane mirroring widget `id`, if any. */
  function mirrorOf(id) {
    if (drafts.has(id)) return null;
    const pane = mirrors.get(id);
    if (pane && panes.has(pane)) return pane;
    mirrors.delete(id);
    return null;
  }

  /** Reloads the widget's mirror pane with its new source, in place (it doesn't take focus). */
  function updateMirror(id, { title, html }) {
    const pane = mirrorOf(id);
    if (pane) panes.update(pane, title || id, html);
  }

  /** Open pages for read() without an id, with their current source size. */
  function listPages() {
    const lines = (id) => (getFrame(id)?.html || '').split('\n').length;
    const mirrored = new Map([...mirrors.keys()].map((w) => [mirrorOf(w), w]));
    return [
      ...[...inline].map(([id, e]) => ({ id, kind: 'inline', title: e.widget?.title || '', lines: lines(id) })),
      ...[...drafts].map(([id, w]) => ({ id, kind: 'draft', title: w.title || '', lines: lines(id) })),
      ...panes.ids().map((id) => ({ id, kind: 'pane', title: panes.titleOf(id) || '', lines: lines(id), mirrorOf: mirrored.get(id) ?? null })),
    ];
  }

  /** Reloads a page with edited source where it already is: a widget keeps its place in the chat. */
  function rerenderPage(id, html) {
    const entry = inline.get(id);
    if (entry) {
      entry.widget = { ...entry.widget, html };
      const card = widgetCard({ ...entry.widget, collapsed: entry.card.classList.contains('collapsed') });
      entry.card.replaceWith(card);
      entry.card = card;
      updateMirror(id, entry.widget);
    } else if (drafts.has(id)) {
      renderDraft({ ...drafts.get(id), html });
    } else if (panes.has(id)) {
      panes.open(id, panes.titleOf(id), html);
    }
  }

  /** Removes a live inline widget; its tool-call line stays, marked with `reason`. */
  function removeInlineWidget(id, reason) {
    const entry = inline.get(id);
    if (!entry) return;
    removeFrame(id);
    entry.card.remove();
    entry.chip?.note(reason);
    inline.delete(id);
  }

  function widgetFrame({ id, title, html }, { draft = false } = {}) {
    const frame = createFrame(id, html, {
      draft, title: title || id,
      onResize: (px) => { frame.style.height = `${Math.max(px, 40)}px`; },
    });
    frame.style.height = `${WIDGET_START_PX}px`;
    return frame;
  }

  /**
   * An inline widget: a title bar that collapses it on click, over a frame sized to its page's
   * content. Collapsing shrinks a wrapper, not the frame, so the page keeps its viewport and never
   * reports a bogus height (a full-window page would otherwise stick at whatever it saw hidden).
   */
  function widgetCard({ id, title, html, collapsed = false }) {
    const fig = h('figure', 'widget');
    const cap = h('figcaption');
    const label = h('button', 'widget-title', title || 'Widget');
    label.type = 'button';
    const pop = h('button', 'icon-btn', '⧉');
    pop.type = 'button';
    pop.title = 'Open in side pane';
    let companion;
    pop.addEventListener('click', (e) => {
      e.stopPropagation();
      const live = inline.get(id)?.card === fig;
      let paneId = live ? mirrorOf(id) : companion;
      if (!panes.has(paneId)) {
        paneId = `${id}-pane`;
        for (let n = 2; getFrame(paneId); n++) paneId = `${id}-pane-${n}`;
      }
      panes.open(paneId, title || id, html);
      // A model's widget: the pane follows its later renders, edits and patches (Run previews don't change).
      if (live) mirrors.set(id, paneId);
      else companion = paneId;
    });
    cap.append(label, pop);
    cap.addEventListener('click', () => setWidgetCollapsed(fig, !fig.classList.contains('collapsed')));
    const body = h('div', 'widget-body');
    body.append(widgetFrame({ id, title, html }));
    fig.append(cap, body);
    setWidgetCollapsed(fig, collapsed);
    return fig;
  }

  function setWidgetCollapsed(fig, on) {
    fig.classList.toggle('collapsed', on);
    fig.querySelector('.widget-title').setAttribute('aria-expanded', String(!on));
  }

  /** The page operations available to one tool call. Publications stay local to the turn. */
  function toolUi(view, chip, publications) {
    return {
      mountInline: (w) => mountInlineWidget(view, chip, w),
      inline: {
        has: (id) => inline.has(id),
        remove: (id) => removeInlineWidget(id, 'removed'),
        expand: (id) => { const e = inline.get(id); if (e) setWidgetCollapsed(e.card, false); },
      },
      drafts: {
        has: (id) => drafts.has(id),
        render: renderDraft,
        remove: removeDraft,
        publish: (id) => publications.set(id, drafts.get(id)),
      },
      canRerender: (id) => inline.has(id) || drafts.has(id) || panes.has(id),
      rerender: rerenderPage,
      mirrorOf,
      listPages,
      panes,
    };
  }

  function publishApproved(view, publications) {
    for (const [id, draft] of publications) {
      if (drafts.get(id) !== draft) continue; // edited, replaced or discarded since publish
      removeDraft(id);
      mountInlineWidget(view, null, draft);
    }
  }

  function nextPreviewId() {
    let id = `code-${++codeRunCounter}`;
    while (getFrame(id)) id = `code-${++codeRunCounter}`;
    return id;
  }

  function runPreview(host, html) {
    host.append(widgetCard({ id: nextPreviewId(), title: 'Code preview', html }));
  }

  function openPreview(html) {
    const id = nextPreviewId();
    panes.open(id, `Preview ${codeRunCounter}`, html);
  }

  function reset() {
    panes.clear();
    resetFrames(); // Also removes drafts and Run previews.
    inline.clear();
    mirrors.clear();
    drafts.clear();
  }

  return { toolUi, publishApproved, runPreview, openPreview, reset };
}
