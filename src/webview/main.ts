// src/webview/main.ts — Webview entry point (runs in browser context).
// No vscode module; uses acquireVsCodeApi() provided by VS Code's webview runtime.

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
};

const vscode = acquireVsCodeApi();

// ── State ─────────────────────────────────────────────────────────────────────

/** Last renderComments payload — retained so gutter can be re-rendered on demand. */
let _lastComments: GutterComment[] = [];

/** Drag-detection state — used to distinguish intentional highlight from double-click. */
let _mouseDown = false;
let _wasDragging = false;
let _dragStartX = 0;
let _dragStartY = 0;

/** Temporary span wrapping the selected text while the comment form is open. */
let _draftAnchorSpan: HTMLSpanElement | null = null;

// ── Editor state ──────────────────────────────────────────────────────────────
// The preview is always editable (WYSIWYG). Changes auto-save on a debounce;
// there is no explicit edit-mode toggle and no Save/Cancel step.

let _markdownSource = '';
let _currentFilePath = '';

/** Markdown last written to disk — guards against redundant auto-saves. */
let _lastSavedMarkdown = '';
/** Debounce handle for auto-save. */
let _saveTimer: ReturnType<typeof setTimeout> | undefined;
/** rAF handle for batching gutter re-layout during typing. */
let _gutterReflowRaf = 0;

/** Set while a toolbar button is applying formatting, so the comment form's
 *  blur handler doesn't cancel the pending anchor out from under it. */
let _toolbarActionInProgress = false;
/** The currently open comment form + its pending anchor id (if any). */
let _activeFormEl: HTMLElement | null = null;
let _activePendingAnchorId: string | null = null;

// ── Boot ─────────────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
  vscode.postMessage({ type: 'ready' });

  // Inject toolbar before #canvas
  const toolbar = _createToolbar();
  const canvasEl = document.getElementById('canvas');
  if (canvasEl) {
    document.body.insertBefore(toolbar, canvasEl);
  } else {
    document.body.prepend(toolbar);
  }

  // Delegated anchor-click handler: clicking highlighted text in preview
  // makes the corresponding gutter card's left-edge line thick + white.
  const previewEl = document.getElementById('preview');
  if (previewEl) {
    // Preview is always editable — WYSIWYG with auto-save.
    previewEl.contentEditable = 'true';
    (previewEl as HTMLElement).spellcheck = true;
    previewEl.classList.add('preview--editing');
    previewEl.addEventListener('input', _onPreviewInput);
    previewEl.addEventListener('keydown', _onPreviewKeydown);
    // Flush any pending auto-save when focus leaves the document body.
    previewEl.addEventListener('blur', _flushSave);

    previewEl.addEventListener('click', (e: MouseEvent) => {
      const anchor = (e.target as HTMLElement).closest('.comment-anchor') as HTMLElement | null;
      document.querySelectorAll('.gutter-card--selected').forEach((el) => {
        el.classList.remove('gutter-card--selected');
      });
      if (anchor) {
        const id = anchor.dataset['commentId'];
        if (id) {
          const card = document.querySelector(`.gutter-card[data-comment-id="${id}"]`);
          card?.classList.add('gutter-card--selected');
        }
      }
    });

    previewEl.addEventListener('dblclick', () => {
      _processSelection();
    });

    // Re-layout gutter cards on resize — text reflows change anchor vertical positions.
    new ResizeObserver(() => {
      if (_lastComments.length > 0) {
        _renderGutter(_lastComments);
      }
    }).observe(previewEl);
  }

  // Cmd+Z / Cmd+Shift+Z: route to host undo/redo when focus is not inside
  // a contentEditable or text field (those use native browser undo instead).
  document.addEventListener('keydown', (e: KeyboardEvent) => {
    if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z') return;
    const el = document.activeElement as HTMLElement | null;
    if (el && (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')) return;
    e.preventDefault();
    vscode.postMessage({ type: e.shiftKey ? 'redo' : 'undo' });
  });
});

// ── Auto-save ──────────────────────────────────────────────────────────────────

/** Fired on every edit to the preview: reflow gutter cards + schedule a save. */
function _onPreviewInput(): void {
  _scheduleGutterReflow();
  _scheduleSave();
}

function _onPreviewKeydown(e: KeyboardEvent): void {
  // Ctrl/Cmd+S: flush the pending auto-save immediately (no dialog).
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    _flushSave();
  }
}

function _scheduleSave(): void {
  if (_saveTimer) clearTimeout(_saveTimer);
  _saveTimer = setTimeout(_flushSave, 500);
}

/** Convert the live preview to markdown and persist it if it changed. */
function _flushSave(): void {
  if (_saveTimer) {
    clearTimeout(_saveTimer);
    _saveTimer = undefined;
  }
  if (!_currentFilePath) return;
  const preview = document.getElementById('preview');
  if (!preview) return;
  const md = _htmlToMarkdown(preview.innerHTML);
  if (md === _lastSavedMarkdown) return;
  _lastSavedMarkdown = md;
  _markdownSource = md;
  vscode.postMessage({ type: 'saveFile', filePath: _currentFilePath, markdown: md });
}

/** Batch gutter re-layout to once per frame while the user is typing. */
function _scheduleGutterReflow(): void {
  if (_gutterReflowRaf) return;
  _gutterReflowRaf = requestAnimationFrame(() => {
    _gutterReflowRaf = 0;
    if (_lastComments.length > 0) _renderGutter(_lastComments);
  });
}

// ── Draft anchor helpers ──────────────────────────────────────────────────────

function _removeDraftAnchor(): void {
  if (_draftAnchorSpan) {
    _draftAnchorSpan.replaceWith(...Array.from(_draftAnchorSpan.childNodes));
    _draftAnchorSpan = null;
  }
  // Also unwrap any draft spans left behind — e.g. cloned into a new block by a
  // formatting action (heading/paragraph/blockquote) that ran while text was
  // selected, since those rebuild the block via innerHTML.
  document.getElementById('preview')
    ?.querySelectorAll('span.comment-draft-anchor')
    .forEach((s) => s.replaceWith(...Array.from(s.childNodes)));
}

// ── T020: drag-to-highlight selection handler ────────────────────────────────

document.addEventListener('mousedown', (e: MouseEvent) => {
  if (e.button !== 0) return;
  _mouseDown = true;
  _wasDragging = false;
  _dragStartX = e.clientX;
  _dragStartY = e.clientY;
});

document.addEventListener('mousemove', (e: MouseEvent) => {
  if (!_mouseDown) return;
  const dx = e.clientX - _dragStartX;
  const dy = e.clientY - _dragStartY;
  if (Math.sqrt(dx * dx + dy * dy) > 4) {
    _wasDragging = true;
  }
});

document.addEventListener('mouseup', (e: MouseEvent) => {
  if (e.button !== 0) return;
  const wasDragging = _wasDragging;
  _mouseDown = false;
  _wasDragging = false;

  if (!wasDragging) return;

  _processSelection();
});

/** Shared handler for both drag and double-click text selection in #preview. */
function _processSelection(): void {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) { console.log('[comment] exit: no selection or collapsed'); return; }

  const selectedText = sel.toString().trim();
  if (!selectedText) { console.log('[comment] exit: empty/whitespace selection'); return; }

  const preview = document.getElementById('preview');
  const range = sel.getRangeAt(0);
  // Only handle selections entirely within #preview (rejects drags that start/end in the gutter)
  if (!preview || !preview.contains(range.startContainer) || !preview.contains(range.endContainer)) {
    console.log('[comment] exit: selection outside #preview', {
      startInPreview: preview?.contains(range.startContainer),
      endInPreview: preview?.contains(range.endContainer),
    });
    return;
  }

  // Reject selections that partially overlap an existing comment anchor mark.
  // Allow: selection fully inside a mark, or selection fully containing a mark.
  // Reject: selection that crosses a mark boundary from one side only.
  //
  // We compare against the mark's *content* range (selectNodeContents) so the
  // boundary positions line up regardless of whether the range endpoints are
  // given as (text-node, 0) or (parent, child-index).
  for (const mark of Array.from(preview.querySelectorAll('mark.comment-anchor'))) {
    if (!range.intersectsNode(mark)) continue;
    const markRange = document.createRange();
    markRange.selectNodeContents(mark);
    const cmpStart = range.compareBoundaryPoints(Range.START_TO_START, markRange);
    const cmpEnd = range.compareBoundaryPoints(Range.END_TO_END, markRange);
    const fullyContains = cmpStart <= 0 && cmpEnd >= 0;
    const fullyInside = cmpStart >= 0 && cmpEnd <= 0;
    console.log('[comment] anchor overlap check', {
      markText: mark.textContent?.slice(0, 40),
      fullyInside,
      fullyContains,
      cmpStart,
      cmpEnd,
    });
    if (!fullyInside && !fullyContains) {
      console.log('[comment] exit: partial overlap with existing mark');
      return;
    }
  }

  const firstRect = range.getClientRects()[0] ?? range.getBoundingClientRect();
  // Position everything in the gutter relative to the gutter's OWN top edge.
  // Both rects come from the same viewport frame, so their difference is stable
  // under scroll and unaffected by the always-on toolbar's height (the gutter's
  // absolute-positioning origin sits below that toolbar).
  const gutter = document.getElementById('gutter');
  const gutterTop = gutter?.getBoundingClientRect().top ?? 0;
  const rectTop = firstRect.top - gutterTop;
  const rectLeft = firstRect.left;

  const occurrenceIndex = _countOccurrencesBefore(selectedText, range);

  console.log('[comment] posting textSelected', { selectedText: selectedText.slice(0, 80), occurrenceIndex, rectTop });

  _removeDraftAnchor();
  try {
    const span = document.createElement('span');
    span.className = 'comment-draft-anchor';
    range.surroundContents(span);
    _draftAnchorSpan = span;
  } catch {
    console.log('[comment] surroundContents failed (cross-element selection) — continuing without draft highlight');
  }

  // Persist any pending edits first so the host locates the anchor in a source
  // that matches the text the user just selected (messages are handled in order).
  _flushSave();

  vscode.postMessage({
    type: 'textSelected',
    selectedText,
    occurrenceIndex,
    rectTop,
    rectLeft,
  });
}

/**
 * Inline elements that are transparent to text matching — text inside or around
 * them is considered a single logical run (mirrors _INLINE_TAGS in previewPanel).
 */
const _INLINE_TAGS = new Set([
  'A', 'ABBR', 'B', 'BDI', 'CITE', 'CODE', 'DATA', 'DEL', 'DFN', 'EM',
  'I', 'INS', 'KBD', 'MARK', 'Q', 'S', 'SAMP', 'SMALL', 'SPAN', 'STRONG',
  'SUB', 'SUP', 'TIME', 'U', 'VAR', 'WBR',
]);

/**
 * Count how many times `text` appears in the rendered DOM within `#preview`
 * BEFORE the start of `range` (exclusive), matching with whitespace-insensitive
 * semantics so selections that span inline tags, `<br>`, and block boundaries
 * are counted consistently with how the host locates anchors in the source.
 */
function _countOccurrencesBefore(text: string, range: Range): number {
  const preview = document.getElementById('preview');
  if (!preview) return 0;

  // Build one flat virtualText covering the entire preview:
  //   - Every character from TEXT nodes is appended (raw).
  //   - <br> appends '\n' as a synthesized character.
  //   - Any block-level element boundary appends ' '.
  //   - Inline elements contribute nothing (transparent).
  const walker = document.createTreeWalker(
    preview,
    NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
  );
  let virtualText = '';
  let rawCutoff = -1; // index in virtualText where `range.startContainer` begins

  let n = walker.nextNode();
  while (n) {
    if (n.nodeType === Node.ELEMENT_NODE) {
      const tag = (n as Element).tagName;
      if (tag === 'BR') {
        virtualText += '\n';
      } else if (!_INLINE_TAGS.has(tag) && virtualText.length > 0) {
        virtualText += ' ';
      }
    } else {
      const textNode = n as Text;
      const raw = textNode.textContent ?? '';
      if (textNode === range.startContainer && rawCutoff === -1) {
        rawCutoff = virtualText.length + range.startOffset;
      } else if (rawCutoff === -1 &&
                 range.startContainer.nodeType === Node.ELEMENT_NODE &&
                 range.startContainer.contains(textNode)) {
        // Range start was given as (element, offset) — first contained text
        // node at or after that offset marks the cutoff.
        rawCutoff = virtualText.length;
      }
      virtualText += raw;
    }
    n = walker.nextNode();
  }

  if (rawCutoff === -1) rawCutoff = virtualText.length;

  // Normalize virtualText and the selection text identically, then count
  // occurrences of the normalized selection text before the normalized cutoff.
  const norm = _normalizeWhitespaceWithMap(virtualText);
  const normText = _normalizeWhitespaceWithMap(text).normalized;
  if (!normText) return 0;

  let normCutoff = norm.normalized.length;
  for (let i = 0; i < norm.map.length; i++) {
    if (norm.map[i] >= rawCutoff) { normCutoff = i; break; }
  }

  const searchIn = norm.normalized.slice(0, normCutoff);
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = searchIn.indexOf(normText, pos);
    if (idx === -1) break;
    count++;
    pos = idx + 1;
  }
  return count;
}

/**
 * Collapse whitespace runs to a single space, strip leading/trailing whitespace,
 * return normalized string + map from normalized index → original index.
 */
function _normalizeWhitespaceWithMap(s: string): { normalized: string; map: number[] } {
  let normalized = '';
  const map: number[] = [];
  let prevWasSpace = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      if (!prevWasSpace && normalized.length > 0) {
        normalized += ' ';
        map.push(i);
        prevWasSpace = true;
      }
    } else {
      normalized += c;
      map.push(i);
      prevWasSpace = false;
    }
  }
  while (normalized.endsWith(' ')) {
    normalized = normalized.slice(0, -1);
    map.pop();
  }
  return { normalized, map };
}

// ── Message dispatcher ────────────────────────────────────────────────────────

window.addEventListener('message', (event: MessageEvent) => {
  const msg = event.data as { type: string };
  dispatch(msg);
});

function dispatch(msg: { type: string; [key: string]: unknown }): void {
  switch (msg.type) {
    case 'setFileContent':
      setFileContent(msg as unknown as SetFileContentMessage);
      break;
    case 'renderComments':
      renderComments(msg as unknown as RenderCommentsMessage);
      break;
    case 'showCommentForm':
      showCommentForm(msg as unknown as ShowCommentFormMessage);
      break;
    case 'setTheme':
      document.body.className = String(msg['themeClass'] ?? '');
      break;
  }
}

// ── Message types ─────────────────────────────────────────────────────────────

interface SetFileContentMessage {
  type: 'setFileContent';
  html: string;
  markdown: string;
  filePath: string;
}

interface RenderCommentsMessage {
  type: 'renderComments';
  comments: GutterComment[];
}

interface ShowCommentFormMessage {
  type: 'showCommentForm';
  pendingAnchorId: string;
  rectTop: number;
  rectLeft: number;
  anchorPreview: string;
}

interface UpdateCommentMessage {
  type: 'updateComment';
  commentId: string;
  body: string;
}

interface GutterComment {
  id: string;
  anchorPreview: string;
  body: string;
  createdAt: string;
  rectTop: number;
  isOrphaned: boolean;
}

// ── Handlers ──────────────────────────────────────────────────────────────────

function setFileContent(msg: SetFileContentMessage): void {
  _markdownSource = msg.markdown;
  _lastSavedMarkdown = msg.markdown;
  _currentFilePath = msg.filePath;

  const preview = document.getElementById('preview');
  if (preview) {
    preview.innerHTML = msg.html;
    // Preserve always-editable state across re-renders.
    preview.contentEditable = 'true';
    (preview as HTMLElement).spellcheck = true;
    preview.classList.add('preview--editing');
  }
  // Re-render gutter with updated DOM positions now that new HTML is set
  if (_lastComments.length > 0) {
    _renderGutter(_lastComments);
  }
}

// ── T022: showCommentForm ────────────────────────────────────────────────────

function showCommentForm(msg: ShowCommentFormMessage): void {
  const gutter = document.getElementById('gutter');
  if (!gutter) return;

  // Remove any existing inline input
  const existing = gutter.querySelector('.comment-form');
  if (existing) existing.remove();

  // Full re-sort: collect all absolutely-positioned cards + the new form entry,
  // sort row-top → left → within-cell-top so same-row anchors appear left-to-right
  // regardless of line-wrap variance within cells, then assign stacked positions.
  interface SortEntry {
    el: HTMLElement | null;
    anchorTop: number;
    anchorLeft: number;
    anchorRowTop: number;
    height: number;
  }
  const entries: SortEntry[] = [];

  const positionedCards = (Array.from(gutter.querySelectorAll('.gutter-card')) as HTMLElement[])
    .filter((c) => c.style.position === 'absolute');
  for (const card of positionedCards) {
    const anchorTop = parseFloat(card.dataset['anchorTop'] ?? '0') || 0;
    entries.push({
      el: card,
      anchorTop,
      anchorLeft: parseFloat(card.dataset['anchorLeft'] ?? '0') || 0,
      anchorRowTop: parseFloat(card.dataset['anchorRowTop'] ?? '') || anchorTop,
      height: card.getBoundingClientRect().height,
    });
  }
  // Prefer the draft anchor's live rect for positioning — more reliable than
  // msg.rectTop for multi-block selections where `range.getClientRects()[0]`
  // sometimes returns an unexpected rect.
  const gutterTop = gutter.getBoundingClientRect().top;
  let newAnchorTop = msg.rectTop;
  let newAnchorLeft = msg.rectLeft;
  let newRowTop = msg.rectTop;
  if (_draftAnchorSpan) {
    const rects = _draftAnchorSpan.getClientRects();
    const firstRect = rects[0] ?? _draftAnchorSpan.getBoundingClientRect();
    if (firstRect.width > 0 || firstRect.height > 0) {
      newAnchorTop = firstRect.top - gutterTop;
      newAnchorLeft = firstRect.left;
    }
    const row = _draftAnchorSpan.closest('tr');
    newRowTop = row
      ? row.getBoundingClientRect().top - gutterTop
      : newAnchorTop;
  }
  entries.push({
    el: null,
    anchorTop: newAnchorTop,
    anchorLeft: newAnchorLeft,
    anchorRowTop: newRowTop,
    height: 24,
  });

  entries.sort((a, b) => {
    const dyRow = a.anchorRowTop - b.anchorRowTop;
    if (Math.abs(dyRow) > 2) return dyRow;
    const dx = a.anchorLeft - b.anchorLeft;
    if (Math.abs(dx) > 2) return dx;
    return a.anchorTop - b.anchorTop;
  });

  let nextTop = 0;
  let formTop = 0;
  for (const entry of entries) {
    const actualTop = Math.max(entry.anchorTop, nextTop);
    if (entry.el === null) {
      formTop = actualTop;
    } else {
      entry.el.style.top = `${actualTop}px`;
    }
    nextTop = actualTop + entry.height + 4;
  }

  const form = document.createElement('div');
  form.className = 'comment-form';
  form.style.position = 'absolute';
  form.style.top = `${formTop}px`;

  const textarea = document.createElement('textarea');
  textarea.className = 'comment-inline-input';
  textarea.placeholder = 'Add comment…';
  textarea.rows = 1;

  // Auto-resize as user types; push cards below downward to avoid overlap
  textarea.addEventListener('input', () => {
    textarea.style.height = 'auto';
    textarea.style.height = `${textarea.scrollHeight}px`;
    const top = parseFloat(form.style.top) || 0;
    const bottom = top + form.getBoundingClientRect().height + 4;
    _relayoutCardsAfter(top, bottom);
  });

  // Guard against blur firing after a submit/cancel already ran
  let _done = false;

  const _submit = (): void => {
    if (_done) return;
    const body = textarea.value.trim();
    if (!body) return;
    _done = true;
    _removeDraftAnchor();
    form.remove();
    if (_activeFormEl === form) { _activeFormEl = null; _activePendingAnchorId = null; }
    vscode.postMessage({ type: 'submitComment', body, pendingAnchorId: msg.pendingAnchorId });
  };

  const _cancel = (): void => {
    if (_done) return;
    _done = true;
    _removeDraftAnchor();
    form.remove();
    if (_activeFormEl === form) { _activeFormEl = null; _activePendingAnchorId = null; }
    vscode.postMessage({ type: 'cancelComment', pendingAnchorId: msg.pendingAnchorId });
  };

  textarea.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      if (textarea.value.trim() === '') {
        _cancel();
      }
      // Non-empty: ignore Escape — user must delete text to cancel
    }
  });

  // Auto-save on blur: save if text present, cancel if empty.
  // Skip while a toolbar button is formatting the selection — it manages the
  // pending anchor itself so the empty form must not cancel mid-action.
  textarea.addEventListener('blur', () => {
    if (_toolbarActionInProgress) return;
    if (textarea.value.trim() !== '') {
      _submit();
    } else {
      _cancel();
    }
  });

  form.appendChild(textarea);
  gutter.appendChild(form);
  _activeFormEl = form;
  _activePendingAnchorId = msg.pendingAnchorId;
  textarea.focus();
}

// ── T025: renderComments ─────────────────────────────────────────────────────

function renderComments(msg: RenderCommentsMessage): void {
  _lastComments = msg.comments;
  _renderGutter(msg.comments);
}

function _renderGutter(comments: GutterComment[]): void {
  const gutter = document.getElementById('gutter');
  if (!gutter) return;
  // Card tops are measured from the gutter's own top edge (see the note in
  // _processSelection) — scroll- and toolbar-height-independent.
  const gutterTop = gutter.getBoundingClientRect().top;

  // Remove existing cards (preserve any open comment form)
  const existingCards = gutter.querySelectorAll('.gutter-card');
  existingCards.forEach((c) => c.remove());

  // Compute actual DOM positions for non-orphaned comments
  const positioned: Array<{ comment: GutterComment; top: number; left: number; rowTop: number }> = [];
  const orphaned: GutterComment[] = [];

  for (const comment of comments) {
    if (comment.isOrphaned || comment.rectTop === -1) {
      orphaned.push(comment);
    } else {
      // Query the live DOM for the mark element's actual position. There may be
      // multiple `<mark>` elements per comment-id if the anchor span was split
      // across block boundaries (see _replaceNthTextOccurrence in previewPanel) —
      // use the first one for positioning.
      const marks = document.querySelectorAll(
        `[data-comment-id="${comment.id}"]`,
      );
      const mark = marks[0] as HTMLElement | undefined;
      if (mark) {
        // Use first client rect to get the position of the first line of the mark,
        // which gives the correct top and left for multi-line highlights.
        const firstRect = mark.getClientRects()[0] ?? mark.getBoundingClientRect();
        const top = firstRect.top - gutterTop;
        const left = firstRect.left;
        // For anchors inside a table row, use the row's top as the grouping key
        // so multiple cells on the same row sort top-left → bottom-right regardless
        // of differing line-wrap within each cell.
        const row = mark.closest('tr');
        const rowTop = row
          ? row.getBoundingClientRect().top - gutterTop
          : top;
        positioned.push({ comment, top, left, rowTop });
      } else {
        // Mark not found in DOM despite host saying it isn't orphaned — treat as orphaned
        orphaned.push({ ...comment, isOrphaned: true, rectTop: -1 });
      }
    }
  }

  // Sort row-top → cell-left → within-cell-top. Row top groups anchors that
  // belong to the same table row (or same line of prose) even when their
  // first-line tops differ by a few pixels due to line-wrap variance.
  positioned.sort((a, b) => {
    const dyRow = a.rowTop - b.rowTop;
    if (Math.abs(dyRow) > 2) return dyRow;
    const dx = a.left - b.left;
    if (Math.abs(dx) > 2) return dx;
    return a.top - b.top;
  });

  // Render positioned cards with collision avoidance so same-line cards stack vertically.
  let nextAvailableTop = 0;
  for (const { comment, top, left, rowTop } of positioned) {
    const actualTop = Math.max(top, nextAvailableTop);
    const card = _buildGutterCard(comment, actualTop, top, left, rowTop);
    gutter.appendChild(card);
    // Measure rendered height synchronously (element is in DOM, position: absolute).
    nextAvailableTop = actualTop + card.getBoundingClientRect().height + 4;
  }

  // Render orphaned cards at the bottom of the gutter
  for (const comment of orphaned) {
    const card = _buildGutterCard(comment, -1, -1, 0, -1);
    gutter.appendChild(card);
  }
}

// ── Live re-layout helper ─────────────────────────────────────────────────────

/**
 * After an element above `aboveTopPx` grows to `newBottomPx`, push any
 * absolutely-positioned gutter cards that sit at or below `aboveTopPx` downward
 * so they don't overlap. Cards snap back toward their anchor positions when the
 * element shrinks.
 */
function _relayoutCardsAfter(aboveTopPx: number, newBottomPx: number): void {
  const gutter = document.getElementById('gutter');
  if (!gutter) return;

  const cards = (Array.from(gutter.querySelectorAll('.gutter-card')) as HTMLElement[])
    .filter((c) => c.style.position === 'absolute' && (parseFloat(c.style.top) || 0) > aboveTopPx)
    .sort((a, b) => {
      const aRow = parseFloat(a.dataset['anchorRowTop'] ?? '') || parseFloat(a.dataset['anchorTop'] ?? '0') || 0;
      const bRow = parseFloat(b.dataset['anchorRowTop'] ?? '') || parseFloat(b.dataset['anchorTop'] ?? '0') || 0;
      if (Math.abs(aRow - bRow) > 2) return aRow - bRow;
      const aLeft = parseFloat(a.dataset['anchorLeft'] ?? '0') || 0;
      const bLeft = parseFloat(b.dataset['anchorLeft'] ?? '0') || 0;
      if (Math.abs(aLeft - bLeft) > 2) return aLeft - bLeft;
      const aTop = parseFloat(a.dataset['anchorTop'] ?? '0') || 0;
      const bTop = parseFloat(b.dataset['anchorTop'] ?? '0') || 0;
      return aTop - bTop;
    });

  let nextTop = newBottomPx;
  for (const card of cards) {
    const anchorTop = parseFloat(card.dataset['anchorTop'] ?? '0') || 0;
    const actualTop = Math.max(anchorTop, nextTop);
    card.style.top = `${actualTop}px`;
    nextTop = actualTop + card.getBoundingClientRect().height + 4;
  }
}

// ── Gutter card — inline editable body ───────────────────────────────────────

function _buildGutterCard(
  comment: GutterComment,
  top: number,
  anchorTop: number = top,
  anchorLeft: number = 0,
  anchorRowTop: number = anchorTop,
): HTMLElement {
  const card = document.createElement('div');
  card.className = 'gutter-card';
  card.dataset['commentId'] = comment.id;
  card.dataset['anchorTop'] = String(anchorTop);
  card.dataset['anchorLeft'] = String(anchorLeft);
  card.dataset['anchorRowTop'] = String(anchorRowTop);

  if (top >= 0) {
    card.style.position = 'absolute';
    card.style.top = `${top}px`;
  } else {
    card.classList.add('gutter-card--orphaned');
  }

  if (comment.isOrphaned || top === -1) {
    const orphanLabel = document.createElement('div');
    orphanLabel.className = 'gutter-card-orphan-label';
    orphanLabel.textContent = 'Anchor not found';
    card.appendChild(orphanLabel);
  }

  const body = document.createElement('div');
  body.className = 'gutter-card-body';
  body.contentEditable = 'true';
  // innerText preserves \n line breaks on assignment and reading
  body.innerText = comment.body;

  // Guard against blur firing after an edit was already committed
  let _done = false;

  body.addEventListener('blur', () => {
    if (_done) return;
    const newBody = (body.innerText ?? '').trim();
    if (newBody === '') {
      _done = true;
      vscode.postMessage({ type: 'deleteComment', commentId: comment.id });
    } else if (newBody !== comment.body) {
      _done = true;
      vscode.postMessage({ type: 'updateComment', commentId: comment.id, body: newBody });
    }
  });

  // Re-layout cards below this one as its content grows or shrinks
  body.addEventListener('input', () => {
    const cardTopPx = parseFloat(card.style.top) || 0;
    const cardBottomPx = cardTopPx + card.getBoundingClientRect().height + 4;
    _relayoutCardsAfter(cardTopPx, cardBottomPx);
  });

  card.appendChild(body);
  return card;
}

function _formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

// ── Toolbar ───────────────────────────────────────────────────────────────────

function _createToolbar(): HTMLElement {
  const bar = document.createElement('div');
  bar.id = 'editor-toolbar';

  const groups: Array<Array<{ label: string; title: string; cls?: string; action: () => void }>> = [
    [
      { label: '¶',  title: 'Paragraph (normal text)', action: () => _toggleBlock('p') },
      { label: 'H1', title: 'Heading 1', action: () => _toggleBlock('h1') },
      { label: 'H2', title: 'Heading 2', action: () => _toggleBlock('h2') },
      { label: 'H3', title: 'Heading 3', action: () => _toggleBlock('h3') },
      { label: 'H4', title: 'Heading 4', action: () => _toggleBlock('h4') },
    ],
    [
      { label: 'B',    title: 'Bold',          cls: 'toolbar-btn--bold',   action: () => document.execCommand('bold') },
      { label: 'I',    title: 'Italic',        cls: 'toolbar-btn--italic', action: () => document.execCommand('italic') },
      { label: 'S',    title: 'Strikethrough', cls: 'toolbar-btn--strike', action: () => document.execCommand('strikeThrough') },
      { label: '</>',  title: 'Inline Code',   cls: 'toolbar-btn--code',   action: _insertInlineCode },
      { label: '```',  title: 'Code Block',    cls: 'toolbar-btn--code',   action: _insertCodeBlock },
      { label: '❝',   title: 'Blockquote',    action: () => _toggleBlock('blockquote') },
    ],
    [
      { label: '• List',  title: 'Unordered List', action: () => document.execCommand('insertUnorderedList') },
      { label: '1. List', title: 'Ordered List',   action: () => document.execCommand('insertOrderedList') },
    ],
    [
      { label: 'Link',  title: 'Insert Link',            action: _insertLink },
      { label: 'Img',   title: 'Insert Image',           action: _insertImage },
      { label: '---',   title: 'Horizontal Rule',        action: _insertHR },
      { label: 'Table', title: 'Insert Table',           action: _insertTable },
      { label: '+Row',  title: 'Add Table Row Below',    action: _addTableRow },
      { label: '−Row',  title: 'Remove Table Row',       action: _removeTableRow },
      { label: '+Col',  title: 'Add Table Column After', action: _addTableColumn },
      { label: '−Col',  title: 'Remove Table Column',    action: _removeTableColumn },
    ],
  ];

  for (let gi = 0; gi < groups.length; gi++) {
    for (const btn of groups[gi]) {
      const el = document.createElement('button');
      el.className = 'toolbar-btn' + (btn.cls ? ` ${btn.cls}` : '');
      el.textContent = btn.label;
      el.title = btn.title;
      el.addEventListener('mousedown', (e) => {
        e.preventDefault(); // keep focus on preview / restore selection
        _applyToolbarAction(btn.action);
      });
      bar.appendChild(el);
    }
    if (gi < groups.length - 1) {
      const sep = document.createElement('span');
      sep.className = 'toolbar-sep';
      bar.appendChild(sep);
    }
  }

  return bar;
}

/**
 * Run a toolbar formatting action against the user's current selection.
 *
 * When text is selected the comment form steals focus (so the user can type a
 * comment immediately), which would otherwise leave `document.execCommand` with
 * no editable selection to act on. So before formatting we restore focus to the
 * preview and re-select the draft-anchored text, then dismiss the (empty) comment
 * form afterwards — clicking a format button means "format", not "comment".
 */
function _applyToolbarAction(action: () => void): void {
  const preview = document.getElementById('preview');
  const hadDraft = !!_draftAnchorSpan;

  if (preview && _draftAnchorSpan) {
    _toolbarActionInProgress = true;
    preview.focus();
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(_draftAnchorSpan);
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }

  action();

  if (hadDraft) {
    _removeDraftAnchor();
    _dismissActiveForm();
    _toolbarActionInProgress = false;
  }
  _scheduleSave();
}

/** Remove the open comment form (if any) and drop its pending anchor host-side. */
function _dismissActiveForm(): void {
  if (_activeFormEl) {
    _activeFormEl.remove();
    _activeFormEl = null;
  }
  if (_activePendingAnchorId) {
    vscode.postMessage({ type: 'cancelComment', pendingAnchorId: _activePendingAnchorId });
    _activePendingAnchorId = null;
  }
}

// ── Formatting helpers ────────────────────────────────────────────────────────

function _getClosest(node: Node | null, selector: string): Element | null {
  if (!node) return null;
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  return el?.closest(selector) ?? null;
}

function _toggleBlock(tag: string): void {
  const sel = window.getSelection();
  const node = sel?.anchorNode ?? null;
  const block = _getClosest(node, 'h1,h2,h3,h4,h5,h6,p,li,blockquote,div') as HTMLElement | null;

  if (block && block.closest('#preview')) {
    if (block.tagName.toLowerCase() === tag) {
      // Already this tag — revert to paragraph
      const p = document.createElement('p');
      p.innerHTML = block.innerHTML;
      block.replaceWith(p);
      _placeCursorAtEnd(p);
    } else if (['h1','h2','h3','h4','h5','h6','p'].includes(tag) || tag === 'blockquote') {
      const el = document.createElement(tag);
      el.innerHTML = block.innerHTML;
      block.replaceWith(el);
      _placeCursorAtEnd(el);
    } else {
      document.execCommand('formatBlock', false, tag);
    }
  } else {
    document.execCommand('formatBlock', false, tag);
  }
}

function _placeCursorAtEnd(el: HTMLElement): void {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
}

function _insertInlineCode(): void {
  const sel = window.getSelection();
  if (!sel) return;
  if (sel.isCollapsed) {
    document.execCommand('insertHTML', false, '<code>code</code>');
    return;
  }
  const range = sel.getRangeAt(0);
  const code = document.createElement('code');
  code.appendChild(range.extractContents());
  range.insertNode(code);
  sel.removeAllRanges();
  const r = document.createRange();
  r.selectNodeContents(code);
  sel.addRange(r);
}

function _insertCodeBlock(): void {
  const sel = window.getSelection();
  const selected = sel && !sel.isCollapsed ? sel.toString() : '';
  const encoded = (selected || 'code')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  document.execCommand('insertHTML', false, `<pre><code>${encoded}</code></pre><p><br></p>`);
}

function _insertLink(): void {
  const sel = window.getSelection();
  const selectedText = sel?.toString().trim() ?? '';
  const url = prompt('Enter URL:', 'https://');
  if (!url) return;
  if (sel && !sel.isCollapsed) {
    document.execCommand('createLink', false, url);
  } else {
    document.execCommand('insertHTML', false, `<a href="${url}">${selectedText || url}</a>`);
  }
}

function _insertImage(): void {
  const sel = window.getSelection();
  const selectedText = sel?.toString().trim() ?? '';
  const url = prompt('Enter image URL:', 'https://');
  if (!url) return;
  const safeUrl = url.replace(/"/g, '&quot;');
  const safeAlt = selectedText.replace(/"/g, '&quot;');
  document.execCommand('insertHTML', false, `<img src="${safeUrl}" alt="${safeAlt}">`);
}

function _insertHR(): void {
  document.execCommand('insertHorizontalRule');
}

function _insertTable(): void {
  const html = `<table><thead><tr><th>Header 1</th><th>Header 2</th><th>Header 3</th></tr></thead><tbody><tr><td>Cell</td><td>Cell</td><td>Cell</td></tr><tr><td>Cell</td><td>Cell</td><td>Cell</td></tr></tbody></table><p><br></p>`;
  document.execCommand('insertHTML', false, html);
}

function _addTableRow(): void {
  const sel = window.getSelection();
  const row = _getClosest(sel?.anchorNode ?? null, 'tr') as HTMLElement | null;
  if (!row) return;
  const cols = row.querySelectorAll('td, th').length;
  const newRow = document.createElement('tr');
  for (let i = 0; i < cols; i++) {
    const td = document.createElement('td');
    td.textContent = ' ';
    newRow.appendChild(td);
  }
  row.after(newRow);
}

function _addTableColumn(): void {
  const sel = window.getSelection();
  const cell = _getClosest(sel?.anchorNode ?? null, 'td, th') as HTMLElement | null;
  if (!cell) return;
  const table = cell.closest('table');
  if (!table) return;
  const allRows = Array.from(table.querySelectorAll('tr')) as HTMLElement[];
  const cellRow = cell.closest('tr') as HTMLElement;
  const cellIndex = Array.from(cellRow.querySelectorAll('td, th')).indexOf(cell);
  for (const row of allRows) {
    const cells = Array.from(row.querySelectorAll('td, th')) as HTMLElement[];
    const ref = cells[cellIndex];
    if (!ref) continue;
    const isHeader = ref.tagName.toLowerCase() === 'th';
    const newCell = document.createElement(isHeader ? 'th' : 'td');
    newCell.textContent = ' ';
    ref.after(newCell);
  }
}

function _removeTableRow(): void {
  const sel = window.getSelection();
  const row = _getClosest(sel?.anchorNode ?? null, 'tr') as HTMLElement | null;
  if (!row) return;
  const table = row.closest('table');
  if (!table) return;
  // Keep at least one row so the table (and its markdown header) survives.
  if (table.querySelectorAll('tr').length <= 1) return;
  row.remove();
}

function _removeTableColumn(): void {
  const sel = window.getSelection();
  const cell = _getClosest(sel?.anchorNode ?? null, 'td, th') as HTMLElement | null;
  if (!cell) return;
  const table = cell.closest('table');
  if (!table) return;
  const cellRow = cell.closest('tr') as HTMLElement;
  const rowCells = Array.from(cellRow.querySelectorAll('td, th'));
  // Keep at least one column.
  if (rowCells.length <= 1) return;
  const cellIndex = rowCells.indexOf(cell);
  const allRows = Array.from(table.querySelectorAll('tr')) as HTMLElement[];
  for (const row of allRows) {
    const cells = Array.from(row.querySelectorAll('td, th')) as HTMLElement[];
    cells[cellIndex]?.remove();
  }
}

// ── HTML → Markdown converter ─────────────────────────────────────────────────

function _htmlToMarkdown(html: string): string {
  const doc = new DOMParser().parseFromString(`<!DOCTYPE html><body>${html}</body>`, 'text/html');
  return _nodeToMd(doc.body).replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

function _nodeToMd(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent ?? '';
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return '';

  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();

  switch (tag) {
    case 'h1': return `# ${_childrenToMd(el).trim()}\n\n`;
    case 'h2': return `## ${_childrenToMd(el).trim()}\n\n`;
    case 'h3': return `### ${_childrenToMd(el).trim()}\n\n`;
    case 'h4': return `#### ${_childrenToMd(el).trim()}\n\n`;
    case 'h5': return `##### ${_childrenToMd(el).trim()}\n\n`;
    case 'h6': return `###### ${_childrenToMd(el).trim()}\n\n`;
    case 'p': { const t = _childrenToMd(el).trim(); return t ? `${t}\n\n` : ''; }
    case 'strong': case 'b': return `**${_childrenToMd(el)}**`;
    case 'em': case 'i': return `*${_childrenToMd(el)}*`;
    case 'del': case 's': case 'strike': return `~~${_childrenToMd(el)}~~`;
    case 'code': {
      if (el.parentElement?.tagName.toLowerCase() === 'pre') return _childrenToMd(el);
      const inner = el.textContent ?? '';
      const tick = inner.includes('`') ? '``' : '`';
      return `${tick}${inner}${tick}`;
    }
    case 'pre': {
      const codeEl = el.querySelector('code');
      const lang = (codeEl?.className ?? '').replace(/.*language-/, '').replace(/\s.*/, '');
      const content = codeEl?.textContent ?? _childrenToMd(el);
      return `\`\`\`${lang}\n${content.trim()}\n\`\`\`\n\n`;
    }
    case 'blockquote': {
      const inner = _childrenToMd(el).trim();
      return inner.split('\n').map(l => `> ${l}`).join('\n') + '\n\n';
    }
    case 'ul': return _listToMd(el, false) + '\n';
    case 'ol': return _listToMd(el, true) + '\n';
    case 'li': return _childrenToMd(el);
    case 'a': {
      const href = el.getAttribute('href') ?? '';
      const text = _childrenToMd(el);
      return href ? `[${text}](${href})` : text;
    }
    case 'img': {
      const src = el.getAttribute('src') ?? '';
      const alt = el.getAttribute('alt') ?? '';
      return `![${alt}](${src})`;
    }
    case 'hr': return `---\n\n`;
    case 'br': return '\n';
    case 'table': return _tableToMd(el) + '\n\n';
    case 'thead': case 'tbody': case 'tfoot': case 'tr': return _childrenToMd(el);
    case 'th': case 'td': return _childrenToMd(el);
    // Strip comment-anchor marks — keep only text content
    case 'mark': return _childrenToMd(el);
    case 'span': return _childrenToMd(el);
    case 'div': {
      const hasBlock = Array.from(el.children).some(c =>
        ['p','h1','h2','h3','h4','h5','h6','ul','ol','blockquote','pre','table','hr','div'].includes(c.tagName.toLowerCase())
      );
      if (hasBlock) return _childrenToMd(el);
      const inner = _childrenToMd(el).trim();
      return inner ? `${inner}\n\n` : '';
    }
    case 'body': case 'article': case 'section': return _childrenToMd(el);
    default: return _childrenToMd(el);
  }
}

function _childrenToMd(el: HTMLElement): string {
  return Array.from(el.childNodes).map(_nodeToMd).join('');
}

function _listToMd(el: HTMLElement, ordered: boolean, indent = 0): string {
  const pad = '  '.repeat(indent);
  let result = '';
  let idx = 1;
  for (const child of Array.from(el.children)) {
    if (child.tagName.toLowerCase() !== 'li') continue;
    let text = '';
    let nested = '';
    for (const node of Array.from(child.childNodes)) {
      const t = (node as HTMLElement).tagName?.toLowerCase();
      if (t === 'ul') { nested += _listToMd(node as HTMLElement, false, indent + 1); }
      else if (t === 'ol') { nested += _listToMd(node as HTMLElement, true, indent + 1); }
      else { text += _nodeToMd(node); }
    }
    const bullet = ordered ? `${idx}.` : '-';
    result += `${pad}${bullet} ${text.trim()}\n${nested}`;
    idx++;
  }
  return result;
}

function _tableToMd(table: HTMLElement): string {
  const rows = Array.from(table.querySelectorAll('tr')) as HTMLElement[];
  if (rows.length === 0) return '';
  const headers = Array.from(rows[0].querySelectorAll('th, td') as NodeListOf<HTMLElement>)
    .map(td => _childrenToMd(td).trim().replace(/\|/g, '\\|'));
  if (headers.length === 0) return '';
  let md = `| ${headers.join(' | ')} |\n| ${headers.map(() => '---').join(' | ')} |\n`;
  for (let i = 1; i < rows.length; i++) {
    const cells = Array.from(rows[i].querySelectorAll('td, th') as NodeListOf<HTMLElement>);
    const vals = headers.map((_, j) => cells[j] ? _childrenToMd(cells[j]).trim().replace(/\|/g, '\\|') : '');
    md += `| ${vals.join(' | ')} |\n`;
  }
  return md;
}
