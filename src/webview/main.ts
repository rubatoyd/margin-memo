// src/webview/main.ts — Webview entry point (runs in browser context).
// No vscode module; uses acquireVsCodeApi() provided by VS Code's webview runtime.

import { setLanguage, tr } from '../core/l10n.js';
import { memoPane } from './memoPane.js';
import { memoListHead } from './memoList.js';
import { tocPane, type Toc } from './toc.js';
import { createToolbar, updateToolbar, iconButton, askUnder, type Action, type FormField, type Style, type ToolbarState } from './toolbar.js';

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
};

const vscode = acquireVsCodeApi();

// outside changes waiting for accept / decline.
interface ReviewItem { key: string; line: number; col: number; del: string; ins: string }
let _reviewItems: ReviewItem[] = [];
let _rvAt = -1;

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
/** the selection the open memo form belongs to (may span blocks). */
let _draftRange: Range | null = null;
let _draftText = '';
/** closes the open memo form if it is still empty. */
let _closeEmptyForm: (() => boolean) | null = null;

/** Paint the selection the memo belongs to when it cannot be wrapped in one span. */
function _paintDraft(range: Range | null): void {
  const reg = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
  const Ctor = (window as unknown as { Highlight?: new (r: Range) => unknown }).Highlight;
  if (!reg || !Ctor) return;
  if (range) reg.set('cmt-draft', new Ctor(range)); else reg.delete('cmt-draft');
}

/** Close the empty memo form and select its text in the preview again. */
function _backToSelection(): boolean {
  const range = _draftRange?.cloneRange() ?? null;
  const span = _draftAnchorSpan;
  const first = span?.firstChild ?? null;
  const last = span?.lastChild ?? null;
  if (!_closeEmptyForm || !_closeEmptyForm()) return false;
  const sel = window.getSelection();
  if (!sel) return true;
  try {
    if (first && last) {
      const r = document.createRange();
      r.setStartBefore(first);
      r.setEndAfter(last);
      sel.removeAllRanges();
      sel.addRange(r);
    } else if (range && !range.collapsed) {
      sel.removeAllRanges();
      sel.addRange(range);
    }
  } catch { /* the preview was drawn again: nothing left to select */ }
  return true;
}

// ── Editor state ──────────────────────────────────────────────────────────────
// The preview is always editable (WYSIWYG). Changes auto-save on a debounce;
// there is no explicit edit-mode toggle and no Save/Cancel step.

let _markdownSource = '';
let _currentFilePath = '';

/** Markdown last written to disk — guards against redundant auto-saves. */
let _lastSavedMarkdown = '';
/** Debounce handle for auto-save. */
let _saveTimer: ReturnType<typeof setTimeout> | undefined;
/** the memo column, which can be closed */
let _pane: ReturnType<typeof memoPane> | undefined;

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
  setLanguage(document.documentElement.lang);
  const toolbar = createToolbar(_runTool);
  const canvasEl = document.getElementById('canvas');
  if (canvasEl) {
    document.body.insertBefore(toolbar, canvasEl);
    const stage = document.createElement('div');
    stage.id = 'md-stage';
    canvasEl.before(stage);
    const nav = document.createElement('nav');
    nav.id = 'toc';
    stage.append(nav, canvasEl);
    _toc = tocPane(nav, toolbar.querySelector('#tb-toc') as HTMLElement, vscode, () => { _hideMemoOffer(); _scheduleGutterReflow(); });
    let raf = 0;
    canvasEl.addEventListener('scroll', () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; _markToc(); }); });
  } else {
    document.body.prepend(toolbar);
  }
  _initLocalUi(toolbar);
  updateToolbar(_toolbarState());
  _pane = memoPane(vscode, () => { _hideMemoOffer(); _scheduleGutterReflow(); });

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
    // never save or redraw in the middle of Hangul composition.
    previewEl.addEventListener('compositionstart', () => { _composing = true; });
    previewEl.addEventListener('compositionend', () => {
      _composing = false;
      const d = _deferredFile;
      if (d && (d.force || !_dirty)) { _deferredFile = null; dispatch(d as unknown as { type: string }); }
      if (_saveAfterComposition) { _saveAfterComposition = false; _armAutoSave(); }
    });
    // Flush any pending auto-save when focus leaves the document body.
    previewEl.addEventListener('blur', () => {
      _flushSave();
      // leaving the preview saves at once.
      if (_dirty && _autoSave && !_paused && !_composing && !_formOpen) _saveEdits();
    });

    previewEl.addEventListener('click', (e: MouseEvent) => {
      const anchor = (e.target as HTMLElement).closest('.comment-anchor') as HTMLElement | null;
      document.querySelectorAll('.gutter-card--selected').forEach((el) => {
        el.classList.remove('gutter-card--selected');
      });
      if (anchor) {
        _pane?.open();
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
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.isComposing) return;
    const key = e.key.toLowerCase();
    const isZ = key === 'z' || e.code === 'KeyZ';
    const isY = key === 'y' || e.code === 'KeyY';
    const undo = isZ && !e.shiftKey;
    const redo = (isZ && e.shiftKey) || (isY && !e.shiftKey);
    if (!undo && !redo) return;
    const el = document.activeElement as HTMLElement | null;
    const preview = document.getElementById('preview');
    const inPreview = !!el && !!preview && (el === preview || preview.contains(el));
    // Memo forms and other text fields keep their own undo.
    if (!inPreview && el && (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!_histStep(undo ? -1 : 1)) _hostStep(undo ? 'undo' : 'redo');
  }, true);
});

// ── Auto-save ──────────────────────────────────────────────────────────────────

/** Fired on every edit to the preview: reflow gutter cards + schedule a save. */
function _onPreviewInput(): void {
  _histSchedule();
  _scheduleGutterReflow();
  _scheduleSave();
}

function _onPreviewKeydown(e: KeyboardEvent): void {
  // Ctrl/Cmd+S: save now.
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    _saveEdits({ manual: true });
  }
}

function _scheduleSave(): void {
  // only the changed blocks are written, by _saveEdits, about a
  // second after typing stops (auto-save) or on Ctrl+S.
  _editSeq++;
  _markDirty();
  _armAutoSave();
}

/** Convert the live preview to markdown and persist it if it changed. */
function _flushSave(): void {
  if (_saveTimer) {
    clearTimeout(_saveTimer);
    _saveTimer = undefined;
  }
  // nothing is written here any more. Saving is explicit
  // (Ctrl+S → _saveEdits) and touches only the blocks that changed.
}

/** Batch gutter re-layout to once per frame while the user is typing. */
function _scheduleGutterReflow(): void {
  if (_gutterReflowRaf) return;
  _gutterReflowRaf = requestAnimationFrame(() => {
    _gutterReflowRaf = 0;
    if (_lastComments.length > 0 || _reviewItems.length > 0) _renderGutter(_lastComments);
  });
}

// ── Draft anchor helpers ──────────────────────────────────────────────────────

function _removeDraftAnchor(): void {
  _draftRange = null;
  _draftText = '';
  _paintDraft(null);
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
  // a right click in the preview brings the selection back, so
  // that Copy in the context menu has something to copy.
  if (e.button === 2 && document.getElementById('preview')?.contains(e.target as Node)) _backToSelection();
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

/** the button beside a selection that starts a memo on it. */
function _hideMemoOffer(): void {
  document.getElementById('memo-offer')?.remove();
}

function _showMemoOffer(top: number): void {
  _hideMemoOffer();
  const gutter = document.getElementById('gutter');
  if (!gutter) return;
  const b = document.createElement('button');
  b.id = 'memo-offer';
  b.textContent = tr('Add memo (Tab)', '메모 달기 (Tab)');
  b.title = tr('Attach a memo to the selected text. You can also press Tab (or Ctrl+Alt+M) and start typing.', '선택한 글에 메모를 답니다. 선택한 뒤 Tab을 누르고 바로 입력해도 됩니다 (Ctrl+Alt+M도 같음).');
  b.style.top = `${Math.max(0, top)}px`;
  b.addEventListener('mousedown', (e) => {
    e.preventDefault(); // keep the selection
    e.stopPropagation();
    if (e.button === 0) _startMemo();
  });
  if (_pane?.isOpen() !== false) { gutter.appendChild(b); return; }
  const canvas = document.getElementById('canvas') as HTMLElement;
  const sel = window.getSelection();
  const at = sel?.rangeCount ? sel.getRangeAt(0).getBoundingClientRect().top : 0;
  b.style.top = `${Math.max(0, at - canvas.getBoundingClientRect().top + canvas.scrollTop - 28)}px`;
  canvas.appendChild(b);
}

/** Start a memo on the selected text (button or Ctrl+Alt+M). */
function _startMemo(): void {
  if (_activeFormEl) return;
  if (_paused) {
    // Typing on must not replace the selected text.
    (document.activeElement as HTMLElement | null)?.blur();
    vscode.postMessage({ type: 'notify', message: tr('Some edits could not be saved, so a memo cannot be added yet. Follow the note in the bottom line, then try again.', '저장하지 못한 수정이 있어 메모를 달 수 없습니다. 아래 줄의 안내대로 처리한 뒤 다시 해 주세요.') });
    return;
  }
  // The place is looked up in the file: save first, the host works in order.
  if (_dirty) _saveEdits();
  _processSelection(false);
}

// VS Code blocks Ctrl+C in a webview and sends its own copy command a moment
// later. Copy at once, so what is selected now is what gets copied.
document.addEventListener('keydown', (e: KeyboardEvent) => {
  if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || !(e.code === 'KeyC' || e.key.toLowerCase() === 'c')) return;
  const sel = window.getSelection();
  const preview = document.getElementById('preview');
  const field = document.activeElement?.tagName;
  if (!sel || sel.isCollapsed || field === 'TEXTAREA' || field === 'INPUT') return;
  if (preview?.contains(sel.anchorNode)) document.execCommand('copy');
}, true);

// The selection now stays, so a drag that begins on it would move the text (and
// auto-save that). Start a new selection instead.
document.addEventListener('mousedown', (e: MouseEvent) => {
  const preview = document.getElementById('preview');
  if (e.button !== 0 || e.shiftKey || e.detail > 1 || !preview?.contains(e.target as Node)) return;
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) sel.removeAllRanges();
}, true);
document.addEventListener('dragstart', (e) => {
  if (document.getElementById('preview')?.contains(e.target as Node)) e.preventDefault();
});

document.addEventListener('selectionchange', () => {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) _hideMemoOffer();
});

document.addEventListener('keyup', (e: KeyboardEvent) => {
  // Selections made with the keyboard get the button too.
  if ((e.shiftKey || e.key === 'Shift') && !_activeFormEl) _processSelection();
});

document.addEventListener('keydown', (e: KeyboardEvent) => {
  const shortcut = (e.ctrlKey || e.metaKey) && e.altKey && e.code === 'KeyM';
  // Tab: only with the memo button showing, i.e. on a selection that can take one.
  const tab = e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey
    && !!document.getElementById('memo-offer') && !_activeFormEl;
  if (e.isComposing || (!shortcut && !tab)) return;
  e.preventDefault();
  e.stopPropagation();
  _startMemo();
}, true);

/** The open form waits for the host to find the selected text in the file. */
let _anchorReply: ((id: string | null) => void) | null = null;

/**
 * Handler for text selected in #preview. With `offer` it only shows the memo
 * button and leaves the selection and the focus alone.
 */
function _processSelection(offer = true): void {
  _hideMemoOffer();
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return;

  const selectedText = sel.toString().trim();
  if (!selectedText) return;

  const preview = document.getElementById('preview');
  const range = sel.getRangeAt(0);
  // Only handle selections entirely within #preview (rejects drags that start/end in the gutter)
  if (!preview || !preview.contains(range.startContainer) || !preview.contains(range.endContainer)) {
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
    if (!fullyInside && !fullyContains) {
      return;
    }
  }

  // on slides, headers and footers repeat on every page, so the
  // place is given as (block, occurrence inside it). They take no memos.
  let slideAt: { line: number; nth: number } | null = null;
  if (_slidesOn) {
    slideAt = _slidePlace(preview, range, selectedText);
    if (!slideAt) return;
  }

  // Opening the memo column moves the text, so it comes before measuring.
  if (!offer) _pane?.open();

  const firstRect = range.getClientRects()[0] ?? range.getBoundingClientRect();
  // Position everything in the gutter relative to the gutter's OWN top edge.
  // Both rects come from the same viewport frame, so their difference is stable
  // under scroll and unaffected by the always-on toolbar's height (the gutter's
  // absolute-positioning origin sits below that toolbar).
  const gutter = document.getElementById('gutter');
  const gutterTop = gutter?.getBoundingClientRect().top ?? 0;
  const rectTop = firstRect.top - gutterTop;
  const rectLeft = firstRect.left;

  if (offer) {
    _showMemoOffer(rectTop);
    return;
  }

  const occurrenceIndex = slideAt ? slideAt.nth : _countOccurrencesBefore(selectedText, range);


  _removeDraftAnchor();
  _draftText = selectedText;
  _draftRange = range.cloneRange();
  try {
    const span = document.createElement('span');
    span.className = 'comment-draft-anchor';
    range.surroundContents(span);
    _draftAnchorSpan = span;
  } catch {
    // the selection spans blocks — paint it instead of wrapping it.
    _paintDraft(_draftRange);
  }

  // Persist any pending edits first so the host locates the anchor in a source
  // that matches the text the user just selected (messages are handled in order).
  _flushSave();

  vscode.postMessage({
    type: 'textSelected',
    selectedText,
    occurrenceIndex,
    fromLine: slideAt ? slideAt.line : -1,
    rectTop,
    rectLeft,
  });
  showCommentForm({ type: 'showCommentForm', pendingAnchorId: '', rectTop, rectLeft, anchorPreview: '' });
}

/** Source line of the slide block a selection starts in, and how many times the text occurs before it there. */
function _slidePlace(preview: HTMLElement, range: Range, selected: string): { line: number; nth: number } | null {
  const block = _topBlocks(preview).find((b) => b.contains(range.startContainer));
  if (!block) return null;
  const { chars, text } = _rvChars([block]);
  let at = chars.findIndex((c) => range.comparePoint(c.node, c.off) >= 0);
  if (at < 0) at = chars.length;
  const key = _rvNormQuotes(selected).replace(/\s+/g, '');
  let nth = 0;
  for (let i = text.indexOf(key); i >= 0 && i < at; i = text.indexOf(key, i + 1)) nth++;
  return { line: _lineAttr(block, 'data-line'), nth };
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
    { acceptNode: (n) => ((n as HTMLElement).dataset?.['rv'] ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) },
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
    case 'setFileContent': {
      // auto-refresh. External changes redraw the preview (the
      // caret stays); unsaved preview edits are first merged into the file.
      let m = msg as unknown as SetFileContentMessage;
      if (_composing) {
        const prev = _deferredFile;
        if (prev && prev.force && !m.force) m = { ...m, force: true, reason: prev.reason, seq: prev.seq };
        _deferredFile = m;
        break;
      }
      if (m.force) {
        if (m.reason === 'save') _saving = false;
        if (m.reason === 'save' && m.seq !== _editSeq) {
          // Typed again while saving: keep the screen, adopt the new file as base.
          _adoptBase(m);
          _releaseQueue();
          break;
        }
        _dirty = false;
        _paused = '';
        _deferredFile = null;
        _deferredComments = null;
      } else if (_dirty) {
        _deferredFile = m;
        if (_autoSave && !_paused) _saveEdits();
        break;
      }
      // do not re-render under an open memo form.
      if (_activeFormEl) { _deferredFile = m; break; }
      setFileContent(m);
      _releaseQueue();
      break;
    }
    case 'review': {
      // the review list changed (after accept); the file did not.
      if (_dirty || _activeFormEl || String(msg['markdown'] ?? '') !== _markdownSource) break;
      _reviewItems = (msg['review'] as ReviewItem[] | undefined) ?? [];
      const view = _captureView();
      _applyReview();
      _renderGutter(_lastComments);
      _updateCounts();
      _histReset();
      _restoreView(view);
      break;
    }
    case 'saveResult': {
      if (msg['ok'] === true) {
        if (msg['unchanged'] === true) { _saving = false; _releaseQueue(); }
        break;
      }
      _saving = false;
      if (msg['conflict'] === true) _paused = 'conflict';
      _updateDirtyUi();
      _releaseQueue();
      break;
    }
    case 'config': {
      _autoSave = msg['autoSave'] !== false;
      _autoSaveDelay = Number(msg['autoSaveDelay'] ?? 1000) || 1000;
      _updateDirtyUi();
      _armAutoSave();
      break;
    }
    case 'renderComments':
      if (_dirty) { _deferredComments = msg as unknown as RenderCommentsMessage; break; }
      if (_activeFormEl) { _deferredComments = msg as unknown as RenderCommentsMessage; break; }
      renderComments(msg as unknown as RenderCommentsMessage);
      break;
    case 'anchorFailed':
      _anchorReply?.(null);
      break;
    case 'showCommentForm':
      if (_anchorReply) { _anchorReply(String(msg['pendingAnchorId'] ?? '')); break; }
      showCommentForm(msg as unknown as ShowCommentFormMessage);
      break;
    case 'setTheme':
      document.body.className = String(msg['themeClass'] ?? '') + (_pane?.isOpen() === false ? ' no-pane' : '');
      break;
  }
}

// ── Message types ─────────────────────────────────────────────────────────────

interface SetFileContentMessage {
  type: 'setFileContent';
  html: string;
  markdown: string;
  filePath: string;
  force?: boolean;
  /** why a forced redraw was sent (save, undo, redo, discard, ready). */
  reason?: string;
  /** edit counter of the save this redraw answers. */
  seq?: number;
  /** outside changes to mark, word by word. */
  review?: ReviewItem[];
  /** the file is a Marp deck; drawn as slides or as text. */
  deck?: { marp: boolean; slides: boolean; css?: string; marks?: SlideMark[] };
}

interface SlideMark { id: string; line: number; col: number; text: string }

/** True while a Marp deck is drawn as slides (read-only; memos still work). */
let _slidesOn = false;
/** The open file is a Marp deck. */
let _isDeck = false;
/** Source line to scroll to after switching between slides and text. */
let _viewLine = -1;
let _slideStyle: HTMLStyleElement | null = null;

function _applySlideCss(css: string): void {
  if (!_slideStyle) {
    _slideStyle = document.createElement('style');
    const nonce = (document.querySelector('script[nonce]') as HTMLScriptElement | null)?.nonce;
    if (nonce) _slideStyle.nonce = nonce;
    document.head.appendChild(_slideStyle);
  }
  _slideStyle.textContent = css;
}

/** Top-level content blocks: children of the preview, or of each slide. */
function _topBlocks(preview: HTMLElement): HTMLElement[] {
  if (!_slidesOn) return Array.from(preview.children) as HTMLElement[];
  return (Array.from(preview.querySelectorAll('[data-line]')) as HTMLElement[])
    .filter((el) => !el.parentElement?.closest('[data-line]'));
}

/** Highlight memo anchors on the slides (the text view gets them from the host). */
function _applySlideMarks(marks: SlideMark[]): void {
  const preview = document.getElementById('preview');
  if (!preview) return;
  const blocks = _topBlocks(preview);
  const lines = _markdownSource.split(/\r?\n/);
  for (const m of marks) {
    const key = _rvNormQuotes(m.text).replace(/\s+/g, '');
    const bi = blocks.findIndex((b) => _lineAttr(b, 'data-line') <= m.line && m.line < _lineAttr(b, 'data-line-end'));
    if (!key || bi < 0) continue;
    const start = _lineAttr(blocks[bi], 'data-line');
    const prefix = lines.slice(start, m.line).map((l) => l + '\n').join('') + (lines[m.line] ?? '').slice(0, m.col);
    const { chars, text, starts } = _rvChars(blocks);
    const guess = starts[bi] + _rvKey(prefix).length;
    let at = -1;
    for (let i = text.indexOf(key, starts[bi]); i >= 0 && i < starts[bi + 1]; i = text.indexOf(key, i + 1)) {
      if (at < 0 || Math.abs(i - guess) < Math.abs(at - guess)) at = i;
    }
    if (at < 0) continue;
    const last = chars[at + key.length - 1];
    _rvWrap(chars[at], { node: last.node, off: last.off + 1 }, () => {
      const el = document.createElement('mark');
      el.className = 'comment-anchor';
      el.dataset['commentId'] = m.id;
      return el;
    }, preview);
  }
}

/** Switch between slides and text; unsaved text is saved first. */
function _toggleSlides(): void {
  _viewLine = _firstVisibleLine();
  if (_dirty || _saving) _saveEdits({ manual: true, then: 'toggleSlides' });
  else vscode.postMessage({ type: 'toggleSlides' });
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
  approxLine?: number;
}

// ── Handlers ──────────────────────────────────────────────────────────────────

let _deferredFile: SetFileContentMessage | null = null;
let _deferredComments: RenderCommentsMessage | null = null;

function _flushDeferred(): void {
  if (_dirty) return;
  const f = _deferredFile; const c = _deferredComments;
  _deferredFile = null; _deferredComments = null;
  if (f) setFileContent(f);
  if (c) renderComments(c);
}

function setFileContent(msg: SetFileContentMessage): void {
  const view = _captureView();
  _markdownSource = msg.markdown;
  _lastSavedMarkdown = msg.markdown;
  _currentFilePath = msg.filePath;

  const preview = document.getElementById('preview');
  _slidesOn = msg.deck?.slides === true;
  if (_slidesOn && msg.deck?.css !== undefined) _applySlideCss(msg.deck.css);
  if (preview) {
    preview.innerHTML = msg.html;
    // Preserve always-editable state across re-renders.
    // slides are read-only; their look comes from the theme alone.
    preview.contentEditable = _slidesOn ? 'inherit' : 'true'; // 'false' would hide the slides from Find
    (preview as HTMLElement).spellcheck = !_slidesOn;
    preview.classList.toggle('preview--editing', !_slidesOn);
    preview.classList.toggle('markdown-body', !_slidesOn);
    preview.classList.toggle('slides', _slidesOn);
  }
  document.body.dataset['view'] = _slidesOn ? 'slides' : 'text';
  _isDeck = msg.deck?.marp === true;
  if (_slidesOn) _applySlideMarks(msg.deck?.marks ?? []);
  _reviewItems = msg.review ?? [];
  _applyReview();
  // Re-render gutter with updated DOM positions now that new HTML is set
  _renderGutter(_lastComments);
  _updateCounts();
  _snapshotBlocks();
  _updateDirtyUi();
  _histReset();
  if (msg.reason === 'view') {
    if (_viewLine >= 0) _approxBlock(_viewLine)?.scrollIntoView({ block: 'start' });
    _viewLine = -1;
  } else {
    _restoreView(view);
  }
}

// ── T022: showCommentForm ────────────────────────────────────────────────────

function showCommentForm(msg: ShowCommentFormMessage): void {
  _pane?.open();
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
  textarea.placeholder = tr('Write a memo', '메모 입력');
  const selectedForCopy = _draftText;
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

  // the id arrives after the box is open; what is decided before
  // that is sent when it does.
  let anchorId = msg.pendingAnchorId;
  let onAnchor: (() => void) | null = null;
  const withAnchor = (fn: () => void): void => { if (anchorId) fn(); else onAnchor = fn; };
  if (!anchorId) {
    const reply = (id: string | null): void => {
      if (_anchorReply === reply) _anchorReply = null;
      if (id) {
        anchorId = id;
        if (_activeFormEl === form) _activePendingAnchorId = id;
        onAnchor?.();
        return;
      }
      const lost = textarea.value.trim();
      onAnchor = null;
      _cancel();
      vscode.postMessage({
        type: 'notify',
        message: tr('No memo was added: the selected text was not found in the file. Select again within one paragraph.', '선택한 글의 위치를 원고에서 찾지 못해 메모를 달지 않았습니다. 한 문단 안에서 다시 선택해 주세요.')
          + (lost ? tr(` (Your memo: ${lost})`, ` (입력한 메모: ${lost})`) : ''),
      });
    };
    _anchorReply = reply;
  }

  const _submit = (): void => {
    if (_done) return;
    const body = textarea.value.trim();
    if (!body) return;
    _done = true;
    _removeDraftAnchor();
    form.remove();
    if (_activeFormEl === form) { _activeFormEl = null; _activePendingAnchorId = null; }
    _flushDeferred();
    withAnchor(() => vscode.postMessage({ type: 'submitComment', body, pendingAnchorId: anchorId }));
  };

  const _cancel = (): void => {
    if (_done) return;
    _done = true;
    _removeDraftAnchor();
    form.remove();
    if (_activeFormEl === form) { _activeFormEl = null; _activePendingAnchorId = null; _closeEmptyForm = null; }
    _flushDeferred();
    withAnchor(() => vscode.postMessage({ type: 'cancelComment', pendingAnchorId: anchorId }));
  };

  _closeEmptyForm = (): boolean => {
    if (_done || textarea.value.trim() !== '') return false;
    // Focus moves to the preview first; the blur handler must not run meanwhile.
    _toolbarActionInProgress = true;
    document.getElementById('preview')?.focus({ preventScroll: true });
    _cancel();
    _toolbarActionInProgress = false;
    return true;
  };

  textarea.addEventListener('keydown', (e: KeyboardEvent) => {
    // copy the selected preview text when nothing is selected
    // inside the memo box itself.
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'c' || e.key === 'C' || e.code === 'KeyC')
        && textarea.selectionStart === textarea.selectionEnd && selectedForCopy) {
      e.preventDefault();
      vscode.postMessage({ type: 'copyText', text: selectedForCopy });
      // Nothing written yet: close the box and leave the text selected.
      _backToSelection();
      return;
    }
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
  _activePendingAnchorId = anchorId;
  textarea.focus();
}

// ── T025: renderComments ─────────────────────────────────────────────────────

function renderComments(msg: RenderCommentsMessage): void {
  _lastComments = msg.comments;
  _renderGutter(msg.comments);
  _refreshMemoUi();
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
  const positioned: Array<{ comment?: GutterComment; review?: RvCard; top: number; left: number; rowTop: number }> = [];
  const orphaned: GutterComment[] = [];

  for (const comment of comments) {
    if (comment.isOrphaned || comment.rectTop === -1) {
      // the anchored text was rewritten — keep the card beside
      // the block it used to belong to instead of dropping it to the bottom.
      const near = _approxBlock(comment.approxLine ?? -1);
      if (near) {
        const r = near.getBoundingClientRect();
        positioned.push({ comment, top: r.top - gutterTop, left: r.left, rowTop: r.top - gutterTop });
      } else {
        orphaned.push(comment);
      }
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

  // outside changes waiting for review get cards too.
  positioned.push(..._rvCardPlaces(gutterTop));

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
  for (const { comment, review, top, left, rowTop } of positioned) {
    const actualTop = Math.max(top, nextAvailableTop);
    const card = review
      ? _buildReviewCard(review, actualTop, top, left, rowTop)
      : _buildGutterCard(comment as GutterComment, actualTop, top, left, rowTop);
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
    orphanLabel.textContent = top >= 0
      ? tr(`Text changed · was: ${comment.anchorPreview}`, `원문이 바뀜 · 원래 구절: ${comment.anchorPreview}`)
      : tr('Place not found', '위치를 찾지 못함');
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

/** The last cursor or selection inside the text; the tools act on it. */
let _lastRange: Range | null = null;
/** A link or picture form is open: saving would redraw the text under it. */
let _formOpen = false;
let _toolbarRaf = 0;

document.addEventListener('selectionchange', () => {
  const sel = window.getSelection();
  const preview = document.getElementById('preview');
  if (!sel || sel.rangeCount === 0 || !preview || !preview.contains(sel.anchorNode) || !preview.contains(sel.focusNode)) return;
  _lastRange = sel.getRangeAt(0).cloneRange();
  _refreshToolbar();
});

function _refreshToolbar(): void {
  if (_toolbarRaf) return;
  _toolbarRaf = requestAnimationFrame(() => { _toolbarRaf = 0; updateToolbar(_toolbarState()); });
}

/** The node the cursor is in; for a selection, the first text it covers. */
function _cursorNode(): Node | null {
  const r = _lastRange;
  const preview = document.getElementById('preview');
  if (!r || !preview || !r.startContainer.isConnected || !preview.contains(r.startContainer)) return null;
  const n = r.startContainer;
  if (r.collapsed) return n;
  const w = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
  if (n.nodeType === Node.TEXT_NODE) {
    if (r.startOffset < (n as Text).length) return n;
    w.currentNode = n;
    return w.nextNode() ?? n;
  }
  const child = n.childNodes[r.startOffset];
  if (!child) return n;
  if (child.nodeType === Node.TEXT_NODE) return child;
  w.currentNode = child;
  return w.nextNode() ?? child;
}

function _toolbarState(): ToolbarState {
  const node = _cursorNode();
  const has = (s: string): boolean => {
    const el = _getClosest(node, s);
    return !!el && !!el.closest('#preview') && el.id !== 'preview';
  };
  const block = _getClosest(node, '#preview blockquote, #preview pre, #preview h1, #preview h2, #preview h3, #preview h4, #preview h5, #preview h6');
  const list = _getClosest(node, '#preview ul, #preview ol')?.tagName;
  const inTable = has('td, th');
  return {
    marp: _isDeck,
    slides: _slidesOn,
    hasCursor: !!node && !_slidesOn,
    style: (_getClosest(node, '#preview blockquote') ? 'blockquote' : block?.tagName.toLowerCase() ?? 'p') as Style,
    canStyle: !inTable && !list,
    bold: has('strong, b'),
    italic: has('em, i'),
    strike: has('s, del, strike'),
    code: has('code') && !has('pre'),
    bullets: list === 'UL',
    numbers: list === 'OL',
    link: has('a[href]'),
    inTable,
    memos: _lastComments.length,
    save: _paused ? 'paused' : !_dirty ? 'saved' : _autoSave ? 'pending' : 'unsaved',
    autoSave: _autoSave,
  };
}

function _runTool(action: Action): void {
  const exec = (command: string) => (): void => { document.execCommand(command); };
  if (action.startsWith('style:')) { _applyToolbarAction(() => _setStyle(action.slice(6) as Style)); return; }
  switch (action) {
    case 'bold': _applyToolbarAction(exec('bold')); break;
    case 'italic': _applyToolbarAction(exec('italic')); break;
    case 'strike': _applyToolbarAction(exec('strikeThrough')); break;
    case 'code': _applyToolbarAction(_toggleInlineCode); break;
    case 'bullets': _applyToolbarAction(exec('insertUnorderedList')); break;
    case 'numbers': _applyToolbarAction(exec('insertOrderedList')); break;
    case 'rule': _applyToolbarAction(exec('insertHorizontalRule')); break;
    case 'codeBlock': _applyToolbarAction(_insertCodeBlock); break;
    case 'link': void _askLink(); break;
    case 'image': void _askImage(); break;
    case 'table': _applyToolbarAction(_insertTable); break;
    case 'rowAdd': _applyToolbarAction(_addTableRow); break;
    case 'rowDelete': _applyToolbarAction(_removeTableRow); break;
    case 'colAdd': _applyToolbarAction(_addTableColumn); break;
    case 'colDelete': _applyToolbarAction(_removeTableColumn); break;
    case 'tableDelete': _applyToolbarAction(_removeTable); break;
    case 'viewSlides': if (!_slidesOn) _toggleSlides(); break;
    case 'viewText': if (_slidesOn) _toggleSlides(); break;
    case 'find': _findOpen(false, ''); break;
    case 'source': vscode.postMessage({ type: 'openSource', line: _firstVisibleLine() }); break;
    case 'memos': _toggleMemoList(); break;
    case 'memoPane': _pane?.toggle(); break;
    case 'toc': _toc?.toggle(); _markToc(); break;
    case 'save': _saveEdits({ manual: true }); break;
    case 'autoSave': vscode.postMessage({ type: 'setAutoSave', value: !_autoSave }); break;
    case 'discard': vscode.postMessage({ type: 'reload' }); break;
  }
}

/** Put the cursor or selection back into the text. False if it is gone. */
function _restoreCursor(): boolean {
  const preview = document.getElementById('preview');
  const r = _lastRange;
  if (!preview || !r || !preview.contains(r.startContainer) || !preview.contains(r.endContainer)) return false;
  const keep = r.cloneRange();
  if (document.activeElement !== preview) preview.focus({ preventScroll: true });
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(keep);
  return true;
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
  if (_slidesOn) return;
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
  } else if (!_restoreCursor()) {
    return;
  }

  action();

  if (hadDraft) {
    _removeDraftAnchor();
    _dismissActiveForm();
    _toolbarActionInProgress = false;
  }
  _scheduleSave();
  _refreshToolbar();
}

/** Remove the open comment form (if any) and drop its pending anchor host-side. */
function _dismissActiveForm(): void {
  if (_activeFormEl) {
    _activeFormEl.remove();
    _activeFormEl = null;
    _flushDeferred();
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

/** Give the paragraphs under the selection a style (heading, text, quote). */
function _setStyle(style: Style): void {
  const preview = document.getElementById('preview');
  const sel = window.getSelection();
  if (!preview || !sel || sel.rangeCount === 0) return;
  const r = sel.getRangeAt(0);
  const keep = { sc: r.startContainer, so: r.startOffset, ec: r.endContainer, eo: r.endOffset };
  const top = Array.from(preview.children).filter((el) => r.intersectsNode(el)
    && /^(H[1-6]|P|PRE|BLOCKQUOTE)$/.test(el.tagName)) as HTMLElement[];
  if (top.length === 0) { document.execCommand('formatBlock', false, style); return; }

  if (style === 'blockquote') {
    const quote = document.createElement('blockquote');
    top[0].before(quote);
    for (const el of top) {
      if (el.tagName === 'BLOCKQUOTE') quote.append(...Array.from(el.childNodes));
      else quote.append(el);
      if (el.tagName === 'BLOCKQUOTE') el.remove();
    }
  } else {
    // Leaving a quote takes its paragraphs out of it; those selected get the style.
    const blocks = top.flatMap((el) => {
      if (el.tagName !== 'BLOCKQUOTE') return [el];
      if (!Array.from(el.children).some((c) => /^(H[1-6]|P|PRE|UL|OL|TABLE|BLOCKQUOTE)$/.test(c.tagName))) return [el];
      const kids = Array.from(el.children) as HTMLElement[];
      const picked = kids.filter((k) => r.intersectsNode(k));
      el.replaceWith(...Array.from(el.childNodes));
      return picked.filter((k) => /^(H[1-6]|P|PRE)$/.test(k.tagName));
    });
    for (const el of blocks) {
      if (el.tagName.toLowerCase() === style) continue;
      const next = document.createElement(style);
      if (el.tagName === 'PRE') next.textContent = (el.textContent ?? '').trimEnd();
      else next.append(...Array.from(el.childNodes));
      el.replaceWith(next);
    }
  }
  if (keep.sc.isConnected && keep.ec.isConnected) {
    const back = document.createRange();
    back.setStart(keep.sc, keep.so);
    back.setEnd(keep.ec, keep.eo);
    sel.removeAllRanges();
    sel.addRange(back);
  } else {
    const last = Array.from(preview.children).find((el) => el.contains(keep.sc)) ?? preview.lastElementChild;
    if (last) _placeCursorAtEnd(last as HTMLElement);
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

function _toggleInlineCode(): void {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return;
  const inside = _getClosest(_cursorNode(), '#preview code');
  if (inside && !inside.closest('pre')) {
    const first = inside.firstChild;
    const last = inside.lastChild;
    inside.replaceWith(...Array.from(inside.childNodes));
    if (first && last) {
      const r = document.createRange();
      r.setStartBefore(first);
      r.setEndAfter(last);
      sel.removeAllRanges();
      sel.addRange(r);
    }
    return;
  }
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

function _escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Ask for an address while the selection stays marked, then act on it. */
async function _askInText(
  fields: FormField[], ok: string, extra: { id: string; label: string } | undefined,
  then: (button: string, values: Record<string, string>) => void,
): Promise<void> {
  const range = _lastRange?.cloneRange() ?? null;
  if (!range) return;
  _formOpen = true;
  if (!range.collapsed) _paintDraft(range);
  const answer = await askUnder('tb-insert', fields, ok, extra);
  _formOpen = false;
  _paintDraft(null);
  _lastRange = range;
  if (!_restoreCursor()) {
    if (answer) vscode.postMessage({ type: 'notify', message: tr('The text was redrawn meanwhile. Place the cursor and try again.', '그사이 글이 다시 그려졌습니다. 커서를 놓고 다시 해 주세요.') });
  } else if (answer) {
    _applyToolbarAction(() => then(answer.button, answer.values));
  }
  _armAutoSave();
}

async function _askLink(): Promise<void> {
  const link = _getClosest(_cursorNode(), '#preview a[href]') as HTMLAnchorElement | null;
  await _askInText(
    [{ name: 'url', label: tr('Address', '주소'), value: link?.getAttribute('href') ?? '', placeholder: 'https://' }],
    link ? tr('Change', '고치기') : tr('Insert', '넣기'),
    link ? { id: 'remove', label: tr('Remove link', '링크 지우기') } : undefined,
    (button, { url }) => {
      if (link) {
        if (button === 'remove') link.replaceWith(...Array.from(link.childNodes));
        else if (url && !/^\s*javascript:/i.test(url)) link.setAttribute('href', url);
        return;
      }
      if (!url || /^\s*javascript:/i.test(url)) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) document.execCommand('createLink', false, url);
      else document.execCommand('insertHTML', false, `<a href="${_escapeHtml(url)}">${_escapeHtml(url)}</a>`);
    },
  );
}

async function _askImage(): Promise<void> {
  const chosen = _lastRange && !_lastRange.collapsed ? _lastRange.toString().trim() : '';
  await _askInText(
    [
      { name: 'url', label: tr('Address or file', '주소나 파일'), value: '', placeholder: 'img/figure.png' },
      { name: 'alt', label: tr('Description', '설명'), value: chosen },
    ],
    tr('Insert', '넣기'), undefined,
    (_button, { url, alt }) => {
      if (!url) return;
      document.execCommand('insertHTML', false, `<img src="${_escapeHtml(url)}" alt="${_escapeHtml(alt)}">`);
    },
  );
}

function _insertTable(): void {
  const html = `<table><thead><tr>${[1, 2, 3].map((n) => `<th>${tr('Heading', '제목')} ${n}</th>`).join('')}</tr></thead><tbody>${`<tr>${`<td>${tr('Cell', '내용')}</td>`.repeat(3)}</tr>`.repeat(2)}</tbody></table><p><br></p>`;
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

function _removeTable(): void {
  const table = _getClosest(window.getSelection()?.anchorNode ?? null, '#preview table') as HTMLElement | null;
  if (!table) return;
  const p = document.createElement('p');
  p.appendChild(document.createElement('br'));
  table.replaceWith(p);
  _placeCursorAtEnd(p);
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
  // deleted text shown for review is not part of the document.
  if (el.dataset['rv']) return '';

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
      // footnote back-arrows are not source text; bare (linkified)
      // URLs stay bare.
      if (el.classList.contains('footnote-backref')) return '';
      if (!href || text === href) return text;
      return `[${text}](${href})`;
    }
    case 'img': {
      const src = el.getAttribute('data-orig-src') ?? el.getAttribute('src') ?? '';
      const alt = el.getAttribute('alt') ?? '';
      return `![${alt}](${src})`;
    }
    case 'hr': return `---\n\n`;
    case 'br': return '\n';
    case 'table': return _tableToMd(el) + '\n\n';
    case 'thead': case 'tbody': case 'tfoot': case 'tr': return _childrenToMd(el);
    case 'th': case 'td': return _childrenToMd(el);
    case 'sup': {
      const label = el.getAttribute('data-fn-label');
      if (el.classList.contains('footnote-ref') && label !== null) return `[^${label}]`;
      return _childrenToMd(el);
    }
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
    .map(td => _childrenToMd(td).trim().replace(/\|/g, '\\|').replace(/\n/g, '<br>'));
  if (headers.length === 0) return '';
  // keep column alignment.
  const aligns = Array.from(rows[0].querySelectorAll('th, td') as NodeListOf<HTMLElement>).map((c) => {
    const a = c.style.textAlign;
    return a === 'center' ? ':---:' : a === 'right' ? '---:' : a === 'left' ? ':---' : '---';
  });
  let md = `| ${headers.join(' | ')} |\n| ${aligns.join(' | ')} |\n`;
  for (let i = 1; i < rows.length; i++) {
    const cells = Array.from(rows[i].querySelectorAll('td, th') as NodeListOf<HTMLElement>);
    const vals = headers.map((_, j) => cells[j] ? _childrenToMd(cells[j]).trim().replace(/\|/g, '\\|').replace(/\n/g, '<br>') : '');
    md += `| ${vals.join(' | ')} |\n`;
  }
  return md;
}

// ── open source, memo list, length counts ───────────────────────

function _initLocalUi(bar: HTMLElement): void {
  // Changes made outside the preview (an agent's edits): a row of its own, shown
  // only while there is something to review.
  const rv = document.createElement('div');
  rv.id = 'rv-group';
  rv.hidden = true;
  rv.setAttribute('role', 'toolbar');
  rv.setAttribute('aria-label', tr('Review of outside changes', '바깥에서 고친 곳 검토'));
  const count = document.createElement('span');
  count.id = 'rv-count';
  count.title = tr('Places in this file that were changed outside the preview, for example by an agent.', '미리보기 바깥(에이전트 등)에서 고친 곳입니다.');
  const textButton = (id: string, label: string, title: string, message: string): HTMLButtonElement => {
    const b = iconButton(id, '', title, () => vscode.postMessage({ type: message }), label);
    b.classList.add('rv-btn');
    return b;
  };
  rv.append(
    count,
    iconButton('rv-prev', 'prev', tr('Previous change', '이전 바뀐 곳'), () => _rvGo(-1)),
    iconButton('rv-next', 'next', tr('Next change', '다음 바뀐 곳'), () => _rvGo(1)),
    textButton('rv-accept-all', 'Accept all', tr('Keep every change in this file.', '이 파일의 바뀐 곳을 모두 그대로 둡니다.'), 'reviewAcceptAll'),
    textButton('rv-decline-all', 'Decline all', tr('Put every changed place back (Ctrl+Z brings the changes back).', '바뀐 곳을 모두 바뀌기 전으로 되돌립니다 (Ctrl+Z로 다시 살릴 수 있습니다).'), 'reviewDeclineAll'),
    textButton('rv-accept-files', 'Accept all files', tr('Accept the pending changes of every file. Lists the files and asks first.', '검토할 변경이 남은 다른 원고까지 한꺼번에 수락합니다. 파일 목록을 보여 주고 확인을 받습니다.'), 'reviewAcceptAllFiles'),
  );
  bar.after(rv);
  _initReviewPopover();

  // Ctrl+S anywhere in the webview (the preview has its own handler).
  document.addEventListener('keydown', (e: KeyboardEvent) => {
    if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 's') return;
    if (document.getElementById('preview')?.contains(e.target as Node)) return;
    e.preventDefault();
    _saveEdits({ manual: true });
  });

  const footer = document.createElement('div');
  footer.id = 'length-footer';
  footer.title = tr('The number beside a heading is the length of that section in characters (with spaces and subsections, without footnotes).', '제목 옆 숫자는 그 절 본문의 글자 수(공백 포함, 하위 절 포함, 각주 제외)입니다.');
  const lengthText = document.createElement('span');
  lengthText.id = 'length-text';
  const dirtyText = document.createElement('span');
  dirtyText.id = 'dirty-text';
  footer.appendChild(lengthText);
  footer.appendChild(dirtyText);
  document.body.appendChild(footer);

  const preview = document.getElementById('preview');
  preview?.addEventListener('click', (e: MouseEvent) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    const block = (e.target as HTMLElement).closest('[data-line]') as HTMLElement | null;
    if (!block || !preview.contains(block)) return;
    e.preventDefault();
    vscode.postMessage({ type: 'openSource', line: Number(block.dataset['line'] ?? -1) });
  });

  // Close the memo list when clicking anywhere outside it.
  document.addEventListener('mousedown', (e: MouseEvent) => {
    const panel = document.getElementById('memo-list');
    if (!panel) return;
    const t = e.target as Node;
    if (panel.contains(t) || document.getElementById('memo-list-btn')?.contains(t)) return;
    panel.remove();
  });
}

/** 0-based source line of the block at the top of the visible area, or -1. */
function _firstVisibleLine(): number {
  const top = (document.getElementById('canvas')?.getBoundingClientRect().top ?? 0) + 1;
  let straddling = -1;
  for (const el of Array.from(document.querySelectorAll('#preview [data-line]')) as HTMLElement[]) {
    const r = el.getBoundingClientRect();
    if (r.bottom <= top) continue;
    const line = Number(el.dataset['line'] ?? -1);
    // Elements come in document order: a later one that still starts above the
    // top edge is nested deeper (list item inside a list) and so more precise.
    if (r.top <= top) { straddling = line; continue; }
    return straddling >= 0 ? straddling : line;
  }
  return straddling;
}

function _firstMark(id: string): HTMLElement | null {
  return document.querySelector(`#preview [data-comment-id="${id}"]`) as HTMLElement | null;
}

function _refreshMemoUi(): void {
  _refreshToolbar();
  if (document.getElementById('memo-list')) {
    _toggleMemoList();
    _toggleMemoList();
  }
}

function _toggleMemoList(): void {
  const existing = document.getElementById('memo-list');
  if (existing) { existing.remove(); return; }

  const panel = document.createElement('div');
  panel.id = 'memo-list';
  const btnRect = document.getElementById('memo-list-btn')?.getBoundingClientRect();
  panel.style.top = `${(btnRect?.bottom ?? 28) + 2}px`;

  // Document order; memos whose anchor is gone go last.
  const items = _lastComments
    .map((c) => ({ c, mark: _firstMark(c.id) }))
    .sort((a, b) => {
      if (!a.mark || !b.mark) return (a.mark ? 0 : 1) - (b.mark ? 0 : 1);
      return a.mark.getBoundingClientRect().top - b.mark.getBoundingClientRect().top;
    });

  if (items.length > 0) panel.appendChild(memoListHead(items.length, () => { panel.remove(); vscode.postMessage({ type: 'copyMemos' }); }));
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'memo-list-empty';
    empty.textContent = tr('No memos yet.', '메모가 없습니다.');
    panel.appendChild(empty);
  }

  for (const { c, mark } of items) {
    const item = document.createElement('div');
    item.className = 'memo-list-item';
    const anchor = document.createElement('div');
    anchor.className = 'memo-list-anchor';
    anchor.textContent = (mark ? '' : (c.approxLine ?? -1) >= 0 ? tr('(text changed) ', '(원문 바뀜) ') : tr('(place not found) ', '(위치를 찾지 못함) ')) + c.anchorPreview;
    const body = document.createElement('div');
    body.className = 'memo-list-body';
    body.textContent = c.body;
    item.appendChild(anchor);
    item.appendChild(body);
    item.addEventListener('click', () => {
      panel.remove();
      _jumpToComment(c.id);
    });
    panel.appendChild(item);
  }

  document.body.appendChild(panel);
}

function _jumpToComment(id: string): void {
  _pane?.open();
  const mark = _firstMark(id);
  const card = document.querySelector(`.gutter-card[data-comment-id="${id}"]`) as HTMLElement | null;
  (mark ?? card)?.scrollIntoView({ block: 'center' });
  document.querySelectorAll('.gutter-card--selected').forEach((el) => {
    el.classList.remove('gutter-card--selected');
  });
  card?.classList.add('gutter-card--selected');
  if (mark) {
    const marks = document.querySelectorAll(`#preview [data-comment-id="${id}"]`);
    marks.forEach((m) => m.classList.add('comment-anchor--flash'));
    setTimeout(() => marks.forEach((m) => m.classList.remove('comment-anchor--flash')), 1500);
  }
}

// ── Table of contents ─────────────────────────────────────────────────────────

let _toc: Toc | null = null;
let _tocEls: HTMLElement[] = [];

function _drawToc(preview: HTMLElement): void {
  if (_slidesOn) {
    _tocEls = Array.from(preview.querySelectorAll('.slide-wrap')) as HTMLElement[];
    _toc?.draw(_tocEls.map((el, i) => ({
      title: (el.querySelector('h1, h2, h3')?.textContent ?? '').replace(/\s+/g, ' ').trim() || tr(`Slide ${i + 1}`, `슬라이드 ${i + 1}`),
      depth: 0, tag: String(i + 1), go: () => _tocGo(i),
    })));
  } else {
    _tocEls = _topBlocks(preview).filter((el) => /^H[1-6]$/.test(el.tagName) && _visibleText(el).trim());
    const least = Math.min(...(_tocEls.map((el) => Number(el.tagName[1]))));
    _toc?.draw(_tocEls.map((el, i) => ({ title: _visibleText(el).replace(/\s+/g, ' ').trim(), depth: Number(el.tagName[1]) - least, go: () => _tocGo(i) })));
  }
  _markToc();
}

function _tocGo(i: number): void {
  const canvas = document.getElementById('canvas');
  const el = _tocEls[i];
  if (!canvas || !el?.isConnected) return;
  canvas.scrollTop += el.getBoundingClientRect().top - canvas.getBoundingClientRect().top - 10;
  _toc?.mark(i);
}

/** Mark the heading of the part at the top of the window. */
function _markToc(): void {
  const canvas = document.getElementById('canvas');
  if (!canvas || !_toc?.isOpen()) return;
  // At the very end the last headings cannot reach the top.
  const top = canvas.getBoundingClientRect().top + 40;
  let on = -1;
  for (let i = 0; i < _tocEls.length && _tocEls[i].getBoundingClientRect().top <= top; i++) on = i;
  _toc.mark(on);
}

/** Character counts: per section next to each heading, total in the footer. */
function _updateCounts(): void {
  const preview = document.getElementById('preview');
  const footer = document.getElementById('length-text');
  if (!preview) return;
  _drawToc(preview);

  const kids = _topBlocks(preview);
  const level = (el: HTMLElement): number => (/^H[1-6]$/.test(el.tagName) ? Number(el.tagName[1]) : 0);
  const isFootnotes = (el: HTMLElement): boolean =>
    el.classList.contains('footnotes') || el.classList.contains('footnotes-sep');
  const text = (el: HTMLElement): string => _visibleText(el).replace(/\s+/g, ' ').trim();

  for (let i = 0; i < kids.length; i++) {
    const lv = level(kids[i]);
    if (lv === 0 || _slidesOn) continue;
    let sum = 0;
    for (let j = i + 1; j < kids.length; j++) {
      const l = level(kids[j]);
      if (l > 0 && l <= lv) break;
      if (l === 0 && !isFootnotes(kids[j])) sum += text(kids[j]).length;
    }
    kids[i].dataset['chars'] = tr(sum.toLocaleString(), `${sum.toLocaleString()}자`);
  }

  if (footer) {
    let withSpaces = 0;
    let withoutSpaces = 0;
    for (const el of kids) {
      const t = text(el);
      withSpaces += t.length;
      withoutSpaces += t.replace(/\s/g, '').length;
    }
    const slideCount = preview.querySelectorAll('.slide-wrap').length;
    const pages = _slidesOn ? tr(`${slideCount} slides · `, `슬라이드 ${slideCount}장 · `) : '';
    footer.textContent =
      pages + tr(`${withSpaces.toLocaleString()} characters · ${withoutSpaces.toLocaleString()} without spaces`,
        `전체 ${withSpaces.toLocaleString()}자 · 공백 제외 ${withoutSpaces.toLocaleString()}자`);
  }
}

// ── edit in the preview, save changed blocks with Ctrl+S ────────
// The file is never regenerated as a whole. Top-level blocks are compared with
// what was rendered, and only the source lines of blocks that differ are
// replaced; everything else in the file stays byte-for-byte.

interface BaseBlock { md: string; start: number; end: number }

/** Top-level blocks as rendered from the file (markdown form + source lines). */
let _baseBlocks: BaseBlock[] = [];
/** True while the preview holds edits that have not been saved. */
let _dirty = false;

function _blockMd(node: Node): string {
  return _nodeToMd(node).replace(/\n{3,}/g, '\n\n').trim();
}

function _currentBlocks(root?: HTMLElement): Array<{ md: string; node: Node }> {
  const preview = root ?? document.getElementById('preview');
  const out: Array<{ md: string; node: Node }> = [];
  if (!preview || _slidesOn) return out; // slides are never written back
  for (const node of Array.from(preview.childNodes)) {
    if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.TEXT_NODE) continue;
    const md = _blockMd(node);
    if (md) out.push({ md, node });
  }
  return out;
}

function _lineAttr(node: Node, name: string): number {
  if (node.nodeType !== Node.ELEMENT_NODE) return -1;
  const raw = (node as HTMLElement).getAttribute(name);
  const n = raw === null ? -1 : Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : -1;
}

function _snapshotBlocks(root?: HTMLElement): void {
  _baseBlocks = _currentBlocks(root).map(({ md, node }) => ({
    md,
    start: _lineAttr(node, 'data-line'),
    end: _lineAttr(node, 'data-line-end'),
  }));
}

function _markDirty(): void {
  if (_dirty) return;
  _dirty = true;
  _updateDirtyUi();
}

function _updateDirtyUi(): void {
  _refreshToolbar();
  const el = document.getElementById('dirty-text');
  if (el) {
    el.textContent = _paused === 'conflict'
      ? tr('● Conflict: a paragraph you edited also changed in the file, so auto-save stopped · copy what you need, then choose "Discard unsaved edits" in the save menu', '● 충돌: 고친 문단이 원고 파일에서도 바뀌어 자동 저장을 멈췄습니다 · 필요한 부분을 복사한 뒤 저장 메뉴의 "저장 안 된 수정 버리기"')
      : _paused === 'problem'
        ? tr('● An edit here cannot be saved from the preview, so auto-save stopped · make it in the source file ("Source" button)', '● 미리보기에서 저장할 수 없는 수정이 있어 자동 저장을 멈췄습니다 · "원고" 단추로 원고 파일을 열어 고쳐 주세요')
        : !_dirty
          ? ''
          : _autoSave
            ? tr('● Waiting to save', '● 저장을 기다리는 중')
            : tr('● Unsaved edits · Ctrl+S to save', '● 저장 안 된 수정 있음 · Ctrl+S로 저장');
  }
}

interface BlockHunk { a0: number; a1: number; b0: number; b1: number }

/** Runs of differing entries between `a` (rendered) and `b` (current). */
function _diffBlocks(a: string[], b: string[]): BlockHunk[] {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const A = a.slice(p, a.length - s);
  const B = b.slice(p, b.length - s);
  const n = A.length;
  const m = B.length;
  const t: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      t[i][j] = A[i] === B[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
    }
  }
  const hunks: BlockHunk[] = [];
  let cur: BlockHunk | null = null;
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) { cur = null; i++; j++; continue; }
    if (!cur) { cur = { a0: p + i, a1: p + i, b0: p + j, b1: p + j }; hunks.push(cur); }
    if (j >= m || (i < n && t[i + 1][j] >= t[i][j + 1])) { i++; cur.a1 = p + i; } else { j++; cur.b1 = p + j; }
  }
  return hunks;
}

function _saveProblem(message: string): void {
  // auto-save stops here instead of repeating the warning.
  if (_paused !== 'problem') vscode.postMessage({ type: 'notify', message });
  _paused = 'problem';
  _updateDirtyUi();
}

function _saveEdits(opts: SaveOpts = {}): void {
  if (!_currentFilePath) return;
  if (_autoTimer) { clearTimeout(_autoTimer); _autoTimer = undefined; }
  if (_saving) {
    // One save at a time: the next one needs the file the first one wrote.
    _queued = { manual: !!(opts.manual || _queued?.manual), then: opts.then ?? _queued?.then };
    return;
  }
  if (opts.manual) _paused = '';
  const cur = _currentBlocks();
  const hunks = _diffBlocks(_baseBlocks.map((b) => b.md), cur.map((c) => c.md));
  if (hunks.length === 0) {
    _dirty = false;
    _updateDirtyUi();
    _flushDeferred();
    if (opts.then) vscode.postMessage({ type: opts.then });
    return;
  }

  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const h of hunks) {
    let start: number;
    let end: number;
    if (h.a1 > h.a0) {
      const blocks = _baseBlocks.slice(h.a0, h.a1);
      if (blocks.some((b) => b.start < 0 || b.end < 0)) {
        _saveProblem(tr('Not saved. One of the edits is in a part whose lines in the file are unknown (the footnote list at the end, or raw HTML). Make that edit in the source file.', '저장하지 않았습니다. 고친 부분 가운데 원고의 줄 위치를 알 수 없는 곳(문서 끝의 각주 목록, HTML로 쓴 부분)이 있습니다. 그 부분은 "원고" 단추로 원고 파일을 열어 고쳐 주세요.'));
        return;
      }
      start = blocks[0].start;
      end = blocks[blocks.length - 1].end;
    } else {
      const next = _baseBlocks[h.a0];
      const prev = _baseBlocks[h.a0 - 1];
      if (next && next.start >= 0) start = next.start;
      else if (prev && prev.end >= 0) start = prev.end;
      else if (!next && !prev) start = 0;
      else {
        _saveProblem(tr('Not saved. The place of the new paragraph in the file is unknown. Add it in the source file.', '저장하지 않았습니다. 새로 넣은 문단이 들어갈 원고의 줄 위치를 알 수 없습니다. "원고" 단추로 원고 파일을 열어 넣어 주세요.'));
        return;
      }
      end = start;
    }
    const added = cur.slice(h.b0, h.b1);
    for (const c of added) {
      if (c.node.nodeType === Node.ELEMENT_NODE &&
          (c.node as Element).querySelector('sup.footnote-ref:not([data-fn-label])')) {
        _saveProblem(tr('Not saved. The paragraph has an inline footnote (^[…]), which the preview cannot write back. Edit it in the source file.', '저장하지 않았습니다. 고친 문단에 본문 속 각주(^[…] 형식)가 있어 미리보기에서는 되돌려 쓸 수 없습니다. "원고" 단추로 원고 파일을 열어 고쳐 주세요.'));
        return;
      }
    }
    edits.push({ start, end, text: added.map((c) => c.md).join('\n\n') });
  }

  _saving = true;
  _postedSeq = _editSeq;
  if (_savingGuard) clearTimeout(_savingGuard);
  _savingGuard = setTimeout(() => { _saving = false; _releaseQueue(); }, 8000);
  vscode.postMessage({
    type: 'saveBlocks', baseMarkdown: _markdownSource, edits,
    seq: _editSeq, manual: !!opts.manual, then: opts.then ?? '',
  });
}

/** the innermost preview block that covers source line `line`. */
function _approxBlock(line: number): HTMLElement | null {
  if (line < 0) return null;
  let covering: HTMLElement | null = null;
  let before: HTMLElement | null = null;
  for (const el of Array.from(document.querySelectorAll('#preview [data-line]')) as HTMLElement[]) {
    const start = Number(el.dataset['line'] ?? -1);
    const end = Number(el.dataset['lineEnd'] ?? start + 1);
    if (start < 0) continue;
    if (start <= line && line < end) covering = el;
    if (start <= line) before = el;
  }
  return covering ?? before;
}

// ── undo / redo for preview edits ───────────────────────────────
// VS Code swallows Ctrl+Z inside a webview, so the preview keeps its own
// history: one entry per pause in typing, cleared whenever the file is drawn
// again (open, save, discard).

interface HistEntry { html: string; caret: number }
const HIST_MAX = 300;
let _hist: HistEntry[] = [];
let _histAt = 0;
let _histTimer: ReturnType<typeof setTimeout> | undefined;

function _caretOffset(): number {
  const preview = document.getElementById('preview');
  const sel = window.getSelection();
  if (!preview || !sel || sel.rangeCount === 0) return -1;
  const r = sel.getRangeAt(0);
  if (!preview.contains(r.endContainer)) return -1;
  const pre = document.createRange();
  pre.selectNodeContents(preview);
  pre.setEnd(r.endContainer, r.endOffset);
  return pre.toString().length;
}

function _setCaret(offset: number): void {
  const preview = document.getElementById('preview');
  const sel = window.getSelection();
  if (!preview || !sel || offset < 0) return;
  const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
  let left = offset;
  let last: Text | null = null;
  let node = walker.nextNode() as Text | null;
  while (node) {
    last = node;
    if (left <= node.data.length) break;
    left -= node.data.length;
    node = walker.nextNode() as Text | null;
  }
  const target = node ?? last;
  if (!target) return;
  const range = document.createRange();
  range.setStart(target, Math.min(left, target.data.length));
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
  (target.parentElement ?? preview).scrollIntoView({ block: 'nearest' });
}

function _histReset(): void {
  if (_histTimer) { clearTimeout(_histTimer); _histTimer = undefined; }
  const preview = document.getElementById('preview');
  _hist = preview && !_slidesOn ? [{ html: preview.innerHTML, caret: -1 }] : [];
  _histAt = 0;
}

/** Record the preview as a history entry if it differs from the current one. */
function _histRecord(): void {
  if (_histTimer) { clearTimeout(_histTimer); _histTimer = undefined; }
  const preview = document.getElementById('preview');
  if (!preview) return;
  const html = preview.innerHTML;
  if (_hist[_histAt] && _hist[_histAt].html === html) return;
  _hist = _hist.slice(0, _histAt + 1);
  _hist.push({ html, caret: _caretOffset() });
  if (_hist.length > HIST_MAX) _hist.shift();
  _histAt = _hist.length - 1;
}

function _histSchedule(): void {
  if (_histTimer) clearTimeout(_histTimer);
  _histTimer = setTimeout(_histRecord, 350);
}

/** Move one step back (-1) or forward (+1). False when there is no such step. */
function _histStep(dir: -1 | 1): boolean {
  const preview = document.getElementById('preview');
  if (!preview || _slidesOn) return false;
  _histRecord();
  const to = _histAt + dir;
  if (to < 0 || to >= _hist.length) return false;
  const from = _hist[_histAt];
  _histAt = to;
  preview.innerHTML = _hist[to].html;
  preview.focus();
  // Going back: the caret returns to where the undone edit was made.
  _setCaret(dir < 0 ? (_hist[to].caret >= 0 ? _hist[to].caret : from.caret) : _hist[to].caret);
  _draftAnchorSpan = null;
  const changed = _diffBlocks(_baseBlocks.map((b) => b.md), _currentBlocks().map((c) => c.md)).length > 0;
  if (changed !== _dirty) {
    _dirty = changed;
    _updateDirtyUi();
  }
  _editSeq++;
  _armAutoSave();
  _scheduleGutterReflow();
  // Back to the file's content: draw anything that arrived meanwhile.
  if (!changed && (_deferredFile || _deferredComments)) _flushDeferred();
  return true;
}

// ── auto-save, save queue, caret-keeping redraw ────────────────

interface SaveOpts { manual?: boolean; then?: 'undo' | 'redo' | 'toggleSlides' }

let _autoSave = true;
let _autoSaveDelay = 1000;
let _autoTimer: ReturnType<typeof setTimeout> | undefined;
/** Counts edits; a save answers the count it was sent with. */
let _editSeq = 0;
let _postedSeq = -1;
let _saving = false;
let _savingGuard: ReturnType<typeof setTimeout> | undefined;
let _queued: SaveOpts | null = null;
let _composing = false;
let _saveAfterComposition = false;
/** Auto-save is paused after a conflict or an edit that cannot be written. */
let _paused: '' | 'conflict' | 'problem' = '';

function _armAutoSave(): void {
  if (_autoTimer) { clearTimeout(_autoTimer); _autoTimer = undefined; }
  if (!_autoSave || _paused || !_dirty || _formOpen) return;
  _autoTimer = setTimeout(() => {
    _autoTimer = undefined;
    if (_formOpen) return; // armed again when the form closes
    if (_composing) { _saveAfterComposition = true; return; }
    _saveEdits();
  }, _autoSaveDelay);
}

function _releaseQueue(): void {
  if (_saving) return;
  if (_savingGuard) { clearTimeout(_savingGuard); _savingGuard = undefined; }
  const q = _queued;
  _queued = null;
  if (q) {
    if (_dirty) _saveEdits(q);
    else if (q.then) vscode.postMessage({ type: q.then });
    return;
  }
  _armAutoSave();
}

/** Ctrl+Z / Ctrl+Y past the local steps: unsaved edits are saved first. */
function _hostStep(dir: 'undo' | 'redo'): void {
  if (_dirty || _saving) _saveEdits({ then: dir });
  else vscode.postMessage({ type: dir });
}

/** The file was saved while the user kept typing: keep the screen as it is. */
function _adoptBase(m: SetFileContentMessage): void {
  const tmp = document.createElement('div');
  tmp.innerHTML = m.html;
  _snapshotBlocks(tmp);
  _markdownSource = m.markdown;
  _lastSavedMarkdown = m.markdown;
  _currentFilePath = m.filePath;
  _dirty = _diffBlocks(_baseBlocks.map((b) => b.md), _currentBlocks().map((c) => c.md)).length > 0;
  _updateDirtyUi();
}

interface ViewMark {
  caretIdx: number; caretText: string; caretOffset: number; focused: boolean;
  anchorIdx: number; anchorText: string; anchorTop: number;
}

function _captureView(): ViewMark | null {
  const preview = document.getElementById('preview');
  if (!preview || !preview.firstElementChild) return null;
  const kids = _topBlocks(preview);
  const active = document.activeElement;
  const focused = !!active && (active === preview || preview.contains(active));
  let caretIdx = -1;
  let caretOffset = 0;
  const sel = window.getSelection();
  if (focused && sel && sel.rangeCount > 0) {
    const r = sel.getRangeAt(0);
    caretIdx = kids.findIndex((k) => k.contains(r.endContainer));
    if (caretIdx >= 0) {
      const pre = document.createRange();
      pre.selectNodeContents(kids[caretIdx]);
      pre.setEnd(r.endContainer, r.endOffset);
      caretOffset = pre.toString().length;
    }
  }
  const inView = (k: HTMLElement): boolean => {
    const b = k.getBoundingClientRect();
    return b.bottom > 0 && b.top < window.innerHeight;
  };
  let anchorIdx = caretIdx >= 0 && inView(kids[caretIdx]) ? caretIdx : -1;
  if (anchorIdx < 0) anchorIdx = kids.findIndex((k) => k.getBoundingClientRect().bottom > 0);
  return {
    caretIdx,
    caretText: caretIdx >= 0 ? kids[caretIdx].textContent ?? '' : '',
    caretOffset,
    focused,
    anchorIdx,
    anchorText: anchorIdx >= 0 ? kids[anchorIdx].textContent ?? '' : '',
    anchorTop: anchorIdx >= 0 ? kids[anchorIdx].getBoundingClientRect().top : 0,
  };
}

function _scrollParent(el: HTMLElement): HTMLElement | null {
  let p = el.parentElement;
  while (p && p !== document.body) {
    const s = getComputedStyle(p);
    if (/(auto|scroll)/.test(s.overflowY) && p.scrollHeight > p.clientHeight) return p;
    p = p.parentElement;
  }
  return null;
}

/** Put the caret and the scroll position back after a redraw. */
function _restoreView(v: ViewMark | null): void {
  const preview = document.getElementById('preview');
  if (!v || !preview) return;
  const kids = _topBlocks(preview);
  if (kids.length === 0) return;
  const match = (idx: number, text: string): number => {
    if (idx < 0) return -1;
    const same: number[] = [];
    kids.forEach((k, j) => { if ((k.textContent ?? '') === text) same.push(j); });
    if (same.length > 0) return same.reduce((b, j) => (Math.abs(j - idx) < Math.abs(b - idx) ? j : b));
    return Math.min(idx, kids.length - 1);
  };
  const a = match(v.anchorIdx, v.anchorText);
  if (a >= 0) {
    const delta = kids[a].getBoundingClientRect().top - v.anchorTop;
    if (Math.abs(delta) >= 1) {
      const sp = _scrollParent(kids[a]);
      if (sp) sp.scrollTop += delta;
      else window.scrollBy(0, delta);
    }
  }
  if (!v.focused || v.caretIdx < 0) return;
  const c = match(v.caretIdx, v.caretText);
  if (c < 0) return;
  const block = kids[c];
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  let left = v.caretOffset;
  let last: Text | null = null;
  let node = walker.nextNode() as Text | null;
  while (node) {
    last = node;
    if (left <= node.data.length) break;
    left -= node.data.length;
    node = walker.nextNode() as Text | null;
  }
  const target = node ?? last;
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  if (target) range.setStart(target, Math.min(left, target.data.length));
  else range.setStart(block, 0);
  range.collapse(true);
  (preview as HTMLElement).focus({ preventScroll: true });
  sel.removeAllRanges();
  sel.addRange(range);
}


// ── outside changes shown word by word, accept / decline ───────
// The host sends each change as {line, col, del, ins} in the file. Inserted
// words are wrapped in .rv-ins (real text); deleted words are shown in a
// non-editable .rv-del[data-rv] that never reaches the markdown.

/** Text of an element without the shown deleted text. */
function _visibleText(el: HTMLElement): string {
  if (!el.querySelector('[data-rv]')) return el.textContent ?? '';
  const c = el.cloneNode(true) as HTMLElement;
  for (const x of Array.from(c.querySelectorAll('[data-rv]'))) x.remove();
  return c.textContent ?? '';
}

function _rvNormQuotes(s: string): string {
  return s.replace(/[\u2018\u2019\u201a\u2032'`\u00b4]/g, "'").replace(/[\u201c\u201d\u201e\u2033"]/g, '"');
}

/** Markdown reduced to the characters it renders, without whitespace (as in core/review.ts). */
function _rvKey(md: string): string {
  return _rvNormQuotes(md
    .replace(/\[\^[^\]]*\]/g, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]{0,3}(#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+[.)][ \t]+)/gm, '')
    .replace(/^\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/gm, '')
    .replace(/\\([\\`*_{}[\]()#+\-.!|~])/g, '$1')
    .replace(/\*\*|__|~~|`|\*/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\|/g, '')
    .replace(/---/g, '\u2014').replace(/--/g, '\u2013').replace(/\.\.\./g, '\u2026')
    .replace(/\(c\)/gi, '\u00a9').replace(/\(r\)/gi, '\u00ae').replace(/\(tm\)/gi, '\u2122').replace(/\+-/g, '\u00b1')
    .replace(/\s+/g, ''));
}

function _rvPlain(md: string): string {
  return md
    .replace(/\[\^[^\]]*\]/g, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]{0,3}(#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+[.)][ \t]+)/gm, '')
    .replace(/\*\*|__|~~|`|\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function _rvUnwrap(el: HTMLElement): void {
  const p = el.parentNode;
  if (!p) return;
  while (el.firstChild) p.insertBefore(el.firstChild, el);
  el.remove();
}

function _stripReview(root: HTMLElement, id?: string): void {
  const sel = id ? `[data-rvid="${CSS.escape(id)}"]` : '[data-rvid]';
  for (const el of Array.from(root.querySelectorAll(sel)) as HTMLElement[]) {
    if (el.dataset['rv']) el.remove(); else _rvUnwrap(el);
  }
  for (const el of Array.from(root.querySelectorAll('.rv-block')) as HTMLElement[]) {
    if (!el.querySelector('[data-rvid]')) el.classList.remove('rv-block');
  }
}

interface RvPos { node: Text; off: number }

/** Non-whitespace characters of the rendered blocks, in order. */
function _rvChars(blocks: HTMLElement[]): { chars: RvPos[]; text: string; starts: number[] } {
  const chars: RvPos[] = [];
  let text = '';
  const starts: number[] = [];
  for (const b of blocks) {
    starts.push(chars.length);
    const w = document.createTreeWalker(b, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.parentElement?.closest('[data-rv], sup.footnote-ref')
        ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    for (let n = w.nextNode() as Text | null; n; n = w.nextNode() as Text | null) {
      const s = n.data;
      for (let i = 0; i < s.length; i++) {
        if (/\s/.test(s[i])) continue;
        chars.push({ node: n, off: i });
        text += _rvNormQuotes(s[i]);
      }
    }
  }
  starts.push(chars.length);
  return { chars, text, starts };
}

/** Wrap the text from a to b (b exclusive) in elements made by `make`. */
function _rvWrap(a: RvPos, b: RvPos | null, make: () => HTMLElement, root: HTMLElement): void {
  const nodes: Text[] = [];
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  w.currentNode = a.node;
  for (let n: Node | null = a.node; n; n = w.nextNode()) {
    nodes.push(n as Text);
    if (b && n === b.node) break;
  }
  for (const t of nodes) {
    if (t.parentElement?.closest('[data-rv]')) continue;
    const s = t === a.node ? a.off : 0;
    const e = b && t === b.node ? b.off : t.length;
    if (s >= e) continue;
    let mid = t;
    if (s > 0) mid = t.splitText(s);
    if (e - s < mid.length) mid.splitText(e - s);
    if (!mid.data.trim() && mid.parentElement && !/^(SPAN|STRONG|EM|B|I|A|MARK|CODE|DEL|S|SUB|SUP|U)$/.test(mid.parentElement.tagName)) continue;
    const box = make();
    mid.parentNode?.insertBefore(box, mid);
    box.appendChild(mid);
  }
}

function _applyReview(): void {
  const preview = document.getElementById('preview');
  if (!preview) return;
  _stripReview(preview);
  const items = _reviewItems;
  const blocks = _topBlocks(preview).filter((el) => _lineAttr(el, 'data-line') >= 0);
  if (items.length > 0 && blocks.length > 0) {
    const lines = _markdownSource.split(/\r?\n/);
    const { chars, text, starts } = _rvChars(blocks);
    type Plan = { it: ReviewItem; id: string; k: number; len: number; blockIdx: number; ok: boolean };
    const plans: Plan[] = [];
    items.forEach((it, i) => {
      // The block holding the change (or the next block, if it falls between blocks).
      let bi = -1;
      for (let j = 0; j < blocks.length; j++) {
        const s = _lineAttr(blocks[j], 'data-line');
        const e = _lineAttr(blocks[j], 'data-line-end');
        if (s <= it.line && (e < 0 || it.line < e)) { bi = j; break; }
        if (s > it.line) { bi = j; break; }
      }
      const atEnd = bi < 0;
      if (atEnd) bi = blocks.length - 1;
      const start = _lineAttr(blocks[bi], 'data-line');
      let prefix = '';
      if (!atEnd && start <= it.line) {
        prefix = lines.slice(start, it.line).join('\n') + (it.line > start ? '\n' : '') + (lines[it.line] ?? '').slice(0, it.col);
      }
      const insKey = _rvKey(it.ins);
      let k = atEnd ? starts[bi + 1] : starts[bi] + _rvKey(prefix).length;
      let ok = true;
      if (insKey) {
        if (text.slice(k, k + insKey.length) !== insKey) {
          // Fall back to a unique match inside this block and the next one.
          const lo = starts[bi];
          const hi = starts[Math.min(bi + 2, blocks.length)];
          const area = text.slice(lo, hi);
          const at = area.indexOf(insKey);
          if (at >= 0 && area.indexOf(insKey, at + 1) < 0) k = lo + at; else ok = false;
        }
      } else if (k > starts[bi + 1]) {
        k = starts[bi + 1];
      }
      plans.push({ it, id: `rv${i}`, k, len: insKey.length, blockIdx: bi, ok });
    });
    // Apply from the end so earlier positions stay valid.
    const order = plans.slice().sort((x, y) => (y.k - x.k) || (y.len - x.len));
    for (const p of order) {
      const del = _rvPlain(p.it.del);
      const block = blocks[p.blockIdx];
      const mkDel = (): HTMLElement => {
        const d = document.createElement('span');
        d.className = 'rv-del';
        d.dataset['rv'] = '1';
        d.dataset['rvid'] = p.id;
        d.dataset['rvkey'] = p.it.key;
        d.contentEditable = 'false';
        d.textContent = del;
        return d;
      };
      if (!p.ok) {
        // Could not place it word by word: mark the paragraph and show the change at its start.
        block.classList.add('rv-block');
        const badge = document.createElement('span');
        badge.className = 'rv-badge';
        badge.dataset['rv'] = '1';
        badge.dataset['rvid'] = p.id;
        badge.dataset['rvkey'] = p.it.key;
        badge.contentEditable = 'false';
        badge.textContent = tr('Changed', '바뀜');
        badge.title = `${del ? `${tr('Deleted', '지움')}: ${del}\n` : ''}${p.it.ins.trim() ? `${tr('Added', '넣음')}: ${_rvPlain(p.it.ins)}` : ''}`;
        block.insertBefore(badge, block.firstChild);
        continue;
      }
      const before = p.k < chars.length && p.k < starts[p.blockIdx + 1] ? chars[p.k] : null;
      if (p.len > 0) {
        const last = chars[p.k + p.len - 1];
        _rvWrap(chars[p.k], { node: last.node, off: last.off + 1 }, () => {
          const s = document.createElement('span');
          s.className = 'rv-ins';
          s.dataset['rvid'] = p.id;
          s.dataset['rvkey'] = p.it.key;
          return s;
        }, preview);
        if (del) {
          const first = preview.querySelector(`.rv-ins[data-rvid="${p.id}"]`);
          first?.parentNode?.insertBefore(mkDel(), first);
        }
      } else if (del) {
        if (before) {
          const t = before.off > 0 ? before.node.splitText(before.off) : before.node;
          t.parentNode?.insertBefore(mkDel(), t);
        } else {
          const lastChar = chars[starts[p.blockIdx + 1] - 1];
          const host = lastChar?.node.parentNode ?? block;
          if (lastChar) {
            const rest = lastChar.node.splitText(lastChar.off + 1);
            host.insertBefore(mkDel(), rest);
          } else {
            block.appendChild(mkDel());
          }
        }
      }
    }
  }
  _rvUpdateUi();
}

function _rvIds(): string[] {
  const preview = document.getElementById('preview');
  if (!preview) return [];
  const ids: string[] = [];
  for (const el of Array.from(preview.querySelectorAll('[data-rvid]')) as HTMLElement[]) {
    const id = el.dataset['rvid'] ?? '';
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

function _rvUpdateUi(): void {
  const n = _rvIds().length;
  const group = document.getElementById('rv-group');
  if (group) group.hidden = n === 0;
  const count = document.getElementById('rv-count');
  if (count) {
    const at = _rvAt >= 0 && _rvAt < n ? `${_rvAt + 1}/${n}` : String(n);
    count.textContent = `${tr('Changed outside', '바깥에서 고친 곳')} ${at}`;
  }
  if (n === 0) _rvHide();
  _renderGutter(_lastComments);
}

function _rvGo(dir: 1 | -1): void {
  const ids = _rvIds();
  if (ids.length === 0) return;
  _rvAt = (_rvAt + dir + ids.length) % ids.length;
  const el = document.querySelector(`#preview [data-rvid="${ids[_rvAt]}"]`) as HTMLElement | null;
  if (!el) return;
  el.scrollIntoView({ block: 'center' });
  _rvShow(el);
  const count = document.getElementById('rv-count');
  if (count) count.textContent = `${tr('Changed outside', '바깥에서 고친 곳')} ${_rvAt + 1}/${ids.length}`;
}

function _initReviewPopover(): void {
  // Hovering a mark lights up its card in the gutter (and the other way round).
  const preview = document.getElementById('preview');
  preview?.addEventListener('mouseover', (e) => {
    const el = (e.target as HTMLElement).closest?.('[data-rvid]') as HTMLElement | null;
    _rvHot(el && preview.contains(el) ? el.dataset['rvid'] ?? null : null);
  });
  preview?.addEventListener('mouseout', () => _rvHot(null));
}

function _rvHot(id: string | null): void {
  document.querySelectorAll('.rv-hot').forEach((x) => x.classList.remove('rv-hot'));
  if (!id) return;
  document.querySelectorAll(`#preview [data-rvid="${id}"], .gutter-card--review[data-rvid="${id}"]`)
    .forEach((x) => x.classList.add('rv-hot'));
}

function _rvShow(el: HTMLElement): void {
  _rvHot(el.dataset['rvid'] ?? null);
}

function _rvHide(): void {
  _rvHot(null);
}

/** Accept or decline one change (from its card). */
function _rvDecide(id: string, key: string, accept: boolean): void {
  if (!key) return;
  vscode.postMessage({ type: accept ? 'reviewAccept' : 'reviewDecline', key });
  const preview = document.getElementById('preview');
  if (!preview) return;
  if (accept) {
    // Accept changes nothing in the file: drop the marks at once.
    for (const el of Array.from(preview.querySelectorAll(`[data-rvid="${id}"]`)) as HTMLElement[]) {
      if (el.dataset['rv']) el.remove(); else _rvUnwrap(el);
    }
    _stripReview(preview, '__none__');
    _updateCounts();
    _rvUpdateUi();
  } else {
    document.querySelectorAll(`[data-rvid="${id}"]`).forEach((x) => x.classList.add('rv-pending'));
  }
}

interface RvCard { id: string; key: string; del: string; ins: string }

/** One card per change, placed beside its first mark. */
function _rvCardPlaces(gutterTop: number): Array<{ review: RvCard; top: number; left: number; rowTop: number }> {
  const preview = document.getElementById('preview');
  const out: Array<{ review: RvCard; top: number; left: number; rowTop: number }> = [];
  if (!preview) return out;
  const seen = new Set<string>();
  for (const el of Array.from(preview.querySelectorAll('[data-rvid]')) as HTMLElement[]) {
    const id = el.dataset['rvid'] ?? '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const key = el.dataset['rvkey'] ?? '';
    const it = _reviewItems.find((x) => x.key === key);
    const r = el.getClientRects()[0] ?? el.getBoundingClientRect();
    const row = el.closest('tr');
    const top = r.top - gutterTop;
    out.push({
      review: { id, key, del: it ? _rvPlain(it.del) : '', ins: it ? _rvPlain(it.ins) : '' },
      top, left: r.left, rowTop: row ? row.getBoundingClientRect().top - gutterTop : top,
    });
  }
  return out;
}

function _rvClip(s: string, n = 90): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function _buildReviewCard(rv: RvCard, top: number, anchorTop: number, anchorLeft: number, anchorRowTop: number): HTMLElement {
  const card = document.createElement('div');
  card.className = 'gutter-card gutter-card--review';
  card.dataset['rvid'] = rv.id;
  card.dataset['anchorTop'] = String(anchorTop);
  card.dataset['anchorLeft'] = String(anchorLeft);
  card.dataset['anchorRowTop'] = String(anchorRowTop);
  card.style.position = 'absolute';
  card.style.top = `${top}px`;
  if (document.querySelector(`#preview .rv-pending[data-rvid="${rv.id}"]`)) card.classList.add('rv-pending');

  const text = document.createElement('div');
  text.className = 'rv-card-text';
  text.title = tr('Click to go to the change.', '누르면 바뀐 곳으로 이동합니다.');
  if (rv.del) {
    const d = document.createElement('span');
    d.className = 'rv-card-del';
    d.textContent = _rvClip(rv.del);
    text.appendChild(d);
  }
  if (rv.del && rv.ins) text.appendChild(document.createTextNode(' → '));
  if (rv.ins) {
    const a = document.createElement('span');
    a.className = 'rv-card-ins';
    a.textContent = _rvClip(rv.ins);
    text.appendChild(a);
  }
  text.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const mark = document.querySelector(`#preview [data-rvid="${rv.id}"]`) as HTMLElement | null;
    mark?.scrollIntoView({ block: 'center' });
    _rvHot(rv.id);
  });
  card.appendChild(text);

  const actions = document.createElement('div');
  actions.className = 'rv-card-actions';
  const btn = (label: string, cls: string, title: string, accept: boolean): void => {
    const b = document.createElement('button');
    b.className = cls;
    b.textContent = label;
    b.title = title;
    b.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); _rvDecide(rv.id, rv.key, accept); });
    actions.appendChild(b);
  };
  btn('Accept', 'rv-accept', tr('Keep this change.', '이 수정을 그대로 둡니다.'), true);
  btn('Decline', 'rv-decline', tr('Put the text back as it was (Ctrl+Z brings the change back).', '이 수정을 바뀌기 전으로 되돌립니다 (Ctrl+Z로 다시 살릴 수 있습니다).'), false);
  card.appendChild(actions);

  card.addEventListener('mouseenter', () => _rvHot(rv.id));
  card.addEventListener('mouseleave', () => _rvHot(null));
  return card;
}


// ── find / find & replace ───────────────────────────────────────

interface _FindHit { range: Range; block: HTMLElement | null; offset: number }
/** Text offset the current match is kept at (-1: none yet). */
let _findAnchor = -1;
let _findHits: _FindHit[] = [];
let _findAt = -1;
let _findCase = false;
let _findObserver: MutationObserver | undefined;
let _findTimer: ReturnType<typeof setTimeout> | undefined;
let _findMuting = false;

const _FIND_BLOCKS = 'p,li,h1,h2,h3,h4,h5,h6,td,th,pre,blockquote,dt,dd,figcaption';

/** Text nodes that are real content (not shown-only review marks or badges). */
function _findTextNodes(): Text[] {
  const preview = document.getElementById('preview');
  if (!preview) return [];
  const out: Text[] = [];
  const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => {
      const p = n.parentElement;
      if (!p) return NodeFilter.FILTER_REJECT;
      if (p.closest('.rv-del, .rv-badge, [contenteditable="false"]')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let n = walker.nextNode();
  while (n) { out.push(n as Text); n = walker.nextNode(); }
  return out;
}

function _findCompute(query: string): _FindHit[] {
  if (!query) return [];
  const nodes = _findTextNodes();
  // One string for the whole preview; a NUL between blocks so no match crosses them.
  let text = '';
  const starts: number[] = [];
  let lastBlock: Element | null | undefined;
  for (const n of nodes) {
    const blk = n.parentElement?.closest(_FIND_BLOCKS) ?? null;
    if (lastBlock !== undefined && blk !== lastBlock) text += '\u0000';
    lastBlock = blk;
    starts.push(text.length);
    text += n.data;
  }
  const hay = _findCase ? text : text.toLowerCase();
  const needle = _findCase ? query : query.toLowerCase();
  const locate = (pos: number, end: boolean): { node: Text; off: number } | null => {
    // Last node whose start <= pos (for an end position, start < pos).
    let lo = 0, hi = nodes.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (end ? starts[mid] < pos : starts[mid] <= pos) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (ans < 0) return null;
    return { node: nodes[ans], off: pos - starts[ans] };
  };
  const hits: _FindHit[] = [];
  let i = hay.indexOf(needle);
  while (i >= 0 && hits.length < 5000) {
    const a = locate(i, false), b = locate(i + needle.length, true);
    if (a && b) {
      const r = document.createRange();
      r.setStart(a.node, a.off);
      r.setEnd(b.node, b.off);
      const top = a.node.parentElement?.closest('#preview > *') as HTMLElement | null;
      hits.push({ range: r, block: top, offset: i });
    }
    i = hay.indexOf(needle, i + Math.max(1, needle.length));
  }
  return hits;
}

function _findPaint(): void {
  const reg = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
  const H = (window as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
  if (!reg || !H) return;
  reg.delete('cmt-find'); reg.delete('cmt-find-cur');
  if (_findHits.length === 0) return;
  reg.set('cmt-find', new H(..._findHits.map((h) => h.range)));
  if (_findAt >= 0 && _findHits[_findAt]) reg.set('cmt-find-cur', new H(_findHits[_findAt].range));
}

function _findCount(): void {
  const el = document.getElementById('find-count');
  const q = (document.getElementById('find-input') as HTMLInputElement | null)?.value ?? '';
  if (el) el.textContent = !q ? '' : _findHits.length === 0 ? tr('None', '없음') : `${_findAt + 1}/${_findHits.length}`;
}

function _findShowCurrent(): void {
  const h = _findHits[_findAt];
  if (!h) return;
  const el = h.range.startContainer.parentElement;
  el?.scrollIntoView({ block: 'center' });
}

/** Recompute after the query or the preview changed; keep near the old current match. */
function _findRefresh(keepPos = true): void {
  const q = (document.getElementById('find-input') as HTMLInputElement | null)?.value ?? '';
  _findHits = _findCompute(q);
  if (_findHits.length === 0) _findAt = -1;
  else if (keepPos && _findAnchor >= 0) {
    const idx = _findHits.findIndex((h) => h.offset >= _findAnchor);
    _findAt = idx < 0 ? 0 : idx;
  } else {
    // First match below the top of the visible area.
    const top = (document.getElementById('canvas')?.getBoundingClientRect().top ?? 0);
    const idx = _findHits.findIndex((h) => h.range.getBoundingClientRect().bottom >= top);
    _findAt = idx < 0 ? 0 : idx;
  }
  _findAnchor = _findAt >= 0 ? _findHits[_findAt].offset : -1;
  _findPaint();
  _findCount();
}

function _findMove(dir: 1 | -1): void {
  if (_findHits.length === 0) return;
  _findAt = (_findAt + dir + _findHits.length) % _findHits.length;
  _findAnchor = _findHits[_findAt].offset;
  _findPaint();
  _findCount();
  _findShowCurrent();
}

/** A match can be replaced only inside a block that saves back to the file. */
function _findEditable(h: _FindHit): boolean {
  if (_slidesOn) return false;
  const b = h.block;
  return !!b && b.hasAttribute('data-line') && !b.classList.contains('footnotes') && !b.closest('.footnotes');
}

interface _FindSpot { sc: Text; so: number; ec: Text; eo: number }

/** Plain-number copy of a match, taken before any edit (live ranges move). */
function _findSpot(r: Range): _FindSpot {
  return { sc: r.startContainer as Text, so: r.startOffset, ec: r.endContainer as Text, eo: r.endOffset };
}

/** Replace one match. Spots must be applied from the last to the first. */
function _findReplaceSpot(s: _FindSpot, text: string, nodes: Text[]): void {
  if (s.sc === s.ec) {
    s.sc.replaceData(s.so, s.eo - s.so, text);
    return;
  }
  const i0 = nodes.indexOf(s.sc), i1 = nodes.indexOf(s.ec);
  s.ec.deleteData(0, s.eo);
  for (let i = i1 - 1; i > i0; i--) nodes[i].deleteData(0, nodes[i].length);
  s.sc.replaceData(s.so, s.sc.length - s.so, text);
}

function _findReplaceRange(r: Range, text: string): void {
  _findReplaceSpot(_findSpot(r), text, _findTextNodes());
}

function _findAfterEdit(): void {
  _onPreviewInput();
}

function _findNote(msg: string): void {
  const el = document.getElementById('find-note');
  if (!el) return;
  el.textContent = msg;
  if (msg) setTimeout(() => { if (el.textContent === msg) el.textContent = ''; }, 3000);
}

function _findReplaceOne(): void {
  const rep = (document.getElementById('find-replace') as HTMLInputElement | null)?.value ?? '';
  const h = _findHits[_findAt];
  if (!h) return;
  if (!_findEditable(h)) { _findNote(tr('This place cannot be changed in the preview', '이 자리는 미리보기에서 바꿀 수 없습니다')); _findMove(1); return; }
  _histRecord();
  _findMuting = true;
  _findReplaceRange(h.range, rep);
  _findMuting = false;
  // Next match: the first one starting after the inserted text.
  _findAnchor = h.offset + rep.length;
  _findAfterEdit();
  _findRefresh(true);
  _findShowCurrent();
}

function _findReplaceAll(): void {
  const rep = (document.getElementById('find-replace') as HTMLInputElement | null)?.value ?? '';
  const q = (document.getElementById('find-input') as HTMLInputElement | null)?.value ?? '';
  const hits = _findCompute(q);
  const ok = hits.filter(_findEditable);
  if (ok.length === 0) { _findNote(hits.length ? tr('Nothing here can be replaced', '바꿀 수 있는 자리가 없습니다') : ''); return; }
  _histRecord();
  _findMuting = true;
  const spots = ok.map((h) => _findSpot(h.range));
  const nodes = _findTextNodes();
  for (let i = spots.length - 1; i >= 0; i--) _findReplaceSpot(spots[i], rep, nodes);
  _findMuting = false;
  _findAfterEdit();
  const skipped = hits.length - ok.length;
  _findNote(tr(`${ok.length} replaced`, `${ok.length}곳을 바꿨습니다`)
    + (skipped ? tr(` · ${skipped} skipped (not editable here)`, ` · ${skipped}곳은 미리보기에서 바꿀 수 없어 건너뜀`) : ''));
  _findRefresh(false);
}

function _findClose(): void {
  document.getElementById('find-bar')?.remove();
  _findObserver?.disconnect(); _findObserver = undefined;
  _findHits = []; _findAt = -1;
  _findPaint();
  const reg = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
  reg?.delete('cmt-find'); reg?.delete('cmt-find-cur');
  document.getElementById('preview')?.focus();
}

function _findOpen(withReplace: boolean, seed: string): void {
  let bar = document.getElementById('find-bar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'find-bar';
    bar.innerHTML =
      '<div class="find-row">' +
      '<button id="find-toggle" class="find-btn" title="' + tr('Replace (Ctrl+H)', '찾아 바꾸기 (Ctrl+H)') + '">▸</button>' +
      '<input id="find-input" type="text" placeholder="' + tr('Find', '찾기') + '" spellcheck="false">' +
      '<button id="find-case" class="find-btn" title="' + tr('Match case', '대소문자 구분') + '">Aa</button>' +
      '<span id="find-count"></span>' +
      '<button id="find-prev" class="find-btn" title="' + tr('Previous (Shift+Enter)', '이전 (Shift+Enter)') + '">↑</button>' +
      '<button id="find-next" class="find-btn" title="' + tr('Next (Enter)', '다음 (Enter)') + '">↓</button>' +
      '<button id="find-close" class="find-btn" title="' + tr('Close (Esc)', '닫기 (Esc)') + '">×</button>' +
      '</div>' +
      '<div class="find-row find-row--replace">' +
      '<span class="find-spacer"></span>' +
      '<input id="find-replace" type="text" placeholder="' + tr('Replace', '바꿀 말') + '" spellcheck="false">' +
      '<button id="find-one" class="find-btn find-btn--text" title="' + tr('Replace (Enter)', '바꾸기 (Enter)') + '">' + tr('Replace', '바꾸기') + '</button>' +
      '<button id="find-all" class="find-btn find-btn--text" title="' + tr('Replace all (Ctrl+Alt+Enter)', '모두 바꾸기 (Ctrl+Alt+Enter)') + '">' + tr('All', '모두') + '</button>' +
      '</div>' +
      '<div id="find-note"></div>';
    const rvBar = document.getElementById('rv-group');
    const tb = rvBar && !rvBar.hidden ? rvBar : document.getElementById('editor-toolbar');
    bar.style.top = `${(tb?.getBoundingClientRect().bottom ?? 30) + 4}px`;
    document.body.appendChild(bar);
    const inp = bar.querySelector('#find-input') as HTMLInputElement;
    const rep = bar.querySelector('#find-replace') as HTMLInputElement;
    inp.addEventListener('input', () => { _findRefresh(false); _findShowCurrent(); });
    inp.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter') { e.preventDefault(); _findMove(e.shiftKey ? -1 : 1); }
      else if (e.key === 'Escape') { e.preventDefault(); _findClose(); }
    });
    rep.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter' && e.ctrlKey && e.altKey) { e.preventDefault(); _findReplaceAll(); }
      else if (e.key === 'Enter') { e.preventDefault(); _findReplaceOne(); }
      else if (e.key === 'Escape') { e.preventDefault(); _findClose(); }
    });
    bar.querySelector('#find-prev')?.addEventListener('click', () => _findMove(-1));
    bar.querySelector('#find-next')?.addEventListener('click', () => _findMove(1));
    bar.querySelector('#find-close')?.addEventListener('click', _findClose);
    bar.querySelector('#find-one')?.addEventListener('click', _findReplaceOne);
    bar.querySelector('#find-all')?.addEventListener('click', _findReplaceAll);
    bar.querySelector('#find-toggle')?.addEventListener('click', () => {
      bar!.classList.toggle('find-bar--replace');
      (bar!.querySelector('#find-toggle') as HTMLElement).textContent = bar!.classList.contains('find-bar--replace') ? '▾' : '▸';
    });
    bar.querySelector('#find-case')?.addEventListener('click', () => {
      _findCase = !_findCase;
      bar!.querySelector('#find-case')?.classList.toggle('find-btn--on', _findCase);
      _findRefresh(false);
    });
    // Keep the matches current while the preview is edited or redrawn.
    const preview = document.getElementById('preview');
    if (preview) {
      _findObserver = new MutationObserver(() => {
        if (_findMuting) return;
        if (_findTimer) clearTimeout(_findTimer);
        _findTimer = setTimeout(() => _findRefresh(true), 150);
      });
      _findObserver.observe(preview, { childList: true, subtree: true, characterData: true });
    }
  }
  bar.classList.toggle('find-bar--replace', withReplace || bar.classList.contains('find-bar--replace'));
  (bar.querySelector('#find-toggle') as HTMLElement).textContent = bar.classList.contains('find-bar--replace') ? '▾' : '▸';
  const inp = bar.querySelector('#find-input') as HTMLInputElement;
  if (seed && !seed.includes('\n')) inp.value = seed;
  _findRefresh(false);
  _findShowCurrent();
  const target = withReplace && inp.value ? bar.querySelector('#find-replace') as HTMLInputElement : inp;
  target.focus();
  target.select();
}

document.addEventListener('keydown', (e: KeyboardEvent) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.isComposing) return;
  const isF = e.key === 'f' || e.key === 'F' || e.code === 'KeyF';
  const isH = e.key === 'h' || e.key === 'H' || e.code === 'KeyH';
  if (!isF && !isH) return;
  const el = document.activeElement as HTMLElement | null;
  const memo = el?.classList.contains('comment-inline-input') ? el as HTMLTextAreaElement : null;
  // A memo being written keeps the keys (opening the bar would submit it).
  if (memo && memo.value.trim() !== '') return;
  e.preventDefault();
  e.stopImmediatePropagation();
  let seed = '';
  const sel = window.getSelection();
  const preview = document.getElementById('preview');
  if (_draftAnchorSpan) seed = (_draftAnchorSpan.textContent ?? '').trim();
  else if (sel && !sel.isCollapsed && preview && preview.contains(sel.anchorNode)) seed = sel.toString().trim();
  if (memo) memo.blur(); // the empty memo box closes itself
  _findOpen(isH, seed);
}, true);
