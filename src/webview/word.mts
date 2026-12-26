// src/webview/word.mts — webview of a PDF file or a Word document (see src/host/wordPanel.ts).
// The pages of a Word document are a PDF made by Word. PDF.js draws them. Memos are placed by text, not
// by position, so they stay with their passage when the document is laid out anew.

import './pdfGlobal.mjs';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { EventBus, PDFFindController, PDFLinkService, PDFViewer } from 'pdfjs-dist/legacy/web/pdf_viewer.mjs';
import { setLanguage, tr } from '../core/l10n.js';
import { WordText, type Found as Place_ } from '../core/wordText.js';
import { markMargins, paragraphs, wordsOf, type PlacedRun } from '../core/paragraphs.js';
import { memoListHead } from './memoList.js';
import { memoPane } from './memoPane.js';
import { closeMenu, fitBar, group, iconButton, menuButton, watchMenus } from './toolbar.js';
import { tocPane } from './toc.js';
import type { Comment, CommentAnchor } from '../core/types.js';

declare function acquireVsCodeApi(): { postMessage(m: unknown): void; };
const vscode = acquireVsCodeApi();
setLanguage(document.documentElement.lang);
const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

const kind = document.body.dataset['kind'];
const isPdf = kind === 'pdf';
const isHwp = kind === 'hwp';

// ── Toolbar ───────────────────────────────────────────────────────────────────

const bar = $('word-bar');
bar.setAttribute('aria-label', tr('Preview tools', '미리보기 도구'));
{
  const side = (cls: string, ...kids: HTMLElement[]): HTMLElement => {
    const d = document.createElement('div');
    d.className = `tb-side ${cls}`;
    d.append(...kids);
    return d;
  };
  const pageBox = document.createElement('label');
  pageBox.className = 'w-pagebox';
  pageBox.innerHTML = `<input id="w-page" inputmode="numeric" value="1" aria-label="${tr('Page', '쪽')}"><span>/ <span id="w-pages">–</span></span>`;
  const state = document.createElement('span');
  state.id = 'w-state';
  state.setAttribute('role', 'status');
  bar.append(
    side('tb-left',
      group('tb-toc', tr('Contents', '목차'), iconButton('w-toc', 'toc', tr('Table of contents', '목차'), () => toc.toggle())),
      group('', tr('Page', '쪽'), pageBox),
      group('', tr('View', '보기'),
        iconButton('w-out', 'minus', tr('Zoom out (Ctrl+-)', '축소 (Ctrl+-)'), () => zoom(-1)),
        menuButton('w-fit', '', tr('Zoom and page layout', '배율과 쪽 배치'), '100%', () => [
          { action: 'width', label: tr('Fit width', '너비에 맞춤'), hint: 'Ctrl+0', checked: fit === 'width', run: () => refit() },
          { action: 'page', label: tr('Whole page', '쪽 맞춤'), checked: fit === 'page', run: () => refit('page') },
          { action: 'full', label: '100%', checked: !fit && Math.round(lastScale * 100) === 100, run: () => setScale(1) },
          'separator',
          { action: 'two', label: tr('Two pages', '두 쪽 보기'), checked: two, run: toggleTwo },
        ]),
        iconButton('w-in', 'insert', tr('Zoom in (Ctrl++)', '확대 (Ctrl++)'), () => zoom(1))),
      state),
    side('tb-right', group('', tr('Document', '문서'),
      iconButton('w-search', 'find', tr('Find (Ctrl+F)', '찾기 (Ctrl+F)'), () => openFind()),
      iconButton('memo-list-btn', 'memos', tr('List of memos', '메모 목록'), () => toggleList(), '0'),
      iconButton('memo-pane-btn', 'pane', '', () => pane.toggle()),
      menuButton('w-file', 'file', tr('Save as PDF, open in another program', 'PDF로 저장, 다른 프로그램으로 열기'), tr('File', '파일'), () => [
        ...(isPdf ? [] : [{ action: 'savePdf', label: tr('Save as PDF…', 'PDF로 저장…'), run: () => vscode.postMessage({ type: 'savePdf' }) }, 'separator' as const]),
        { action: 'openWord', label: isPdf ? tr('Open in the PDF program', '기본 PDF 앱으로 열기') : isHwp ? tr('Open in Hwp', '한글로 열기') : tr('Open in Word', 'Word로 열기'), run: () => vscode.postMessage({ type: 'openWord' }) },
        { action: 'openOther', label: tr('Open with another viewer…', '다른 뷰어로 열기…'), run: () => vscode.postMessage({ type: 'openOther' }) },
      ]))));
  // The same find box as in the Markdown preview.
  const find = document.createElement('div');
  find.id = 'find-bar';
  find.hidden = true;
  find.innerHTML = `<div class="find-row"><input id="w-find" type="text" placeholder="${tr('Find', '찾기')}" aria-label="${tr('Find', '찾기')}" spellcheck="false"><span id="w-hits"></span>`
    + `<button id="w-prev" class="find-btn" title="${tr('Previous (Shift+Enter)', '이전 (Shift+Enter)')}">↑</button><button id="w-next" class="find-btn" title="${tr('Next (Enter)', '다음 (Enter)')}">↓</button>`
    + `<button id="w-close" class="find-btn" title="${tr('Close (Esc)', '닫기 (Esc)')}">×</button></div>`;
  document.body.append(find);
  watchMenus();
}
const refitBar = (): void => fitBar(bar, 3);
new ResizeObserver(() => { closeMenu(); refitBar(); }).observe(bar);
const setLabel = (id: string, text: string): void => { ($(id).querySelector('.tb-label') as HTMLElement).textContent = text; refitBar(); };

// ── PDF.js ────────────────────────────────────────────────────────────────────

const container = $<HTMLDivElement>('container');
const viewerEl = $<HTMLDivElement>('viewer');
const gutter = $('gutter');
const bus = new EventBus();
const links = new PDFLinkService({ eventBus: bus });
const finder = new PDFFindController({ eventBus: bus, linkService: links });
const viewer = new PDFViewer({ annotationMode: pdfjsLib.AnnotationMode.ENABLE_STORAGE, container, viewer: viewerEl, eventBus: bus, linkService: links, findController: finder });
links.setViewer(viewer);

// PDFViewer draws one page ahead. Draw a few more, so that scrolling does not meet empty pages;
// it keeps ten drawn pages, so these stay well below that.
interface Drawn { id: number; view: { renderingState: number } }
interface Visible { first?: Drawn; last?: Drawn; views: Drawn[] }
const FINISHED = 3;
const inner = viewer as unknown as {
  _pages: Array<Drawn['view']>;
  _getVisiblePages(): Visible;
  renderingQueue: { getHighestPriority(visible: Visible, ...rest: unknown[]): unknown };
};
{
  const queue = inner.renderingQueue;
  const next = queue.getHighestPriority.bind(queue);
  queue.getHighestPriority = (visible, ...rest) => {
    const first = next(visible, ...rest);
    // The text of the whole document comes before these.
    if (first || !doc?.ready || !visible.first || !visible.last) return first;
    const { first: { id: top }, last: { id: end } } = visible;
    for (const n of [end + 1, end + 2, end + 3, top - 1]) {
      const v = inner._pages[n - 1];
      if (v && v.renderingState !== FINISHED) return v;
    }
    return null;
  };
}
/** Until the pages in the window are drawn: the text of the others can wait. */
async function drawn(): Promise<void> {
  for (let i = 0; i < 60 && !document.hidden && inner._getVisiblePages().views.some((v) => v.view.renderingState !== FINISHED); i++) await new Promise((r) => setTimeout(r, 25));
}

type Run = PlacedRun;
interface Head { page: number; y: number; title: string; depth: number }
interface Loaded { pdf: pdfjsLib.PDFDocumentProxy; pages: Run[][]; text: WordText; heads: Head[]; /** page numbers of the file's own */ labels: string[] | null; /** the text has been read */ ready: boolean; /** runs followed by white space, for pages that text was selected on */ gaps: Map<number, Set<number>>; words?: Set<string> }

let doc: Loaded | null = null;
/** What the zoom follows: the width of the window, a whole page in it, or nothing. */
let fit: 'width' | 'page' | '' = 'width';
let two = false;
let lastScale = 1;
/** A place in the document that holds for every zoom: a page and a share of its height. */
interface Place { page: number; part: number }
let keep: Place = { page: 0, part: 0 };
/** How the file was left the last time; the host keeps it. */
function restoreView(v: { page?: number; part?: number; fit?: string; scale?: number; two?: boolean } | undefined): void {
  if (!v || doc) return;
  keep = { page: Number(v.page) || 0, part: Number(v.part) || 0 };
  if (v.fit === 'page') fit = 'page';
  else if (v.fit === '' && Number(v.scale) > 0) { fit = ''; lastScale = Number(v.scale); }
  two = !!v.two;
}

// A webview cannot start a worker from its resource address; a blob can.
const worker = fetch(document.body.dataset['worker'] as string).then((r) => { if (!r.ok) throw new Error(`PDF.js: ${r.status}`); return r.text(); }).then((code) => {
  pdfjsLib.GlobalWorkerOptions.workerPort = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })), { type: 'module' });
});

/** Same runs, in the same order, as the text layer PDFViewer draws. */
async function readPage(page: pdfjsLib.PDFPageProxy): Promise<Run[]> {
  const { items, styles } = await page.getTextContent({ includeMarkedContent: true, disableNormalization: true });
  const runs: Run[] = [];
  const marks: boolean[] = [];
  for (const it of items) {
    if ('str' in it) {
      runs.push({ str: it.str, eol: it.hasEOL, artifact: marks.includes(true), x: it.transform[4], y: it.transform[5], h: it.height || Math.hypot(it.transform[2], it.transform[3]), w: it.width, font: styles[it.fontName]?.fontFamily,
        ...(Math.abs(it.transform[1]) > 0.01 * Math.abs(it.transform[0]) || it.transform[0] < 0 ? { dir: [it.transform[0], it.transform[1]].map((n) => n / Math.hypot(it.transform[0], it.transform[1])) as [number, number] } : {}) });
    } else if (it.type === 'endMarkedContent') marks.pop();
    else marks.push((it as unknown as { tag?: string }).tag === 'Artifact');
  }
  return runs;
}

/**
 * Hwp writes hyphens for the spaces of a heading, and the place it had before it was moved to the next
 * page with its paragraph. Take both the words and the place from the pages.
 */
function hwpHead(h: Head, pages: Run[][]): Head {
  const near = [h.page, h.page + 1].filter((p) => pages[p]);
  const at = (page: number, run: Run, title: string): Head => ({ ...h, page, y: run.y + run.h * 1.3, title: title.replace(/\s+/g, ' ').trim() });
  if (/^X?[0-9a-f]{30,40}$/i.test(h.title)) {
    // The bookmark name pandoc gives a long heading: the first line in larger type from there on.
    const sizes = near.flatMap((p) => pages[p].filter((r) => r.str.trim() && !r.artifact).map((r) => r.h)).sort((x, y) => x - y);
    const body = sizes[sizes.length >> 1] ?? 0;
    for (const p of near) {
      const run = pages[p].find((r) => !r.artifact && r.str.trim() && r.h > body * 1.08 && (p > h.page || r.y <= h.y));
      if (run) return at(p, run, pages[p].filter((r) => Math.abs(r.y - run.y) < 2).map((r) => r.str).join(''));
    }
    return h;
  }
  const words = h.title.split('-').filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`${words.join('[^\\p{L}\\p{N}]{0,4}')}[)\\]」』’”]?`, 'giu');
  const hits: Head[] = [];
  for (const p of near) {
    const start: number[] = [];
    let text = '';
    for (const r of pages[p]) { start.push(text.length); text += r.str; }
    for (const m of text.matchAll(re)) {
      let i = start.length - 1;
      while (i > 0 && (start[i] > m.index || !pages[p][i].str.trim())) i--;
      hits.push(at(p, pages[p][i], m[0]));
    }
  }
  return hits.find((x) => x.page === h.page && Math.abs(x.y - h.y) < 40) ?? hits.find((x) => x.page > h.page) ?? hits[0] ?? { ...h, title: h.title.replace(/-/g, ' ') };
}

async function readHeads(pdf: pdfjsLib.PDFDocumentProxy, pages: Run[][]): Promise<Head[]> {
  const out: Head[] = [];
  type Node = { title: string; dest: string | unknown[] | null; items: Node[] };
  const walk = async (nodes: Node[], depth: number): Promise<void> => {
    for (const n of nodes) {
      let below = depth;
      const dest = typeof n.dest === 'string' ? await pdf.getDestination(n.dest) : n.dest;
      if (dest?.[0]) {
        const page = await pdf.getPageIndex(dest[0] as { num: number; gen: number }).catch(() => -1);
        // Word writes [page XYZ left top zoom], Hwp [page FitH top]; its own file name and group come as Fit.
        const kind = (dest[1] as { name?: string } | undefined)?.name;
        const top = kind === 'FitH' || kind === 'FitBH' ? dest[2] : dest[3];
        if (page >= 0 && kind !== 'Fit') {
          const head = { page, y: typeof top === 'number' ? top : Infinity, title: n.title.trim(), depth };
          out.push(isHwp ? hwpHead(head, pages) : head);
          below++;
        }
      }
      await walk(n.items, below);
    }
  };
  await walk((await pdf.getOutline() ?? []) as Node[], 0);
  return out;
}

async function load(data: Uint8Array): Promise<void> {
  const got = Date.now();
  await worker;
  const empty = data.length === 0;   // read now: PDF.js takes the buffer away
  const pdf = await pdfjsLib.getDocument({
    data, isEvalSupported: false, useWorkerFetch: false,
    cMapUrl: document.body.dataset['cmaps'], cMapPacked: true, standardFontDataUrl: document.body.dataset['fonts'],
  }).promise.catch((e: Error) => {
    throw e.name === 'PasswordException' ? new Error(tr('This PDF needs a password.', '암호가 걸린 PDF입니다. 다른 프로그램으로 여세요.'))
      : new Error(empty || e.name === 'InvalidPDFException' ? tr('This PDF is empty or damaged.', 'PDF가 비어 있거나 손상되었습니다.') : e.message);
  });
  const old = doc;
  const next: Loaded = { pdf, pages: [], text: new WordText([]), heads: [], labels: null, ready: false, gaps: new Map() };
  cover(pdf);
  const show = (): void => {
    if (old) keep = place();
    doc = next;
    viewer.setDocument(pdf);
    links.setDocument(pdf);
    $('w-pages').textContent = String(pdf.numPages);
  };
  // The first time, show the pages before the text of all of them has been read.
  if (!old) show();
  const pages: Run[][] = [];
  const heights: number[] = [];
  let shown = 0;
  if (!old) {
    await new Promise<void>((r) => { bus.on('pagesinit', () => r(), { once: true }); });
    await drawn();
    shown = Date.now();
  }
  for (let i = 1; i <= pdf.numPages; i++) {
    if (!old) await drawn();
    const page = await pdf.getPage(i);
    heights.push(page.view[3]);
    pages.push(await readPage(page));
  }
  markMargins(pages, heights);
  Object.assign(next, { pages, text: new WordText(pages), heads: await readHeads(pdf, pages), labels: await pdf.getPageLabels().catch(() => null), ready: true });
  if (old) { show(); void old.pdf.destroy(); }
  drawToc();
  locate();
  if (!old) {
    vscode.postMessage({ type: 'timing', start: Math.round(performance.timeOrigin), got, shown, text: Date.now(), pages: pdf.numPages });
    viewer.update();
  }
}

const offsetIn = (el: HTMLElement): { top: number; left: number } => {
  const a = el.getBoundingClientRect();
  const b = container.getBoundingClientRect();
  return { top: a.top - b.top + container.scrollTop, left: a.left - b.left + container.scrollLeft };
};
/** The place at the top of the window. */
function place(): Place {
  for (let p = Math.max(0, viewer.currentPageNumber - 3); p < viewer.pagesCount; p++) {
    const r = pageView(p)?.div.getBoundingClientRect();
    const top = container.getBoundingClientRect().top;
    if (r && r.bottom > top + 1) return { page: p, part: Math.max(-0.02, (top - r.top) / r.height) };
  }
  return { page: 0, part: 0 };
}
let _placed = -1;
function goTo(at: Place): void {
  const v = pageView(Math.min(at.page, viewer.pagesCount - 1));
  if (!v) return;
  container.scrollTop = offsetIn(v.div).top + at.part * v.div.offsetHeight;
  _placed = container.scrollTop;
}

function applyFit(): void {
  const view = viewer.getPageView(0) as { width: number; height: number } | undefined;
  if (!view || !fit) return;
  const wide = (container.clientWidth - gutter.offsetWidth - 24) / (view.width * (two ? 2 : 1));
  const high = (container.clientHeight - 16) / view.height;
  const by = fit === 'page' ? Math.min(wide, high) : wide;
  viewer.currentScale = Math.min(1.6, Math.max(0.2, by * viewer.currentScale));
}
let settled = false;
bus.on('pagesinit', () => {
  settled = false;
  const scale = lastScale;
  viewer.currentScale = 1;
  // As in a book: page 1 alone, then 2-3, 4-5.
  if (two) viewer.spreadMode = 2;
  if (fit) applyFit(); else viewer.currentScale = scale;
  goTo(keep);
});
bus.on('pagesloaded', () => {
  // Pages of other sizes have moved the place; leave it when the reader has gone on.
  if (container.scrollTop === 0 || Math.abs(container.scrollTop - _placed) < 2) goTo(keep);
  settled = true;
  layout();
  if (!findBar.hidden && findBox.value) search('');
});
bus.on('scalechanging', (e: { scale: number }) => {
  lastScale = e.scale;
  setLabel('w-fit', `${Math.round(e.scale * 100)}%`);
  requestAnimationFrame(layout);
  remember();
});
bus.on('pagechanging', (e: { pageNumber: number }) => { $<HTMLInputElement>('w-page').value = String(e.pageNumber); });
bus.on('pagerendered', (e: { pageNumber: number }) => { paint(e.pageNumber - 1); });
bus.on('textlayerrendered', (e: { pageNumber: number }) => { paint(e.pageNumber - 1); });
new ResizeObserver(() => { if (doc) applyFit(); layout(); }).observe(container);

let _rememberTimer: ReturnType<typeof setTimeout> | undefined;
function remember(): void {
  clearTimeout(_rememberTimer);
  _rememberTimer = setTimeout(() => {
    if (!doc || !settled) return;
    vscode.postMessage({ type: 'view', view: { ...place(), fit, scale: viewer.currentScale, two } });
    markToc();
  }, 250);
}
container.addEventListener('scroll', remember);

// ── Table of contents ─────────────────────────────────────────────────────────

const toc = tocPane($('toc'), $('w-toc'), vscode, () => { markToc(); });
function drawToc(): void {
  toc.draw((doc?.heads ?? []).map((h) => ({
    title: h.title, depth: h.depth, tag: doc?.labels?.[h.page] || String(h.page + 1),
    go: () => { const v = pageView(h.page); if (v) container.scrollTop = offsetIn(v.div).top + headTop(h, v) - 8; },
  })));
  markToc();
}
const headTop = (h: Head, v: PageView): number => (Number.isFinite(h.y) ? Math.min(v.div.offsetHeight - 1, Math.max(0, v.viewport.convertToViewportPoint(0, h.y)[1])) : 0);
/** Mark the heading of the part at the top of the window. */
function markToc(): void {
  if (!doc || !toc.isOpen()) return;
  const here = place();
  let on = -1;
  doc.heads.forEach((h, i) => {
    const v = h.page === here.page ? pageView(h.page) : undefined;
    if (h.page < here.page || (v && headTop(h, v) <= here.part * v.div.offsetHeight + 40)) on = i;
  });
  toc.mark(on);
}

// ── Memos: where they are ─────────────────────────────────────────────────────

let memos: Comment[] = [];
let me = '';
interface Found extends Place_ { /** PDF: the place itself, for a memo of the file */ spot?: NonNullable<Comment['spot']> }
const found = new Map<string, Found>();
let selected = '';
let draft: Found | null = null;

function locate(): void {
  found.clear();
  if (!doc) return;
  for (const m of memos) {
    const f = m.spot ? { ...under(doc, m.spot), spot: m.spot } : doc.ready ? doc.text.find(m.anchor) : null;
    if (!f) continue;
    found.set(m.id, f);
    if (m.spot && doc.ready) m.anchor.text = doc.text.text(f.from, f.to);
  }
}

/** Do not let PDF.js draw what is shown as a memo. */
function cover(pdf: pdfjsLib.PDFDocumentProxy): void {
  const ids = memos.filter((m) => m.covered).map((m) => m.id);
  for (const id of ids) pdf.annotationStorage.setValue(id, { noView: true });
  let css = document.getElementById('covered');
  if (!css) { css = document.createElement('style'); css.id = 'covered'; document.head.appendChild(css); }
  css.textContent = ['.popupAnnotation', ...ids.map((id) => `[data-annotation-id="${id}"]`)].join(',') + '{display:none!important}';
}

const pen = document.createElement('canvas').getContext('2d') as CanvasRenderingContext2D;
/** The share of a run before its character `off`, as the text layer places it. */
function share(r: Run, off: number): number {
  if (off <= 0) return 0;
  if (off >= r.str.length) return 1;
  pen.font = `100px ${r.font ?? 'sans-serif'}`;
  return pen.measureText(r.str.slice(0, off)).width / (pen.measureText(r.str).width || 1);
}
/** Corners of a stretch of a run: upper left, upper right, lower left, lower right. */
function corners(r: Run, a: number, b: number): number[] {
  const [c, s] = r.dir ?? [1, 0];
  const at = (along: number, up: number): number[] => [r.x + c * along * r.w - s * up * r.h, r.y + s * along * r.w + c * up * r.h];
  return [...at(a, 0.86), ...at(b, 0.86), ...at(a, -0.2), ...at(b, -0.2)];
}
/** Where a stretch of text is on its first page; an annotation cannot go on to the next one. */
function spotOf(d: Loaded, f: Found): Comment['spot'] {
  const all = d.text.runs(f.from, f.to);
  const page = all[0]?.page;
  const quads: number[][] = [];
  let last: Run | null = null;
  for (const r of all) {
    if (r.page !== page) break;
    const run = d.pages[page][r.run];
    const q = corners(run, share(run, r.off), share(run, r.end));
    const p = quads[quads.length - 1];
    // Pieces of one line make one stretch.
    if (p && last && !run.dir && !last.dir && Math.abs(last.y - run.y) < 0.1 * run.h && Math.abs(last.h - run.h) < 0.1 * run.h && q[0] >= p[2] - 1 && q[0] - p[2] < run.h) { [p[2], p[3], p[6], p[7]] = [q[2], q[3], q[6], q[7]]; } else quads.push(q);
    last = run;
  }
  return quads.length ? { page: page + 1, quads } : undefined;
}
/** The text under a mark. */
function under(d: Loaded, spot: NonNullable<Comment['spot']>): Found {
  const page = spot.page - 1;
  const boxes = spot.quads.map((q) => [Math.min(q[0], q[2], q[4], q[6]), Math.max(q[0], q[2], q[4], q[6]), Math.min(q[1], q[3], q[5], q[7]), Math.max(q[1], q[3], q[5], q[7])]);
  let from = -1;
  let to = -1;
  (d.pages[page] ?? []).forEach((r, i) => {
    if (r.artifact || !r.str.trim()) return;
    const whole = corners(r, 0, 1);
    const mid = (q: number[], k: number): number => (q[k] + q[k + 2] + q[k + 4] + q[k + 6]) / 4;
    if (!boxes.some((b) => Math.max(whole[0], whole[2]) > b[0] && Math.min(whole[0], whole[2]) < b[1] && Math.max(whole[1], whole[3]) > b[2] && Math.min(whole[5], whole[7]) < b[3])) return;
    for (let k = 0; k < r.str.length; k++) {
      if (/\s/.test(r.str[k])) continue;
      const q = corners(r, share(r, k), share(r, k + 1));
      const [x, y] = [mid(q, 0), mid(q, 1)];
      if (!boxes.some((b) => x > b[0] && x < b[1] && y > b[2] && y < b[3])) continue;
      const at = d.text.at(page, i, k);
      if (at < 0) continue;
      if (from < 0) from = at;
      to = at + 1;
    }
  });
  const here = from < 0 ? d.text.first(page) : from;
  return { from: here, to: from < 0 ? here : to, exact: true };
}

const pane = memoPane(vscode, () => { if (doc) applyFit(); layout(); hideOffer(); });

interface PageView { div: HTMLDivElement; viewport: { width: number; height: number; convertToViewportPoint(x: number, y: number): number[] }; _textHighlighter?: { textDivs?: HTMLElement[] } }
const pageView = (p: number): PageView | undefined => viewer.getPageView(p) as PageView | undefined;
const textDivs = (p: number): HTMLElement[] => pageView(p)?._textHighlighter?.textDivs ?? [];

/** Distance of a passage from the top of the scrolled area. */
function topOf({ from: at, spot }: Found): { top: number; left: number } {
  if (spot) {
    const v = pageView(spot.page - 1);
    if (!v) return { top: 0, left: 0 };
    const o = offsetIn(v.div);
    const points = [0, 2, 4, 6].map((k) => v.viewport.convertToViewportPoint(spot.quads[0][k], spot.quads[0][k + 1]));
    return { top: o.top + v.div.clientTop + Math.min(...points.map((p) => p[1])), left: o.left + Math.min(...points.map((p) => p[0])) };
  }
  const s = (doc as Loaded).text.spot(at);
  const run = (doc as Loaded).pages[s.page][s.run];
  const v = pageView(s.page);
  if (!v) return { top: 0, left: 0 };
  const [x, y] = v.viewport.convertToViewportPoint(run.x, run.y + run.h);
  const o = offsetIn(v.div);
  return { top: o.top + v.div.clientTop + y, left: o.left + x + s.off };
}

/** A DOM position `off` characters into an element (find marks split its text). */
function domPoint(el: HTMLElement, off: number): [Node, number] {
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let last: Text | null = null;
  for (let n = w.nextNode() as Text | null; n; n = w.nextNode() as Text | null) {
    if (off <= n.data.length) return [n, off];
    off -= n.data.length;
    last = n;
  }
  return last ? [last, last.data.length] : [el, 0];
}

/** Draw the memo marks of one page that has its text layer. */
function paint(p: number): void {
  const v = pageView(p);
  if (!v || !doc) return;
  v.div.querySelectorAll('.memo-mark').forEach((e) => e.remove());
  const divs = textDivs(p);
  const box = v.div.getBoundingClientRect();
  const w = v.div.clientWidth;
  const h = v.div.clientHeight;
  const add = (f: Found, id: string, left: number, top: number, wide: number, high: number): void => {
    const m = document.createElement('div');
    m.className = `memo-mark${f.exact || f.whole ? '' : ' memo-mark--near'}${id ? '' : ' memo-mark--draft'}${id && id === selected ? ' memo-mark--on' : ''}`;
    m.dataset['id'] = id;
    // Shares of the page: they stay right while a zoom is being drawn.
    m.style.left = `${left * 100}%`;
    m.style.top = `${top * 100}%`;
    m.style.width = `${wide * 100}%`;
    m.style.height = `${high * 100}%`;
    v.div.appendChild(m);
  };
  const draw = (f: Found, id: string): void => {
    if (f.spot) {
      if (f.spot.page - 1 !== p) return;
      for (const q of f.spot.quads) {
        const points = [0, 2, 4, 6].map((k) => v.viewport.convertToViewportPoint(q[k], q[k + 1]));
        const [xs, ys] = [points.map((c) => c[0] / v.viewport.width), points.map((c) => c[1] / v.viewport.height)];
        add(f, id, Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
      }
      return;
    }
    for (const r of (doc as Loaded).text.runs(f.from, f.to)) {
      if (r.page !== p || !divs[r.run]?.isConnected) continue;
      const range = document.createRange();
      range.setStart(...domPoint(divs[r.run], r.off));
      range.setEnd(...domPoint(divs[r.run], r.end));
      for (const c of Array.from(range.getClientRects())) {
        add(f, id, (c.left - box.left - v.div.clientLeft) / w, (c.top - box.top - v.div.clientTop) / h, c.width / w, c.height / h);
      }
    }
  };
  for (const [id, f] of found) draw(f, id);
  if (draft) draw(draft, '');
}
function paintAll(): void { if (doc) for (let p = 0; p < doc.pdf.numPages; p++) if (textDivs(p).length || pageView(p)?.div.querySelector('canvas, .memo-mark')) paint(p); }

// ── Memos: cards ──────────────────────────────────────────────────────────────

let form: { el: HTMLElement; anchor: CommentAnchor; at: Found; area: HTMLTextAreaElement } | null = null;
/** What arrived while a memo was being written. */
let waiting: Array<() => void> = [];
const writing = (): boolean => !!form || !!document.activeElement?.closest('.gutter-card-body');
function whenFree(fn: () => void): void { if (writing()) waiting.push(fn); else fn(); }
function free(): void { setTimeout(() => { if (writing()) return; const w = waiting; waiting = []; w.forEach((f) => f()); }, 0); }

function layout(): void {
  if (!doc) return;
  const cards = (Array.from(gutter.querySelectorAll('.gutter-card, .comment-form')) as HTMLElement[]).map((el) => {
    const f = el === form?.el ? form.at : found.get(el.dataset['commentId'] ?? '');
    return { el, at: f ? f.from : Infinity, ...(f ? topOf(f) : { top: Infinity, left: 0 }) };
  }).sort((a, b) => a.at - b.at || a.top - b.top || 0);
  let next = 8;
  for (const c of cards) {
    // Memos whose place is gone follow the last one.
    const top = Math.max(Number.isFinite(c.top) ? c.top : next, next);
    c.el.style.top = `${top}px`;
    next = top + c.el.offsetHeight + 6;
  }
}

function render(): void {
  gutter.querySelectorAll('.gutter-card').forEach((e) => e.remove());
  for (const m of memos) gutter.appendChild(card(m));
  setLabel('memo-list-btn', String(memos.length));
  layout();
  paintAll();
  if (document.getElementById('memo-list')) { toggleList(); toggleList(); }
}

function card(m: Comment): HTMLElement {
  const el = document.createElement('div');
  el.className = `gutter-card${m.id === selected ? ' gutter-card--selected' : ''}`;
  el.style.position = 'absolute';
  el.dataset['commentId'] = m.id;
  const f = found.get(m.id);
  if (doc?.ready && !(m.native && f) && !f?.exact) {
    const note = document.createElement('div');
    note.className = 'gutter-card-orphan-label';
    const was = m.anchor.text.slice(0, 60);
    note.textContent = f ? tr(`Text changed · was: ${was}`, `원문이 바뀜 · 원래 구절: ${was}`) : tr(`Place not found · ${was}`, `위치를 찾지 못함 · ${was}`);
    el.appendChild(note);
  }
  if (m.author && m.author !== me) {
    const by = document.createElement('div');
    by.className = 'gutter-card-author';
    by.textContent = m.author;
    el.appendChild(by);
  }
  const body = document.createElement('div');
  body.className = 'gutter-card-body';
  body.contentEditable = 'plaintext-only';
  body.innerText = m.body;
  body.addEventListener('focus', () => select(m.id));
  body.addEventListener('input', layout);
  body.addEventListener('blur', () => {
    const t = body.innerText.trim();
    if (!t) vscode.postMessage({ type: 'deleteMemo', id: m.id });
    else if (t !== m.body) vscode.postMessage({ type: 'updateMemo', id: m.id, body: t });
    free();
  });
  el.appendChild(body);
  return el;
}

function select(id: string): void {
  if (selected === id) return;
  selected = id;
  gutter.querySelectorAll('.gutter-card').forEach((e) => e.classList.toggle('gutter-card--selected', (e as HTMLElement).dataset['commentId'] === id));
  viewerEl.querySelectorAll('.memo-mark').forEach((e) => e.classList.toggle('memo-mark--on', !!id && (e as HTMLElement).dataset['id'] === id));
}

function toggleList(): void {
  const old = document.getElementById('memo-list');
  if (old) { old.remove(); return; }
  const list = document.createElement('div');
  list.id = 'memo-list';
  list.style.top = `${$('memo-list-btn').getBoundingClientRect().bottom + 4}px`;
  if (memos.length === 0) list.innerHTML = `<div class="memo-list-empty">${tr('No memos yet.', '메모가 없습니다.')}</div>`;
  else list.appendChild(memoListHead(memos.length));
  const order = [...memos].sort((a, b) => (found.get(a.id)?.from ?? Infinity) - (found.get(b.id)?.from ?? Infinity) || 0);
  for (const m of order) {
    const f = found.get(m.id);
    const item = document.createElement('div');
    item.className = 'memo-list-item';
    const where = document.createElement('div');
    where.className = 'memo-list-anchor';
    const page = f?.spot?.page ?? (f && doc ? doc.text.spot(f.from).page + 1 : 0);
    where.textContent = (page ? tr(`p. ${page} · `, `${page}쪽 · `) : tr('(place not found) ', '(위치를 찾지 못함) ')) + m.anchor.text;
    const body = document.createElement('div');
    body.className = 'memo-list-body';
    body.textContent = m.body;
    item.append(where, body);
    item.addEventListener('click', () => { list.remove(); pane.open(); if (f) container.scrollTop = topOf(f).top - container.clientHeight / 3; select(m.id); });
    list.appendChild(item);
  }
  document.body.appendChild(list);
}

// ── Memos: writing one ────────────────────────────────────────────────────────

/** The selected text as a stretch of the document; null when there is none. */
function selection(): Found | null {
  const sel = window.getSelection();
  if (!doc?.ready || !sel || sel.isCollapsed || !viewerEl.contains(sel.anchorNode) || !viewerEl.contains(sel.focusNode)) return null;
  const range = sel.getRangeAt(0);
  const inside = (el: HTMLElement, node: Node, off: number): number => {
    const r = document.createRange();
    r.selectNodeContents(el);
    r.setEnd(node, off);
    return r.toString().length;
  };
  let from = -1;
  let to = -1;
  for (let p = 0; p < doc.pdf.numPages; p++) {
    const v = pageView(p);
    if (!v || !range.intersectsNode(v.div)) continue;
    const divs = textDivs(p);
    for (let i = 0; i < divs.length; i++) {
      const d = divs[i];
      if (!d.isConnected || !range.intersectsNode(d)) continue;
      const a = d.contains(range.startContainer) ? inside(d, range.startContainer, range.startOffset) : 0;
      const b = d.contains(range.endContainer) ? inside(d, range.endContainer, range.endOffset) : doc.pages[p][i].str.length;
      const ka = doc.text.at(p, i, a);
      if (ka < 0 || b <= a) continue;
      const kb = doc.text.at(p, i, b);
      if (kb <= ka) continue;
      if (from < 0) from = ka;
      to = kb;
    }
  }
  return from >= 0 && to > from ? { from, to, exact: true } : null;
}

const hideOffer = (): void => { document.getElementById('memo-offer')?.remove(); document.getElementById('copy-offer')?.remove(); };
function offer(): void {
  hideOffer();
  const s = form ? null : selection();
  if (!s || !doc) return;
  for (let p = doc.text.spot(s.from).page; p <= doc.text.spot(s.to - 1).page; p++) void readGaps(doc, p).catch(() => undefined);
  const b = document.createElement('button');
  b.id = 'memo-offer';
  b.textContent = tr('Add memo (Tab)', '메모 달기 (Tab)');
  b.style.top = `${topOf(s).top}px`;
  b.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); if (e.button === 0) startMemo(); });
  if (pane.isOpen()) gutter.appendChild(b);
  else {
    // No memo column to put it in: beside the selection.
    b.style.left = `${Math.max(8, topOf(s).left)}px`;
    b.style.top = `${Math.max(0, topOf(s).top - 28)}px`;
    container.appendChild(b);
  }
  const c = document.createElement('button');
  c.id = 'copy-offer';
  c.textContent = tr('Copy with page', '쪽 번호와 복사');
  c.title = 'Ctrl+Shift+C';
  c.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); if (e.button === 0) copyWithPage(); });
  b.after(c);
  c.style.top = pane.isOpen() ? `${b.offsetTop + b.offsetHeight + 4}px` : b.style.top;
  c.style.left = pane.isOpen() ? '' : `${b.offsetLeft + b.offsetWidth + 4}px`;
}

/** The places of memos kept beside a PDF, for moving them into it. */
function besides(): Record<string, Comment['spot']> {
  const out: Record<string, Comment['spot']> = {};
  for (const m of memos) { const f = found.get(m.id); if (!m.native && f?.exact && doc) out[m.id] = spotOf(doc, f); }
  return out;
}

function startMemo(): void {
  const at = selection();
  if (!at || !doc || form) return;
  hideOffer();
  pane.open();
  const anchor = doc.text.anchor(at.from, at.to);
  const spot = isPdf ? spotOf(doc, at) : undefined;
  if (spot) at.spot = spot;
  const el = document.createElement('div');
  el.className = 'comment-form';
  el.style.position = 'absolute';
  const area = document.createElement('textarea');
  area.className = 'comment-inline-input';
  area.placeholder = tr('Write a memo', '메모 입력');
  area.rows = 1;
  el.appendChild(area);
  form = { el, anchor, at, area };
  draft = at;
  gutter.appendChild(el);
  paintAll();
  layout();
  const close = (): void => {
    if (form?.el !== el) return;
    const body = area.value.trim();
    form = null;
    draft = null;
    el.remove();
    if (body) vscode.postMessage({ type: 'addMemo', anchor, body, spot, spots: isPdf ? besides() : undefined });
    paintAll();
    layout();
    free();
  };
  area.addEventListener('input', () => { area.style.height = 'auto'; area.style.height = `${area.scrollHeight}px`; layout(); });
  area.addEventListener('blur', close);
  area.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.isComposing && !area.value.trim()) close(); });
  area.focus({ preventScroll: true });
}

document.addEventListener('mouseup', (e) => { if (e.button === 0) setTimeout(offer, 0); });
document.addEventListener('keyup', (e) => { if (e.shiftKey || e.key === 'Shift') offer(); });
document.addEventListener('selectionchange', () => { if (window.getSelection()?.isCollapsed) hideOffer(); });
viewerEl.addEventListener('click', (e) => {
  if (!window.getSelection()?.isCollapsed) return;
  const hit = (Array.from(viewerEl.querySelectorAll('.memo-mark')) as HTMLElement[]).find((m) => {
    const r = m.getBoundingClientRect();
    return e.clientX >= r.left - 2 && e.clientX <= r.right + 2 && e.clientY >= r.top && e.clientY <= r.bottom;
  });
  if (hit) pane.open();
  select(hit?.dataset['id'] ?? '');
});
document.addEventListener('mousedown', (e) => {
  const list = document.getElementById('memo-list');
  if (list && !list.contains(e.target as Node) && !$('memo-list-btn').contains(e.target as Node)) list.remove();
});

// ── Keys, find, links ─────────────────────────────────────────────────────────

const findBox = $<HTMLInputElement>('w-find');
const findBar = $('find-bar');
function openFind(): void {
  const fresh = findBar.hidden;
  findBar.hidden = false;
  findBar.style.top = `${bar.getBoundingClientRect().bottom + 4}px`;
  findBox.focus();
  findBox.select();
  if (fresh && findBox.value) search('');
}
function closeFind(): void {
  findBar.hidden = true;
  bus.dispatch('findbarclose', { source: window });
  container.focus();
}
$('w-prev').onclick = () => search('again', true);
$('w-next').onclick = () => search('again');
$('w-close').onclick = closeFind;
function search(type: string, back = false): void {
  bus.dispatch('find', { source: window, type, query: findBox.value, caseSensitive: false, entireWord: false, highlightAll: true, findPrevious: back, matchDiacritics: true });
}
const hits = ({ matchesCount: m }: { matchesCount: { current: number; total: number } }): void => {
  $('w-hits').textContent = findBox.value ? (m.total ? `${m.current}/${m.total}` : tr('None', '없음')) : '';
};
bus.on('updatefindmatchescount', hits);
bus.on('updatefindcontrolstate', hits);
findBox.addEventListener('input', () => search(''));
findBox.addEventListener('keydown', (e) => { if (e.isComposing) return;
  if (e.key === 'Enter') search('again', e.shiftKey);
  else if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
});

const zoom = (d: 1 | -1): void => { fit = ''; if (d > 0) viewer.increaseScale(); else viewer.decreaseScale(); };
const refit = (to: 'width' | 'page' = 'width'): void => {
  if (!doc) return;
  const at = to === 'page' ? { page: viewer.currentPageNumber - 1, part: -0.005 } : place();
  fit = to;
  applyFit();
  goTo(at);
  remember();
};
const setScale = (n: number): void => { fit = ''; viewer.currentScale = n; };
function toggleTwo(): void {
  if (!doc) return;
  const at = place();
  two = !two;
  viewer.spreadMode = two ? 2 : 0;
  applyFit();
  goTo(at);
  layout();
  remember();
}
$<HTMLInputElement>('w-page').addEventListener('change', (e) => {
  const box = e.target as HTMLInputElement;
  const n = parseInt(box.value, 10);
  if (doc && n >= 1 && n <= doc.pdf.numPages) viewer.currentPageNumber = n; else box.value = String(viewer.currentPageNumber);
});
container.addEventListener('wheel', (e) => { if (e.ctrlKey) { e.preventDefault(); zoom(e.deltaY < 0 ? 1 : -1); } }, { passive: false });

document.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  const field = !!document.activeElement?.closest('input, textarea, [contenteditable]');
  const mod = e.ctrlKey || e.metaKey;
  let act: (() => void) | undefined;
  if (!mod && !e.altKey && !e.shiftKey && e.key === 'Tab' && document.getElementById('memo-offer') && !form) act = startMemo;
  else if (mod && e.altKey && e.code === 'KeyM') act = startMemo;
  else if (mod && !e.altKey) {
    if (e.code === 'KeyF') act = openFind;
    else if (e.key === '=' || e.key === '+') act = () => zoom(1);
    else if (e.key === '-') act = () => zoom(-1);
    else if (e.key === '0') act = () => refit();
    else if (!field && e.code === 'KeyZ') act = () => vscode.postMessage({ type: e.shiftKey ? 'redo' : 'undo' });
    else if (!field && e.code === 'KeyY') act = () => vscode.postMessage({ type: 'redo' });
    else if (!field && e.code === 'KeyC' && selection()) act = e.shiftKey ? copyWithPage : () => { document.execCommand('copy'); };
  }
  if (act) { e.preventDefault(); e.stopPropagation(); act(); }
}, true);
/** PDF.js drops the white space at the end of a line; the drawing commands of the page still have it. */
async function readGaps(d: Loaded, p: number): Promise<void> {
  if (d.gaps.has(p)) return;
  const out = new Set<number>();
  d.gaps.set(p, out);
  const ops = await (await d.pdf.getPage(p + 1)).getOperatorList();
  const white = new Set<number>();
  let n = 0;
  ops.fnArray.forEach((fn, i) => {
    if (fn !== pdfjsLib.OPS.showText) return;
    for (const g of ops.argsArray[i][0] as Array<{ unicode?: string } | number>) {
      if (typeof g !== 'object' || !g?.unicode) continue;
      const s = g.unicode.replace(/\s+/g, '');
      if (s) n += s.length; else white.add(n);
    }
  });
  let k = 0;
  const ends = d.pages[p].map((r) => (k += r.str.replace(/\s+/g, '').length));
  if (k === n) ends.forEach((e, i) => { if (white.has(e)) out.add(i); });
}
/** Whether the file writes the white space at line ends; a few by chance do not count. */
const tells = (d: Loaded, p: number): boolean => {
  const n = d.pages[p].filter((r, i) => d.gaps.get(p)?.has(i) && d.pages[p][i + 1]?.eol).length;
  return n >= (isPdf ? 3 : 1);
};
let withPage = false;
function copyWithPage(): void {
  withPage = true;
  document.execCommand('copy');
  withPage = false;
  hideOffer();
}
/** The selection with its paragraphs, and on request the file and page it is from. */
function copied(d: Loaded, s: Found): string {
  const a = d.text.spot(s.from);
  const b = d.text.spot(s.to - 1);
  const text = paragraphs(d.pages, a.page, b.page, (p, r) => {
    if ((p === a.page && r < a.run) || (p === b.page && r > b.run)) return '';
    return d.pages[p][r].str.slice(p === a.page && r === a.run ? a.off : 0, p === b.page && r === b.run ? b.off + 1 : undefined);
  }, (p, r) => d.gaps.get(p)?.has(r) || (tells(d, p) ? false : undefined), (d.words ??= wordsOf(d.pages)));
  if (!withPage) return text;
  const n = (p: number): string => d.labels?.[p] || String(p + 1);
  const pages = a.page === b.page ? n(a.page) : `${n(a.page)}–${n(b.page)}`;
  return `${text}\n(${document.body.dataset['name']}, ${tr(`${a.page === b.page ? 'p.' : 'pp.'} ${pages}`, `${pages}쪽`)})`;
}
document.addEventListener('copy', (e) => {
  const s = document.activeElement?.closest('input, textarea, [contenteditable]') ? null : selection();
  if (!s || !doc) return;
  e.clipboardData?.setData('text/plain', copied(doc, s));
  e.preventDefault();
  e.stopPropagation();
}, true);
document.addEventListener('click', (e) => {
  const a = (e.target as HTMLElement).closest?.('a[href]') as HTMLAnchorElement | null;
  if (a && /^(https?|mailto):/i.test(a.href)) { e.preventDefault(); e.stopPropagation(); vscode.postMessage({ type: 'link', url: a.href }); }
}, true);

// ── Messages ──────────────────────────────────────────────────────────────────

worker.catch(() => undefined); // reported when a document is loaded
const state = (t: string): void => { $('w-state').textContent = t; $('w-state').title = t; };
function fail(text: string): void {
  // With pages on the screen the old ones stay; the note goes in the bar.
  if (doc) { state(text); $('w-state').title = text; return; }
  state('');
  const box = $('message');
  box.hidden = false;
  box.innerHTML = `<div></div><button>${tr('Try again', '다시 시도')}</button><button>${tr('Open with another viewer', '다른 뷰어로 열기')}</button>`;
  (box.children[0] as HTMLElement).textContent = text;
  (box.children[1] as HTMLElement).onclick = () => vscode.postMessage({ type: 'reload' });
  (box.children[2] as HTMLElement).onclick = () => vscode.postMessage({ type: 'openOther' });
}
let loading: Promise<void> = Promise.resolve();
window.addEventListener('message', ({ data: m }: MessageEvent) => {
  if (m.type === 'busy') { $('message').hidden = true; state(doc ? tr('Updating…', '바뀐 내용을 반영하는 중…') : isPdf ? tr('Opening…', '여는 중…') : isHwp ? tr('Hwp is laying out the document…', '한글로 조판하는 중…') : tr('Word is laying out the document…', 'Word로 조판하는 중…')); }
  else if (m.type === 'idle') state('');
  else if (m.type === 'view') restoreView(m.view);
  else if (m.type === 'error') fail(String(m.text));
  else if (m.type === 'memos') whenFree(() => { memos = m.comments as Comment[]; me = String(m.me ?? ''); locate(); render(); });
  else if (m.type === 'pdf') whenFree(() => { loading = loading.then(() => load(new Uint8Array(m.data))).then(() => { state(m.last ? tr('Earlier version. Laying out the changed document…', '이전 내용입니다. 바뀐 문서를 조판하는 중…') : doc?.text.key ? '' : tr('No text in this PDF: memos need text to select.', '글자 정보가 없는 PDF라 메모를 달 수 없습니다.')); render(); }, (e: Error) => fail(e.message)); });
});
vscode.postMessage({ type: 'ready' });
