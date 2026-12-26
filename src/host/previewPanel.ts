import * as vscode from 'vscode';
import { memoWidth } from '../core/memoWidth.js';
import { paneClasses, WIDTH_KEY, savePane } from './wordPanel.js';
import * as path from 'path';
import * as fs from 'fs';
import MarkdownIt from 'markdown-it';
import footnote from 'markdown-it-footnote';
import hljs from 'highlight.js';
import { randomUUID } from 'crypto';

import type { Comment, CommentAnchor, Sidecar } from '../core/types.js';
import { createComment, deleteComment, updateComment } from '../core/comment.js';
import { relocateAnchor, approximateAnchor } from '../core/anchor.js';
import { tr } from '../core/l10n.js';
import { prepareWorkspace } from './gitignore.js';
import { readSidecar, writeSidecar, getSidecarPath } from '../core/sidecar.js';
import { findInStrippedSource } from '../core/stripMarkdown.js';
import { applyBlockEdits, rebaseBlockEdits, type BlockEdit } from '../core/blockEdit.js';
import { rebaseTextChange } from '../core/textHistory.js';
import { isMarpDeck, deckTheme, renderSlides } from '../core/slides.js';
import {
  reviewHunks, findChunk, chunkKey, acceptChunk, declineChunk, carryUserChange,
} from '../core/review.js';

// ── Module-level active file tracking ────────────────────────────────────────
// Exposed via getter for src/host/commands.ts (see Decision 9 in research.md).
let _activeFilePath: string | undefined;

export function getActiveFilePath(): string | undefined {
  return _activeFilePath;
}

// ── T010: renderMarkdown ──────────────────────────────────────────────────────

// html: true — tables rely on `<br>` for intra-cell line breaks; source is the user's own markdown.
// highlight — mirror VS Code's own preview: fenced blocks are highlighted with
// highlight.js and wrapped in the `<pre class="hljs"><code><div>…</div></code></pre>`
// structure the vscode-preview.css padding rules expect. The `language-<lang>`
// class on <code> is what the editor's HTML→markdown round-trip reads back to
// preserve the fence language, so it must survive even when highlighting is skipped.
const _md = new MarkdownIt({
  html: true,
  linkify: true,
  typographer: true,
  highlight: (str: string, lang: string): string => {
    const codeClass = lang ? ` class="language-${lang}"` : '';
    let body: string;
    if (lang && hljs.getLanguage(lang)) {
      try {
        body = hljs.highlight(str, { language: lang, ignoreIllegals: true }).value;
      } catch {
        body = _htmlEncode(str);
      }
    } else {
      body = _htmlEncode(str);
    }
    return `<pre class="hljs"><code${codeClass}><div>${body}</div></code></pre>`;
  },
});

// render footnotes, and tag block elements with their 0-based
// source line so the webview can open the source at the matching place.
_md.use(footnote);
_md.core.ruler.push('comment_source_line', (state) => {
  for (const token of state.tokens) {
    if (token.map && token.nesting >= 0 && token.type !== 'inline') {
      token.attrSet('data-line', String(token.map[0]));
      token.attrSet('data-line-end', String(token.map[1]));
      token.attrSet('data-row', String(token.map[0] + 1));
    }
  }
});
// Fenced code is rendered by the highlight callback, which drops token attributes.
const _origFence = _md.renderer.rules.fence;
_md.renderer.rules.fence = (tokens, idx, options, env, self) => {
  const out = _origFence ? _origFence(tokens, idx, options, env, self) : self.renderToken(tokens, idx, options);
  const map = tokens[idx].map;
  return map ? out.replace(/^<pre(?![^>]*data-line)/, `<pre data-line="${map[0]}" data-line-end="${map[1]}" data-row="${map[0] + 1}"`) : out;
};
// Keep the footnote label so an edited paragraph can be written back as [^label].
const _origFootnoteRef = _md.renderer.rules['footnote_ref'];
_md.renderer.rules['footnote_ref'] = (tokens, idx, options, env, self) => {
  const out = _origFootnoteRef ? _origFootnoteRef(tokens, idx, options, env, self) : '';
  const label = (tokens[idx].meta as { label?: string } | null)?.label;
  return label === undefined
    ? out
    : out.replace('<sup class="footnote-ref">', `<sup class="footnote-ref" data-fn-label="${_htmlEncode(label)}">`);
};

export function renderMarkdown(mdSource: string): string {
  return _md.render(mdSource);
}

// ── show local images ───────────────────────────────────────────
// The webview may only load resources from the extension folder, so images
// that sit next to the markdown file are embedded as data URIs.
const _IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
};
const _IMAGE_MAX_BYTES = 8 * 1024 * 1024;

export function inlineLocalImages(html: string, mdFilePath: string, keepName = false): string {
  const baseDir = path.dirname(mdFilePath);
  // Slides also carry images as `background-image:url(&quot;…&quot;)`.
  if (keepName) {
    html = html.replace(/(url\(&quot;)([^&]+)(&quot;\))/g, (whole, pre: string, src: string, post: string) => {
      const m = /src="(data:[^"]+)"/.exec(inlineLocalImages(`<img src="${src}">`, mdFilePath));
      return m ? pre + m[1] + post : whole;
    });
  }
  return html.replace(/(<img\b[^>]*?\bsrc=")([^"]+)(")/g, (whole, pre: string, src: string, post: string) => {
    if (/^(https?:|data:|vscode-|file:|\/\/)/i.test(src)) return whole;
    let rel = src.replace(/&amp;/g, '&').replace(/[?#].*$/, '');
    try { rel = decodeURIComponent(rel); } catch { /* keep as written */ }
    const abs = path.resolve(baseDir, rel);
    const mime = _IMAGE_MIME[path.extname(abs).toLowerCase()];
    if (!mime) return whole;
    try {
      if (fs.statSync(abs).size > _IMAGE_MAX_BYTES) return whole;
      // Themes may select images by file name (img[src*="portrait_"]).
      const name = keepName ? `;name=${encodeURIComponent(path.basename(abs))}` : '';
      return `${pre}data:${mime}${name};base64,${fs.readFileSync(abs).toString('base64')}${post} data-orig-src="${src}"`;
    } catch {
      return whole;
    }
  });
}

// ── T009: buildWebviewHtml ────────────────────────────────────────────────────

export function buildWebviewHtml(
  nonce: string,
  bodyHtml: string,
  webviewCssUri: vscode.Uri,
  vscodePreviewCssUri: vscode.Uri,
  webviewJsUri: vscode.Uri,
  themeClass: string,
  fontVars: string,
  width = '',
): string {
  // vscode-preview.css (typography) loads first; styles.css (layout/gutter/comments)
  // loads after so it wins any equal-specificity conflict. Font custom properties
  // are injected via a nonced <style> — an inline `style=` attribute would be
  // blocked by the `style-src 'nonce-…'` CSP.
  return `<!DOCTYPE html>
<html lang="${vscode.env.language}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}' https:; style-src-attr 'unsafe-inline'; font-src https: data:; img-src vscode-resource: https: data:;">
  <link rel="stylesheet" nonce="${nonce}" href="${vscodePreviewCssUri}">
  <link rel="stylesheet" nonce="${nonce}" href="${webviewCssUri}">
  <style nonce="${nonce}">:root { ${fontVars} }</style>
  <title>Markdown Preview</title>
</head>
<body class="${themeClass}"${width ? ` style="--memo-w: ${width}"` : ''}>
  <div id="canvas">
    <article id="preview" class="markdown-body">${bodyHtml}</article>
    <div id="gutter"></div>
  </div>
  <script nonce="${nonce}" src="${webviewJsUri}"></script>
</body>
</html>`;
}

/** Map the active VS Code color theme to the body class the preview CSS expects. */
function _themeClass(): string {
  switch (vscode.window.activeColorTheme.kind) {
    case vscode.ColorThemeKind.Light: return 'vscode-light';
    case vscode.ColorThemeKind.HighContrast: return 'vscode-high-contrast';
    case vscode.ColorThemeKind.HighContrastLight: return 'vscode-high-contrast vscode-light';
    default: return 'vscode-dark';
  }
}

/** Build the `--markdown-*` custom-property declarations from user settings. */
function _fontVars(): string {
  const config = vscode.workspace.getConfiguration('markdown.preview');
  const fontFamily = config.get<string>('fontFamily', '');
  const fontSize = config.get<number>('fontSize', 14);
  const lineHeight = config.get<number>('lineHeight', 1.6);
  return [
    fontFamily ? `--markdown-font-family: ${fontFamily};` : '',
    `--markdown-font-size: ${fontSize}px;`,
    `--markdown-line-height: ${lineHeight};`,
  ].filter(Boolean).join(' ');
}

// ── what the webview needs to know about a Marp deck ───────────

export interface SlideMark { id: string; line: number; col: number; text: string }
export interface DeckInfo { marp: boolean; slides: boolean; css?: string; marks?: SlideMark[] }

/** Places of the memos in the source; the webview marks them on the slides. */
export function slideMarks(source: string, comments: Comment[]): SlideMark[] {
  const out: SlideMark[] = [];
  for (const c of comments) {
    const at = relocateAnchor(source, c.anchor);
    if (at < 0) continue;
    const head = source.slice(0, at);
    out.push({ id: c.id, line: head.split('\n').length - 1, col: at - (head.lastIndexOf('\n') + 1), text: c.anchor.text });
  }
  return out;
}

// ── T019: injectHighlights ────────────────────────────────────────────────────

/**
 * Post-process rendered markdown HTML to wrap each comment's anchor text in a
 * `<mark class="comment-anchor" data-comment-id="…">` element. Walks
 * text nodes in the HTML string, skipping content inside tags, and replaces the N-th occurrence (N derived from the
 * source-file character offset returned by `relocateAnchor`).
 *
 * Re-run on every render pass.
 */
export function injectHighlights(
  html: string,
  comments: Comment[],
  source: string,
): string {
  if (comments.length === 0) return html;

  interface Injection {
    offset: number;
    n: number;
    encodedText: string;
    id: string;
  }

  const injections: Injection[] = [];

  for (const comment of comments) {
    const offset = relocateAnchor(source, comment.anchor);
    if (offset === -1) continue; // orphaned — no mark injected

    const text = comment.anchor.text;

    // Count occurrences of text in stripped source BEFORE `offset` → occurrence index N.
    // Uses findInStrippedSource so anchor.text (rendered, no inline markers) correctly
    // matches source spans that contain backticks, asterisks, etc.
    let n = 0;
    for (let sn = 0; ; sn++) {
      const hit = findInStrippedSource(source, text, sn);
      if (hit === null || hit.offset >= offset) break;
      n++;
    }

    injections.push({ offset, n, encodedText: _htmlEncode(text), id: comment.id });
  }

  if (injections.length === 0) return html;

  // Process from last source occurrence to first so that earlier N values are
  // not invalidated by marks already injected at higher positions.
  injections.sort((a, b) => b.offset - a.offset);

  let result = html;
  for (const inj of injections) {
    result = _replaceNthTextOccurrence(result, inj.encodedText, inj.n, inj.id);
  }
  return result;
}

// ── Inline-tag helpers for cross-tag text matching ───────────────────────────

/**
 * HTML elements that are transparent to text matching: text inside or around
 * them is considered a single logical run for highlight injection.
 */
const _INLINE_TAGS = new Set([
  'a', 'abbr', 'b', 'bdi', 'cite', 'code', 'data', 'del', 'dfn', 'em',
  'i', 'ins', 'kbd', 'mark', 'q', 's', 'samp', 'small', 'span', 'strong',
  'sub', 'sup', 'time', 'u', 'var', 'wbr',
]);

function _htmlTagName(tag: string): string {
  const m = tag.match(/^<\/?([a-zA-Z][a-zA-Z0-9]*)/);
  return m ? m[1].toLowerCase() : '';
}

/**
 * Walk `html` as a token stream (text nodes + tags), matching `encodedText`
 * with whitespace-insensitive semantics, and wrap the `n`-th (0-based)
 * occurrence in a `<mark>` element. Block-level tags (and `<br>`) inside the
 * match span close and reopen the mark so the resulting HTML stays valid.
 */
function _replaceNthTextOccurrence(
  html: string,
  encodedText: string,
  n: number,
  commentId: string,
): string {
  // ── 1. Tokenize ───────────────────────────────────────────────────────────
  interface TextToken { type: 'text'; raw: string }
  interface TagToken  { type: 'tag';  raw: string; name: string; isInline: boolean; isBr: boolean }
  type Token = TextToken | TagToken;

  const tokens: Token[] = [];
  let i = 0;
  while (i < html.length) {
    if (html[i] === '<') {
      const end = html.indexOf('>', i);
      if (end === -1) {
        tokens.push({ type: 'text', raw: html.slice(i) });
        break;
      }
      const raw = html.slice(i, end + 1);
      const name = _htmlTagName(raw);
      tokens.push({
        type: 'tag',
        raw,
        name,
        isInline: _INLINE_TAGS.has(name),
        isBr: name === 'br',
      });
      i = end + 1;
    } else {
      const end = html.indexOf('<', i);
      const endPos = end === -1 ? html.length : end;
      tokens.push({ type: 'text', raw: html.slice(i, endPos) });
      i = endPos;
    }
  }

  // ── 2. Build virtualText + posMap covering the full document ─────────────
  // charOffset = -1 marks a synthesized whitespace from a tag (not a real char).
  let virtualText = '';
  const posMap: Array<{ tokenIndex: number; charOffset: number }> = [];
  for (let ti = 0; ti < tokens.length; ti++) {
    const tok = tokens[ti];
    if (tok.type === 'text') {
      for (let ci = 0; ci < tok.raw.length; ci++) {
        posMap.push({ tokenIndex: ti, charOffset: ci });
        virtualText += tok.raw[ci];
      }
    } else if (tok.isInline) {
      // transparent — no char emitted
    } else {
      // block tag or <br> — emit a whitespace so adjacent text stays separable.
      posMap.push({ tokenIndex: ti, charOffset: -1 });
      virtualText += tok.isBr ? '\n' : ' ';
    }
  }

  // ── 3. Whitespace-insensitive match ──────────────────────────────────────
  const norm = _normalizeWhitespace(virtualText);
  const normEncoded = _normalizeWhitespace(encodedText).normalized;
  if (!normEncoded) return html;

  let count = 0;
  let from = 0;
  while (true) {
    const idx = norm.normalized.indexOf(normEncoded, from);
    if (idx === -1) return html;

    if (count === n) {
      const vStart = norm.map[idx];
      const vEnd = norm.map[idx + normEncoded.length - 1];

      // Shrink to the first/last real character (skip synthesized whitespace).
      let sIdx = vStart;
      while (sIdx <= vEnd && posMap[sIdx].charOffset === -1) sIdx++;
      let eIdx = vEnd;
      while (eIdx >= sIdx && posMap[eIdx].charOffset === -1) eIdx--;
      if (sIdx > eIdx) return html;

      const startMap = posMap[sIdx];
      const endMap = posMap[eIdx];
      const startTok = startMap.tokenIndex;
      const endTok = endMap.tokenIndex;
      const markOpen = `<mark class="comment-anchor" data-comment-id="${commentId}">`;
      const markClose = '</mark>';

      let out = '';
      let inMark = false;
      for (let t = 0; t < tokens.length; t++) {
        const tok = tokens[t];
        if (t < startTok || t > endTok) {
          out += tok.raw;
          continue;
        }
        if (tok.type === 'text') {
          const isFirst = t === startTok;
          const isLast = t === endTok;
          const fromCh = isFirst ? startMap.charOffset : 0;
          const toCh = isLast ? endMap.charOffset + 1 : tok.raw.length;
          if (isFirst && fromCh > 0) out += tok.raw.slice(0, fromCh);
          if (!inMark) { out += markOpen; inMark = true; }
          out += tok.raw.slice(fromCh, toCh);
          if (isLast) {
            out += markClose;
            inMark = false;
            if (toCh < tok.raw.length) out += tok.raw.slice(toCh);
          }
        } else if (tok.isInline || tok.isBr) {
          // Inline tags and <br> are phrasing content — safe inside <mark>.
          out += tok.raw;
        } else {
          // Block-level tag inside the match — close mark, emit, reopen on next text.
          if (inMark) { out += markClose; inMark = false; }
          out += tok.raw;
        }
      }
      if (inMark) out += markClose;
      return out;
    }
    count++;
    from = idx + 1;
  }
}

/**
 * Collapse whitespace runs to a single space, strip leading/trailing whitespace,
 * and return a map from normalized index to original index.
 */
function _normalizeWhitespace(s: string): { normalized: string; map: number[] } {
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

function _htmlEncode(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── Internal helpers ──────────────────────────────────────────────────────────

function _getNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let nonce = '';
  for (let i = 0; i < 32; i++) {
    nonce += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return nonce;
}

function _decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

// ── Pending anchor storage ────────────────────────────────────────────────────

interface PendingAnchor {
  id: string;
  anchor: CommentAnchor;
  rectTop: number;
}

// ── GutterComment (matches webview-messages.md contract) ─────────────────────

interface GutterComment {
  id: string;
  anchorPreview: string;
  body: string;
  createdAt: string;
  rectTop: number;
  isOrphaned: boolean;
  /** 0-based source line near a rewritten anchor, else -1. */
  approxLine: number;
}

// undo log entries. A memo entry keeps the whole sidecar; a text
// entry keeps the file before and after one save from the preview.
type LogEntry =
  | { kind: 'memo'; path: string; sidecar: Sidecar }
  | { kind: 'text'; path: string; before: string; after: string; decline?: boolean };
const LOG_MAX = 500;

// review of changes made to the file from outside (an agent).
// Per file: the text the user has accepted, and the file as last seen here.
// Whatever differs between the two is shown in the preview, word by word,
// until the user accepts or declines it.
// both maps are saved to workspace state (debounced) so the
// review survives a window reload.
let _store: vscode.Memento | undefined;
let _persistTimer: ReturnType<typeof setTimeout> | undefined;
const STORE_KEY = 'marginMemo.reviewBaselines.v1';
function _schedulePersist(): void {
  if (!_store || _persistTimer) return;
  _persistTimer = setTimeout(() => {
    _persistTimer = undefined;
    const out: Record<string, [string, string | null]> = {};
    for (const [k, v] of _accepted) out[k] = [v, _known.get(k) ?? null];
    void _store?.update(STORE_KEY, out);
  }, 500);
}
class _PMap extends Map<string, string> {
  override set(k: string, v: string): this { super.set(k, v); _schedulePersist(); return this; }
  override delete(k: string): boolean { const r = super.delete(k); _schedulePersist(); return r; }
}
const _accepted = new _PMap();
const _known = new _PMap();
function _restoreBaselines(store: vscode.Memento): void {
  if (_store) return;
  _store = store;
  const saved = store.get<Record<string, [string, string | null]>>(STORE_KEY) ?? {};
  for (const [k, [acc, known]] of Object.entries(saved)) {
    if (!fs.existsSync(k)) continue;
    if (!_accepted.has(k)) Map.prototype.set.call(_accepted, k, acc);
    if (known !== null && !_known.has(k)) Map.prototype.set.call(_known, k, known);
  }
}
/** Note the other markdown files beside `file` so later outside edits show. */
function _observeSiblings(file: string): void {
  if (!_reviewOn()) return;
  const dir = path.dirname(file);
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) {
    if (!n.toLowerCase().endsWith('.md')) continue;
    const p = path.join(dir, n);
    if (_known.has(_fk(p))) continue;
    try {
      if (!fs.statSync(p).isFile()) continue;
      _observe(p, fs.readFileSync(p, 'utf8'));
    } catch { /* unreadable: skip */ }
  }
}
const _willSave = new Map<string, string>();
const _fk = (p: string): string =>
  (process.platform === 'win32' ? path.normalize(p).toLowerCase() : path.normalize(p));
const _reviewOn = (): boolean =>
  vscode.workspace.getConfiguration('marginMemo').get<boolean>('reviewExternalChanges', true);

export interface ReviewItem { key: string; line: number; col: number; del: string; ins: string }

/** Note the file as read now; a change nobody here made stays for review. */
function _observe(file: string, source: string): void {
  const k = _fk(file);
  const known = _known.get(k);
  _known.set(k, source);
  if (!_reviewOn() || known === undefined || !_accepted.has(k)) { _accepted.set(k, source); return; }
  if (source === known) return;
  if (_willSave.get(k) === source) {
    // Saved from a text editor in this window: the user's own change.
    _willSave.delete(k);
    _userChange(file, known, source);
  }
}

/** The user changed the file: carry it into the accepted text. */
function _userChange(file: string, before: string, after: string): void {
  const k = _fk(file);
  _known.set(k, after);
  const base = _accepted.get(k);
  if (base === undefined || !_reviewOn() || base === before) { _accepted.set(k, after); return; }
  _accepted.set(k, carryUserChange(base, before, after));
}

function _reviewItems(file: string, source: string): ReviewItem[] {
  const base = _accepted.get(_fk(file));
  if (!_reviewOn() || base === undefined || base === source) return [];
  return reviewHunks(base, source).flatMap((h) =>
    h.chunks.map((c) => ({ key: chunkKey(h, c), line: c.line, col: c.col, del: c.del, ins: c.ins })));
}

export interface PendingReview { key: string; name: string; source: string; base: string; count: number }

/** File name with the case on disk (baseline keys are lower-cased on Windows). */
function _diskName(k: string): string {
  const low = path.basename(k);
  try {
    return fs.readdirSync(path.dirname(k)).find((n) => n.toLowerCase() === low.toLowerCase()) ?? low;
  } catch {
    return low;
  }
}

/** Read one file and count its changes left to review; undefined if none. */
function _pendingOf(file: string): PendingReview | undefined {
  let source: string;
  try { source = fs.readFileSync(file, 'utf8'); } catch { return undefined; }
  _observe(file, source);
  const count = _reviewItems(file, source).length;
  if (count === 0) return undefined;
  const key = _fk(file);
  return { key, name: _diskName(key), source, base: _accepted.get(key) ?? source, count };
}

/** Every known file with changes left to review, on screen or not. */
function _pendingFiles(): PendingReview[] {
  return [..._accepted.keys()]
    .map(_pendingOf)
    .filter((p): p is PendingReview => p !== undefined)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Accept what was counted in `p`. An outside edit made after that stays for
 * review; if the user's own edit was saved in between (it moves the accepted
 * text), the file as it stands after that save is accepted.
 */
function _acceptPending(p: PendingReview): void {
  const moved = _accepted.get(p.key) !== p.base;
  _accepted.set(p.key, moved ? _known.get(p.key) ?? p.source : p.source);
}

// ── Marp themes ─────────────────────────────────────────────────

const _themeCache = new Map<string, { mtimeMs: number; css: string }>();

function _readTheme(file: string): string | undefined {
  try {
    const { mtimeMs } = fs.statSync(file);
    const hit = _themeCache.get(file);
    if (hit && hit.mtimeMs === mtimeMs) return hit.css;
    const css = fs.readFileSync(file, 'utf8');
    _themeCache.set(file, { mtimeMs, css });
    return css;
  } catch {
    return undefined;
  }
}

/**
 * Theme CSS for a deck: the files in `markdown.marp.themes` (relative to the
 * workspace folder) and, if none of them is the deck's theme, `<theme>.css` or
 * `themes/<theme>.css` in a folder above the deck.
 */
function _marpThemes(file: string, source: string): string[] {
  const uri = vscode.Uri.file(file);
  const root = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath ?? path.dirname(file);
  const listed = vscode.workspace.getConfiguration('markdown.marp', uri).get<string[]>('themes', []);
  const css = (Array.isArray(listed) ? listed : [])
    .filter((t) => typeof t === 'string' && !/^[a-z][a-z+.-]+:\/\//i.test(t))
    .map((t) => _readTheme(path.resolve(root, t)))
    .filter((c): c is string => c !== undefined);
  const name = deckTheme(source);
  const has = (c: string): boolean => new RegExp(`@theme\\s+${name}(?![\\w-])`).test(c.slice(0, 4000));
  if (name && !['default', 'gaia', 'uncover'].includes(name) && !css.some(has)) {
    let dir = path.dirname(file);
    for (let i = 0; i < 6; i++) {
      const found = [path.join(dir, `${name}.css`), path.join(dir, 'themes', `${name}.css`)]
        .map(_readTheme).find((c) => c !== undefined && has(c));
      if (found !== undefined) { css.push(found); break; }
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  return css;
}

/** HTML in decks, as set for the Marp extension; undefined = Marp's safe list. */
function _marpHtml(file: string): boolean | undefined {
  const cfg = vscode.workspace.getConfiguration('markdown.marp', vscode.Uri.file(file));
  if (cfg.get<string>('html') === 'off') return false;
  const all = cfg.get<string>('html') === 'all' || cfg.get<boolean>('enableHtml') === true;
  return all && vscode.workspace.isTrusted ? true : undefined;
}

// ── T011: CommentPreviewPanel ─────────────────────────────────────────────────

export class CommentPreviewPanel {
  private static _instance: CommentPreviewPanel | undefined;

  private readonly _panel: vscode.WebviewPanel;
  private readonly _disposables: vscode.Disposable[] = [];
  private _fileWatcher: vscode.FileSystemWatcher | undefined;
  // stat polling, because the glob watcher misses external edits
  // on Windows paths and on cloud-synced drives.
  private _polledPaths: string[] = [];
  private _pollTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly _onPolledChange = (curr: fs.Stats, prev: fs.Stats): void => {
    if (curr.mtimeMs === prev.mtimeMs && curr.size === prev.size) return;
    if (this._pollTimer) clearTimeout(this._pollTimer);
    this._pollTimer = setTimeout(() => { void this._sendCurrentFile(); }, 200);
  };
  private _stopPolling(): void {
    for (const p of this._polledPaths) fs.unwatchFile(p, this._onPolledChange);
    this._polledPaths = [];
    if (this._pollTimer) { clearTimeout(this._pollTimer); this._pollTimer = undefined; }
  }
  private _context: vscode.ExtensionContext;
  private _pendingAnchor: PendingAnchor | undefined;
  // undo/redo logs per markdown file (kept when switching files).
  private _logs = new Map<string, { undo: LogEntry[]; redo: LogEntry[] }>();
  /** Source + sidecar last sent to the webview: skips re-renders of our own writes. */
  private _lastSentKey = '';
  /** draw Marp decks as slides (true) or as text to edit (false). */
  private _slideView = true;
  /** Slide CSS the webview already has: it is large and rarely changes. */
  private _slideCssSent = '';

  /** Module-level getter: exposes the active file path to src/host/commands.ts */
  static get activeFilePath(): string | undefined {
    return _activeFilePath;
  }

  /**
   * Re-render the currently loaded file (e.g. after all comments are deleted).
   * No-op if no panel is open or no file is loaded.
   */
  static async refresh(): Promise<void> {
    if (CommentPreviewPanel._instance) {
      await CommentPreviewPanel._instance._sendCurrentFile();
    }
  }

  /** show the review state again after accepting from a command. */
  private static _refreshReview(): void {
    const file = _activeFilePath;
    const panel = CommentPreviewPanel._instance;
    if (!file || !panel) return;
    let cur: string;
    try { cur = fs.readFileSync(file, 'utf8'); } catch { return; }
    void panel._panel.webview.postMessage({ type: 'review', markdown: cur, review: _reviewItems(file, cur) });
  }

  /** accept every outside change in one file. */
  static acceptAllInFile(context: vscode.ExtensionContext, file: string): void {
    _restoreBaselines(context.workspaceState);
    const p = _pendingOf(file);
    if (!p) {
      void vscode.window.showInformationMessage(tr(`${path.basename(file)}: no changes to review.`, `${path.basename(file)}: 검토할 변경이 없습니다.`));
      return;
    }
    _acceptPending(p);
    CommentPreviewPanel._refreshReview();
    void vscode.window.showInformationMessage(tr(`${p.name}: ${p.count} change(s) accepted.`, `${p.name}: 변경 ${p.count}곳을 수락했습니다.`));
  }

  /** accept every outside change in all files, after confirming. */
  static async acceptAllInAllFiles(context: vscode.ExtensionContext): Promise<void> {
    _restoreBaselines(context.workspaceState);
    const list = _pendingFiles();
    if (list.length === 0) {
      void vscode.window.showInformationMessage(tr('No file has changes to review.', '검토할 변경이 있는 파일이 없습니다.'));
      return;
    }
    const total = list.reduce((n, p) => n + p.count, 0);
    const shown = list.slice(0, 15).map((p) => tr(`${p.name}: ${p.count}`, `${p.name}: ${p.count}곳`));
    if (list.length > shown.length) shown.push(tr(`and ${list.length - shown.length} more files`, `외 ${list.length - shown.length}개 파일`));
    const yes = tr('Accept All', '모두 수락');
    const answer = await vscode.window.showWarningMessage(
      tr(`Accept all ${total} changes in ${list.length} files?`, `파일 ${list.length}개의 변경 ${total}곳을 모두 수락할까요?`),
      { modal: true, detail: tr(`${shown.join('\n')}\n\nThe files stay as they are; only the review marks are removed. This cannot be undone.`, `${shown.join('\n')}\n\n원고 파일은 그대로 두고 검토 표시만 지웁니다. 지운 표시는 되살릴 수 없습니다.`) },
      yes,
    );
    if (answer !== yes) return;
    for (const p of list) _acceptPending(p);
    CommentPreviewPanel._refreshReview();
    void vscode.window.showInformationMessage(tr(`Accepted ${total} changes in ${list.length} files.`, `파일 ${list.length}개의 변경 ${total}곳을 수락했습니다.`));
  }

  /**
   * Create or reveal the preview panel.
   * If filePath is provided the panel loads that file immediately.
   */
  static createOrShow(
    context: vscode.ExtensionContext, filePath?: string, toSide = false,
  ): void {
    // toSide opens next to the editor, like the built-in preview.
    const column = toSide ? vscode.ViewColumn.Beside : vscode.ViewColumn.One;

    if (CommentPreviewPanel._instance) {
      const panel = CommentPreviewPanel._instance._panel;
      panel.reveal(toSide ? (panel.viewColumn ?? column) : column, toSide);
      if (filePath) {
        CommentPreviewPanel._instance._loadFile(filePath);
      }
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'commentPreview',
      'Markdown Preview',
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.file(path.join(context.extensionPath, 'out', 'webview')),
        ],
      },
    );

    CommentPreviewPanel._instance = new CommentPreviewPanel(panel, context);

    if (filePath) {
      CommentPreviewPanel._instance._loadFile(filePath);
    }
  }

  /**
   * take over a panel that VS Code created for the
   * "Comment Preview" entry of the editor picker (custom editor).
   */
  static adopt(
    context: vscode.ExtensionContext, panel: vscode.WebviewPanel, filePath: string,
  ): void {
    const old = CommentPreviewPanel._instance;
    if (old) old._panel.dispose();
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.file(path.join(context.extensionPath, 'out', 'webview')),
      ],
    };
    CommentPreviewPanel._instance = new CommentPreviewPanel(panel, context);
    CommentPreviewPanel._instance._loadFile(filePath);
  }

  private constructor(panel: vscode.WebviewPanel, context: vscode.ExtensionContext) {
    this._panel = panel;
    this._context = context;
    _restoreBaselines(context.workspaceState);

    this._panel.onDidDispose(() => this._dispose(), null, this._disposables);

    this._panel.webview.onDidReceiveMessage(
      (msg: { type: string; [key: string]: unknown }) => {
        void this.handleMessage(msg);
      },
      null,
      this._disposables,
    );

    // Keep the preview's <body> theme class in sync with the active color theme.
    this._disposables.push(
      vscode.window.onDidChangeActiveColorTheme(() => {
        void this._panel.webview.postMessage({ type: 'setTheme', themeClass: _themeClass() });
      }),
    );

    // pass auto-save settings to the webview.
    this._disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('marginMemo')) this._postConfig();
        if (e.affectsConfiguration('marginMemo.reviewExternalChanges')) void this._sendCurrentFile(false);
      }),
    );

    // a save from a text editor in this window is the user's own
    // change, not one to review.
    this._disposables.push(
      vscode.workspace.onWillSaveTextDocument((e) => {
        if (e.document.uri.scheme === 'file') _willSave.set(_fk(e.document.uri.fsPath), e.document.getText());
      }),
      vscode.workspace.onDidSaveTextDocument((d) => {
        if (d.uri.scheme !== 'file') return;
        const k = _fk(d.uri.fsPath);
        if (!_willSave.has(k)) return;
        _willSave.delete(k);
        const before = _known.get(k);
        const text = d.getText();
        if (before !== undefined && before !== text) _userChange(d.uri.fsPath, before, text);
      }),
    );

    this._setWebviewContent();
  }

  private _postConfig(): void {
    const cfg = vscode.workspace.getConfiguration('marginMemo');
    void this._panel.webview.postMessage({
      type: 'config',
      autoSave: cfg.get<boolean>('autoSave', true),
      autoSaveDelay: Math.max(300, cfg.get<number>('autoSaveDelay', 1000)),
    });
  }

  private _log(file = _activeFilePath): { undo: LogEntry[]; redo: LogEntry[] } | undefined {
    if (!file) return undefined;
    let log = this._logs.get(file);
    if (!log) { log = { undo: [], redo: [] }; this._logs.set(file, log); }
    return log;
  }

  private _pushText(file: string, before: string, after: string, decline = false): void {
    const log = this._log(file);
    if (!log) return;
    log.undo.push({ kind: 'text', path: file, before, after, decline });
    if (log.undo.length > LOG_MAX) log.undo.shift();
    log.redo = [];
  }

  private _editorDirty(file: string): boolean {
    return vscode.workspace.textDocuments.some(
      (d) => d.uri.scheme === 'file' && d.uri.fsPath === file && d.isDirty,
    );
  }

  /**
   * undo or redo the latest logged change. A text change is
   * applied on top of the file as it is now, so later edits made elsewhere
   * (e.g. by an agent) stay; if the same place was changed again it refuses.
   */
  private async _step(dir: 'undo' | 'redo'): Promise<void> {
    const log = this._log();
    if (!log) return;
    const from = dir === 'undo' ? log.undo : log.redo;
    const to = dir === 'undo' ? log.redo : log.undo;
    const entry = from.pop();
    if (!entry) {
      void vscode.window.setStatusBarMessage(tr(dir === 'undo' ? 'Nothing to undo.' : 'Nothing to redo.', dir === 'undo' ? '되돌릴 수정이 없습니다.' : '다시 실행할 수정이 없습니다.'), 3000);
      return;
    }
    if (entry.kind === 'memo') {
      const current = await readSidecar(entry.path);
      to.push({ kind: 'memo', path: entry.path, sidecar: current });
      await writeSidecar(entry.path, entry.sidecar);
      await this._sendCurrentFile();
      return;
    }
    const name = path.basename(entry.path);
    if (this._editorDirty(entry.path)) {
      from.push(entry);
      void vscode.window.showWarningMessage(tr(`${name}: not ${dir === 'undo' ? 'undone' : 'redone'}, because the text editor has unsaved edits.`, `${name}: 텍스트 편집기에 저장하지 않은 수정이 있어 ${dir === 'undo' ? '되돌리지' : '다시 실행하지'} 않았습니다.`));
      return;
    }
    let current: string;
    try {
      current = fs.readFileSync(entry.path, 'utf8');
    } catch (err) {
      from.push(entry);
      void vscode.window.showErrorMessage(tr(`${name}: could not read the file. ${String(err)}`, `${name}: 원고 파일을 읽지 못했습니다. ${String(err)}`));
      return;
    }
    _observe(entry.path, current);
    const next = dir === 'undo'
      ? rebaseTextChange(entry.after, entry.before, current)
      : rebaseTextChange(entry.before, entry.after, current);
    if (next === null) {
      void vscode.window.showWarningMessage(
        tr(`${name}: not ${dir === 'undo' ? 'undone' : 'redone'}, because that part of the file has changed again since. The step was dropped.`, `${name}: ${dir === 'undo' ? '되돌리려는' : '다시 실행하려는'} 부분이 그 뒤에 원고 파일에서 또 바뀌어 ${dir === 'undo' ? '되돌리지' : '다시 실행하지'} 않았습니다. 이 기록은 목록에서 뺐습니다.`),
      );
      return;
    }
    to.push(entry);
    try {
      if (next !== current) {
        fs.writeFileSync(entry.path, next, 'utf8');
        // Undoing a decline brings the outside change back for review.
        if (entry.decline) _known.set(_fk(entry.path), next);
        else _userChange(entry.path, current, next);
      }
    } catch (err) {
      void vscode.window.showErrorMessage(tr(`${name}: could not save. ${String(err)}`, `${name}: 저장하지 못했습니다. ${String(err)}`));
      return;
    }
    await this._sendCurrentFile(true, dir);
  }

  /**
   * accept keeps the file and moves the change into the accepted
   * text; decline writes the accepted version of that change back to the file
   * (logged, so Ctrl+Z brings the change back for review).
   */
  private async _reviewAction(type: string, key: string): Promise<void> {
    const file = _activeFilePath;
    if (!file) return;
    const name = path.basename(file);
    let cur: string;
    try {
      cur = fs.readFileSync(file, 'utf8');
    } catch (err) {
      void vscode.window.showErrorMessage(tr(`${name}: could not read the file. ${String(err)}`, `${name}: 원고 파일을 읽지 못했습니다. ${String(err)}`));
      return;
    }
    _observe(file, cur);
    const k = _fk(file);
    let base = _accepted.get(k) ?? cur;
    const refresh = (): void => {
      void this._panel.webview.postMessage({ type: 'review', markdown: cur, review: _reviewItems(file, cur) });
    };
    if (type === 'reviewAccept' || type === 'reviewAcceptAll') {
      if (type === 'reviewAcceptAll') {
        base = cur;
      } else {
        const f = findChunk(reviewHunks(base, cur), key);
        if (f) base = acceptChunk(base, f.h, f.c);
      }
      _accepted.set(k, base);
      refresh();
      return;
    }
    if (this._editorDirty(file)) {
      void vscode.window.showWarningMessage(tr(`${name}: not declined, because the text editor has unsaved edits. Save or revert them there first.`, `${name}: 텍스트 편집기에 저장하지 않은 수정이 있어 거절하지 않았습니다. 편집기 쪽을 먼저 저장하거나 되돌려 주세요.`));
      refresh();
      return;
    }
    let next = cur;
    if (type === 'reviewDecline') {
      const f = findChunk(reviewHunks(base, cur), key);
      if (f) next = declineChunk(cur, f.h, f.c);
    } else {
      for (let i = 0; i < 10000; i++) {
        const hs = reviewHunks(base, next);
        if (hs.length === 0) break;
        const h = hs[hs.length - 1];
        const n2 = declineChunk(next, h, h.chunks[h.chunks.length - 1]);
        if (n2 === next) break;
        next = n2;
      }
    }
    if (next === cur) { refresh(); return; }
    try {
      fs.writeFileSync(file, next, 'utf8');
    } catch (err) {
      void vscode.window.showErrorMessage(tr(`${name}: could not save. ${String(err)}`, `${name}: 저장하지 못했습니다. ${String(err)}`));
      return;
    }
    _known.set(k, next);
    this._pushText(file, cur, next, true);
    await this._sendCurrentFile(false, 'review');
  }

  private _ownWritePending = false;
  private _ownWriteTimer: ReturnType<typeof setTimeout> | undefined;

  /** Dispatch messages received from the webview. */
  async handleMessage(msg: { type: string; [key: string]: unknown }): Promise<void> {
    switch (msg.type) {
      case 'ready':
        this._slideCssSent = '';
        this._postConfig();
        if (_activeFilePath) {
          await this._sendCurrentFile(true, 'ready');
        }
        break;

      // ── T021: textSelected ───────────────────────────────────────────────
      case 'textSelected': {
        const rawText = String(msg['selectedText'] ?? '');
        const selectedText = _decodeHtmlEntities(rawText.trim());
        const occurrenceIndex = Number(msg['occurrenceIndex'] ?? 0);
        // on slides the occurrence is counted from a source line.
        const fromLine = Number(msg['fromLine'] ?? -1);
        const rectTop = Number(msg['rectTop'] ?? 0);
        const rectLeft = Number(msg['rectLeft'] ?? 0);

        if (!selectedText || !_activeFilePath) {
          void this._panel.webview.postMessage({ type: 'anchorFailed' });
          break;
        }

        let source = '';
        try {
          source = fs.readFileSync(_activeFilePath, 'utf8');
        } catch (err) {
          void this._panel.webview.postMessage({ type: 'anchorFailed' });
          break;
        }

        const fullSource = source;
        const cut = fromLine > 0 ? _lineOffset(source, fromLine) : 0;
        source = source.slice(cut);

        let sourceOffset = _findNthOccurrence(source, selectedText, occurrenceIndex);
        let sourceSpanLen = selectedText.length;
        // Log full text + char codes of first 8 chars to spot Unicode (typographer chars etc.)
        const charCodes = Array.from(selectedText.slice(0, 8)).map(c => `U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`);

        if (sourceOffset === -1) {
          // Fallback 1: strip inline markdown markers + normalize whitespace (handles soft line-breaks).
          const fuzzy = findInStrippedSource(source, selectedText, occurrenceIndex);
          if (fuzzy !== null) {
            sourceOffset = fuzzy.offset;
            sourceSpanLen = fuzzy.sourceText.length;
          }
        }

        if (sourceOffset === -1) {
          // Fallback 2: reverse markdown-it typographer transformations (' ' → ', — → ---, etc.)
          // then retry both literal and fuzzy searches.
          const reversedText = _reverseTypographer(selectedText);
          if (reversedText !== selectedText) {
            sourceOffset = _findNthOccurrence(source, reversedText, occurrenceIndex);
            if (sourceOffset !== -1) sourceSpanLen = reversedText.length;

            if (sourceOffset === -1) {
              const fuzzy2 = findInStrippedSource(source, reversedText, occurrenceIndex);
              if (fuzzy2 !== null) {
                sourceOffset = fuzzy2.offset;
                sourceSpanLen = fuzzy2.sourceText.length;
              }
            }
          }
        }

        if (sourceOffset === -1) {
          void this._panel.webview.postMessage({ type: 'anchorFailed' });
          break;
        }

        source = fullSource;
        sourceOffset += cut;

        // Always store selectedText (rendered form) as anchor.text so HTML injection can
        // find the text in the rendered output (which also has typographer chars).
        const contextBefore = source.slice(Math.max(0, sourceOffset - 40), sourceOffset);
        const contextAfter = source.slice(
          sourceOffset + sourceSpanLen,
          sourceOffset + sourceSpanLen + 40,
        );

        const pendingId = randomUUID();
        this._pendingAnchor = {
          id: pendingId,
          anchor: { text: selectedText, sourceOffset, contextBefore, contextAfter },
          rectTop,
        };

        void this._panel.webview.postMessage({
          type: 'showCommentForm',
          pendingAnchorId: pendingId,
          rectTop,
          rectLeft,
          anchorPreview: selectedText.slice(0, 60),
        });
        break;
      }

      // ── T023: submitComment ──────────────────────────────────────────────
      case 'submitComment': {
        const body = String(msg['body'] ?? '').trim();
        const pendingAnchorId = String(msg['pendingAnchorId'] ?? '');

        if (
          !body ||
          !this._pendingAnchor ||
          this._pendingAnchor.id !== pendingAnchorId ||
          !_activeFilePath
        ) {
          break;
        }

        const comment = createComment(this._pendingAnchor.anchor, body);
        this._pendingAnchor = undefined;

        const sidecarPath = getSidecarPath(_activeFilePath);
        const sidecar = await readSidecar(sidecarPath);
        this._pushUndo(sidecarPath, sidecar);
        const updated = { ...sidecar, comments: [...sidecar.comments, comment] };
        await prepareWorkspace(sidecarPath);
        await writeSidecar(sidecarPath, updated);

        await this._sendCurrentFile();
        break;
      }

      // ── T023: cancelComment ──────────────────────────────────────────────
      case 'pane':
        await savePane(this._context, msg);
        break;

      case 'copyMemos':
        if (_activeFilePath) await vscode.commands.executeCommand('marginMemo.copyFileComments', { resourceUri: vscode.Uri.file(_activeFilePath) });
        break;

      case 'copyText': {
        const text = String(msg['text'] ?? '');
        if (text) {
          await vscode.env.clipboard.writeText(text);
          vscode.window.setStatusBarMessage(tr('Selected text copied', '선택한 글을 복사했습니다'), 2000);
        }
        break;
      }

      case 'cancelComment': {
        const pendingAnchorId = String(msg['pendingAnchorId'] ?? '');
        if (this._pendingAnchor?.id === pendingAnchorId) {
          this._pendingAnchor = undefined;
        }
        break;
      }

      // ── updateComment ────────────────────────────────────────────────────
      case 'updateComment': {
        const commentId = String(msg['commentId'] ?? '');
        const body = String(msg['body'] ?? '').trim();
        if (!commentId || !body || !_activeFilePath) break;

        const sidecarPath = getSidecarPath(_activeFilePath);
        const sidecar = await readSidecar(sidecarPath);
        this._pushUndo(sidecarPath, sidecar);
        const updated = updateComment(sidecar, commentId, body);
        await writeSidecar(sidecarPath, updated);

        await this._sendCurrentFile();
        break;
      }

      // ── T024: deleteComment ──────────────────────────────────────────────
      case 'deleteComment': {
        const commentId = String(msg['commentId'] ?? '');
        if (!commentId || !_activeFilePath) break;

        const sidecarPath = getSidecarPath(_activeFilePath);
        const sidecar = await readSidecar(sidecarPath);
        this._pushUndo(sidecarPath, sidecar);
        const updated = deleteComment(sidecar, commentId);
        await writeSidecar(sidecarPath, updated);

        await this._sendCurrentFile();
        break;
      }

      // ── undo / redo comment operations ───────────────────────────────────
      // one log per file for both memo changes and text saves.
      case 'undo':
      case 'redo':
        await this._step(msg.type);
        break;

      // ── save preview edits (changed blocks only) ────────────
      // Auto-save sends this about a second after typing stops; Ctrl+S sends
      // it with manual=true. Every successful save is logged for undo.
      case 'saveBlocks': {
        if (!_activeFilePath) break;
        const target = _activeFilePath;
        const name = path.basename(target);
        const edits = (Array.isArray(msg['edits']) ? msg['edits'] : []) as BlockEdit[];
        const baseMarkdown = String(msg['baseMarkdown'] ?? '');
        const manual = msg['manual'] === true;
        const seq = Number(msg['seq'] ?? 0);
        const then = msg['then'] === 'undo' || msg['then'] === 'redo' ? (msg['then'] as 'undo' | 'redo') : undefined;
        const toggle = msg['then'] === 'toggleSlides';
        const reply = (r: Record<string, unknown>): void => {
          void this._panel.webview.postMessage({ type: 'saveResult', seq, ...r });
        };
        if (edits.length === 0) {
          reply({ ok: true, unchanged: true });
          if (then) await this._step(then);
          if (toggle) await this._toggleSlides();
          break;
        }
        if (this._editorDirty(target)) {
          const text = tr(`${name}: edits in the preview were not saved, because the text editor has unsaved edits. Save or revert them there first.`, `${name}: 텍스트 편집기에 저장하지 않은 수정이 있어 미리보기 수정을 저장하지 않았습니다. 편집기 쪽을 먼저 저장하거나 되돌려 주세요.`);
          if (manual) void vscode.window.showWarningMessage(text);
          else void vscode.window.setStatusBarMessage(text, 6000);
          reply({ ok: false, blocked: 'editor' });
          break;
        }
        let current = '';
        try {
          current = fs.readFileSync(target, 'utf8');
        } catch (err) {
          reply({ ok: false, blocked: 'read' });
          void vscode.window.showErrorMessage(tr(`${name}: could not read the file. ${String(err)}`, `${name}: 원고 파일을 읽지 못했습니다. ${String(err)}`));
          break;
        }
        _observe(target, current);
        let toApply = edits;
        if (current !== baseMarkdown) {
          // The file changed elsewhere (an agent, another editor). Save anyway
          // when every edited block is still unchanged in the file; stop only
          // on a real conflict.
          const moved = rebaseBlockEdits(baseMarkdown, current, edits);
          if (!moved) {
            reply({ ok: false, conflict: true });
            const discard = tr('Discard Preview Edits', '미리보기 수정 버리기');
            const answer = await vscode.window.showWarningMessage(
              tr(`${name}: not saved, and auto-save stopped, because a paragraph you edited in the preview also changed in the file. Your edits are still on screen. Copy what you need, discard them, and edit again.`, `${name}: 미리보기에서 고친 문단이 그사이 원고 파일에서도 바뀌어 저장하지 않았고, 자동 저장을 멈췄습니다. 미리보기에서 고친 내용은 아직 화면에 남아 있습니다. 필요한 부분을 복사해 둔 뒤 버리고 다시 고쳐 주세요.`),
              discard,
            );
            if (answer === discard) await this._sendCurrentFile(true, 'discard');
            break;
          }
          toApply = moved;
          void vscode.window.setStatusBarMessage(tr(`${name}: your edits were merged into the changed file and saved.`, `${name}: 바깥에서 바뀐 원고에 미리보기 수정을 합쳐 저장했습니다.`), 6000);
        }
        let next = current;
        try {
          next = applyBlockEdits(current, toApply);
          if (next !== current) fs.writeFileSync(target, next, 'utf8');
        } catch (err) {
          reply({ ok: false, blocked: 'write' });
          void vscode.window.showErrorMessage(tr(`${name}: could not save. ${String(err)}`, `${name}: 저장하지 못했습니다. ${String(err)}`));
          break;
        }
        if (next !== current) {
          this._pushText(target, current, next);
          _userChange(target, current, next);
        }
        reply({ ok: true });
        await this._sendCurrentFile(true, 'save', seq);
        if (then) await this._step(then);
        if (toggle) await this._toggleSlides();
        break;
      }

      // ── accept or decline outside changes ─────────────────
      case 'reviewAccept':
      case 'reviewDecline':
      case 'reviewAcceptAll':
      case 'reviewDeclineAll':
        await this._reviewAction(msg.type, String(msg['key'] ?? ''));
        break;

      case 'reviewAcceptAllFiles':
        await CommentPreviewPanel.acceptAllInAllFiles(this._context);
        break;

      case 'toggleSlides':
        await this._toggleSlides();
        break;

      // ── drop preview edits and render the file again ───────
      case 'reload':
        await this._sendCurrentFile(true, 'discard');
        break;

      // ── auto-save on/off from the preview toolbar ──────────
      case 'setAutoSave':
        await vscode.workspace.getConfiguration('marginMemo')
          .update('autoSave', msg['value'] === true, vscode.ConfigurationTarget.Global);
        break;

      case 'notify':
        void vscode.window.showWarningMessage(String(msg['message'] ?? ''));
        break;

      // ── open the markdown source in a text editor ───────────
      case 'openSource': {
        if (!_activeFilePath) break;
        const target = _activeFilePath;
        const line = Number(msg['line'] ?? -1);
        const shown = vscode.window.visibleTextEditors.find(
          (e) => e.document.uri.scheme === 'file' && e.document.uri.fsPath === target,
        );
        const viewColumn = shown?.viewColumn
          ?? ((this._panel.viewColumn ?? 1) > 1 ? vscode.ViewColumn.One : vscode.ViewColumn.Beside);
        const options: vscode.TextDocumentShowOptions = { viewColumn, preview: false };
        if (Number.isInteger(line) && line >= 0) {
          options.selection = new vscode.Range(line, 0, line, 0);
        }
        try {
          await vscode.window.showTextDocument(vscode.Uri.file(target), options);
        } catch (err) {
          void vscode.window.showErrorMessage(`Comment: could not open ${path.basename(target)}: ${String(err)}`);
        }
        break;
      }

      // ── saveFile (debounced auto-save from the always-editable preview) ──
      case 'saveFile': {
        const markdown = String(msg['markdown'] ?? '');
        const filePath = String(msg['filePath'] ?? '');
        if (!markdown || !filePath) break;
        // the preview never writes to the markdown file.
        if (markdown) break;
        try {
          this._ownWritePending = true;
          fs.writeFileSync(filePath, markdown, 'utf8');
          // Keep suppressing the file-watcher re-render until 600ms after the
          // LAST write, so a burst of auto-saves never resets the caret mid-edit.
          if (this._ownWriteTimer) clearTimeout(this._ownWriteTimer);
          this._ownWriteTimer = setTimeout(() => { this._ownWritePending = false; }, 600);
        } catch (err) {
          this._ownWritePending = false;
          console.error('[margin-memo] saveFile write error', err);
        }
        // Intentionally NOT re-rendering: the user is still editing the live DOM,
        // and replacing innerHTML would reset their caret and selection.
        break;
      }
    }
  }

  /**
   * Send rendered markdown HTML + raw markdown source + file path to the webview.
   * Re-used on every render (file open, file change, comment add/delete, editor save).
   */
  sendSetFileContent(
    html: string, markdown: string, filePath: string, force = false, reason = '', seq = 0,
    review: ReviewItem[] = [],
    deck: DeckInfo = { marp: false, slides: false },
  ): void {
    void this._panel.webview.postMessage({ type: 'setFileContent', html, markdown, filePath, force, reason, seq, deck, review });
  }

  // ── Private methods ─────────────────────────────────────────────────────────

  private _pushUndo(sidecarPath: string, sidecar: Sidecar): void {
    const log = this._log();
    if (!log) return;
    log.undo.push({ kind: 'memo', path: sidecarPath, sidecar });
    if (log.undo.length > LOG_MAX) log.undo.shift();
    log.redo = [];
  }

  private _loadFile(filePath: string): void {
    _activeFilePath = filePath;
    _observeSiblings(filePath);
    this._lastSentKey = '';
    this._panel.title = path.basename(filePath);

    // Replace any existing watcher for the previous file
    if (this._fileWatcher) {
      this._fileWatcher.dispose();
    }

    // FileSystemWatcher: re-render within 3 seconds of file change (FR-004)
    this._fileWatcher = vscode.workspace.createFileSystemWatcher(filePath);
    this._fileWatcher.onDidChange(() => {
      if (this._ownWritePending) return; // skip re-render triggered by our own editor save
      void this._sendCurrentFile();
    });
    this._disposables.push(this._fileWatcher);

    this._stopPolling();
    this._polledPaths = [filePath, getSidecarPath(filePath)];
    for (const p of this._polledPaths) {
      fs.watchFile(p, { interval: 1000 }, this._onPolledChange);
    }

    void this._sendCurrentFile();
  }

  private async _toggleSlides(): Promise<void> {
    this._slideView = !this._slideView;
    await this._sendCurrentFile(true, 'view');
  }

  /** the deck as slides, or null to show the file as text. */
  private _slides(file: string, source: string): { html: string; css: string } | null {
    if (!this._slideView || !isMarpDeck(source)) return null;
    try {
      return renderSlides(source, _marpThemes(file, source), _marpHtml(file));
    } catch (err) {
      void vscode.window.setStatusBarMessage(tr(`The slides could not be drawn, so the text is shown. ${String(err)}`, `슬라이드를 그리지 못해 글로 보여 줍니다. ${String(err)}`), 8000);
      return null;
    }
  }

  private _setWebviewContent(): void {
    const webview = this._panel.webview;
    const nonce = _getNonce();

    const cssUri = webview.asWebviewUri(
      vscode.Uri.file(
        path.join(this._context.extensionPath, 'out', 'webview', 'styles.css'),
      ),
    );
    const vscodePreviewCssUri = webview.asWebviewUri(
      vscode.Uri.file(
        path.join(this._context.extensionPath, 'out', 'webview', 'vscode-preview.css'),
      ),
    );
    const jsUri = webview.asWebviewUri(
      vscode.Uri.file(
        path.join(this._context.extensionPath, 'out', 'webview', 'main.js'),
      ),
    );

    webview.html = buildWebviewHtml(
      nonce, '', cssUri, vscodePreviewCssUri, jsUri,
      `${_themeClass()} ${paneClasses(this._context)}`, _fontVars(), memoWidth(this._context.globalState.get(WIDTH_KEY)),
    );
  }

  private async _sendCurrentFile(force = false, reason = '', seq = 0): Promise<void> {
    if (!_activeFilePath) return;

    let source = '';
    try {
      source = fs.readFileSync(_activeFilePath, 'utf8');
    } catch {
      return;
    }
    _observe(_activeFilePath, source);

    const sidecarPath = getSidecarPath(_activeFilePath);
    const sidecar = await readSidecar(sidecarPath);

    // the watcher and the poller both fire after our own writes;
    // send each state of the file only once unless asked to.
    const key = source + '\u0000' + JSON.stringify(sidecar);
    if (!force && key === this._lastSentKey) return;
    this._lastSentKey = key;

    const slides = this._slides(_activeFilePath, source);
    const html = slides
      ? inlineLocalImages(slides.html, _activeFilePath, true)
      : inlineLocalImages(
        injectHighlights(renderMarkdown(source), sidecar.comments, source), _activeFilePath,
      );
    const deck: DeckInfo = { marp: isMarpDeck(source), slides: slides !== null };
    if (slides) {
      if (slides.css !== this._slideCssSent) { deck.css = slides.css; this._slideCssSent = slides.css; }
      deck.marks = slideMarks(source, sidecar.comments);
    }

    this.sendSetFileContent(html, source, _activeFilePath, force, reason, seq, _reviewItems(_activeFilePath, source), deck);

    // Build GutterComment list for webview positioning
    const gutterComments: GutterComment[] = sidecar.comments.map((comment) => {
      const offset = relocateAnchor(source, comment.anchor);
      const isOrphaned = offset === -1;
      const approx = isOrphaned ? approximateAnchor(source, comment.anchor) : -1;
      return {
        approxLine: approx < 0 ? -1 : source.slice(0, approx).split('\n').length - 1,
        id: comment.id,
        anchorPreview: comment.anchor.text.slice(0, 60),
        body: comment.body,
        createdAt: comment.createdAt,
        // Webview queries the live DOM for actual Y position; -1 signals orphaned
        rectTop: isOrphaned ? -1 : 0,
        isOrphaned,
      };
    });

    void this._panel.webview.postMessage({ type: 'renderComments', comments: gutterComments });
  }

  private _dispose(): void {
    // a replaced panel must not clear its successor's state.
    if (CommentPreviewPanel._instance === this) {
      CommentPreviewPanel._instance = undefined;
      _activeFilePath = undefined;
    }
    this._stopPolling();

    this._panel.dispose();

    while (this._disposables.length) {
      const d = this._disposables.pop();
      if (d) {
        d.dispose();
      }
    }
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Return the character offset of the `n`-th (0-based) occurrence of `text` in
 * `source`, or -1 if fewer than `n + 1` occurrences exist.
 */
/**
 * Reverse markdown-it typographer transformations so that rendered Unicode
 * characters (curly quotes, em/en dashes, ellipsis) can be matched back to
 * their ASCII source equivalents.
 */
function _reverseTypographer(text: string): string {
  return text
    .replace(/\u2018|\u2019/g, "'") // ' ' → straight apostrophe
    .replace(/\u201C|\u201D/g, '"') // " " → straight double quote
    .replace(/\u2014/g, '---') // — (em dash) → triple hyphen (markdown-it default)
    .replace(/\u2013/g, '--') // – (en dash) → double hyphen
    .replace(/\u2026/g, '...'); // … → three dots
}

/** Offset of the first character of 0-based line `line`. */
function _lineOffset(source: string, line: number): number {
  let at = 0;
  for (let i = 0; i < line; i++) {
    const nl = source.indexOf('\n', at);
    if (nl < 0) return source.length;
    at = nl + 1;
  }
  return at;
}

function _findNthOccurrence(source: string, text: string, n: number): number {
  let count = 0;
  let from = 0;
  while (true) {
    const idx = source.indexOf(text, from);
    if (idx === -1) return -1;
    if (count === n) return idx;
    count++;
    from = idx + 1;
  }
}


// exposed for the harness tests only.
export const __reviewTest = { observe: _observe, observeSiblings: _observeSiblings, items: _reviewItems, restore: _restoreBaselines, userChange: _userChange, Panel: CommentPreviewPanel };
