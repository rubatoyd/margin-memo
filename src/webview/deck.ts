// src/webview/deck.ts — HTML slides or another HTML page with memos beside it. The memos belong to the Markdown
// file of the slides, or to the HTML itself when there is none.

import { matchSlides, plain, toSlide, toSource, type DeckBlock, type DeckSlide } from '../core/deckMap.js';
import { setLanguage, tr } from '../core/l10n.js';
import { pageAnchor, pagePlace } from '../core/pageMemos.js';
import type { Comment } from '../core/types.js';

declare function acquireVsCodeApi(): { postMessage(m: unknown): void };

interface Memo { memo: Comment; line: number; col: number; /** kept with the HTML itself */ own?: true }
interface Sel { slide: number; text: string; at: number; figure: boolean; top: number; left: number; bottom: number }

setLanguage(document.documentElement.lang);
const vscode = acquireVsCodeApi();
const $ = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
const frame = $('deck') as HTMLIFrameElement;

let html: DeckSlide[] = [];
let md: Array<DeckSlide & { blocks: DeckBlock[] }> = [];
let pair: number[] = [];
let lines: string[] = [];
let memos: Memo[] = [];
let slide = -1;
let back = -1;
let sel: Sel | null = null;
let on = '';
let gone: Memo | null = null;
let form: HTMLElement | null = null;
let held: string | null = null;
/** Why the file cannot be shown, if so. */
let barred = '';
/** New memos go to the Markdown file. */
let toMd = false;
/** One page to scroll, not slides. */
let doc = false;
let scroll = 0;
/** The page uses things from the internet, which are left out. */
let cut = false;

const say = (m: unknown): void => { frame.contentWindow?.postMessage(m, '*'); };
const button = (text: string, title: string, run: () => void, cls = ''): HTMLButtonElement => {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = text;
  b.title = title;
  b.className = cls;
  b.addEventListener('click', run);
  return b;
};
const div = (cls: string, text = ''): HTMLElement => { const d = document.createElement('div'); d.className = cls; d.textContent = text; return d; };

$('deck-bar').append(
  button('‹', tr('Previous slide', '앞 화면'), () => say({ step: -1 }), 'slides'),
  Object.assign(div('deck-page slides'), { id: 'deck-page' }),
  button('›', tr('Next slide', '다음 화면'), () => say({ step: 1 }), 'slides'),
  button(tr('Replay', '다시 재생'), tr('Play the motion of this slide again (R)', '이 화면의 움직임을 다시 재생합니다 (R)'), () => { say({ replay: true }); frame.focus(); }, 'slides'),
  button(tr('Memo on this slide', '이 화면에 메모'), tr('A memo on the whole slide, such as the order in which items appear', '나타나는 순서처럼 화면 전체에 관한 메모를 답니다'), () => write(null), 'slides'),
  button(tr('Memo on this page', '이 문서에 메모'), tr('A memo on the page as a whole', '문서 전체에 관한 메모를 답니다'), () => write(null), 'page'),
  Object.assign(div('deck-note'), { id: 'deck-note' }),
  button(tr('Copy all', '모두 복사'), tr('Copy all memos as one prompt', '메모를 모두 복사합니다'), () => vscode.postMessage({ type: 'copy' })),
  button(tr('Open Markdown', 'MD 열기'), tr('Open the Markdown file of these slides', '이 슬라이드의 마크다운 파일을 엽니다'), () => vscode.postMessage({ type: 'openMd' }), 'md'),
);

function readMd(rendered: string): void {
  const doc = new DOMParser().parseFromString(rendered, 'text/html');
  md = Array.from(doc.querySelectorAll('.slide-wrap')).map((w) => {
    const blocks = Array.from(w.querySelectorAll('[data-line]')).filter((e) => !e.parentElement?.closest('[data-line]'))
      .map((e) => ({ line: Number(e.getAttribute('data-line')), end: Number(e.getAttribute('data-line-end')), text: plain(e.textContent ?? '') }));
    w.querySelectorAll('header, footer, style, script, svg:not(:has(section))').forEach((e) => { if (e.tagName !== 'HEADER' && e.tagName !== 'FOOTER' || e.parentElement?.tagName === 'SECTION') e.remove(); });
    return { title: w.querySelector('h1, h2, h3')?.textContent?.trim() ?? '', text: plain(Array.from(w.querySelectorAll('section'), (s) => s.textContent ?? '').join('')), blocks };
  });
}

function note(text: string): void { $('deck-note').textContent = text; $('deck-note').title = text; }

function match(): void {
  if (!toMd) {
    pair = [];
    note(barred || (cut ? tr('Pictures, fonts and scripts from the internet are not loaded.', '인터넷에서 가져오는 그림, 글꼴, 스크립트는 표시하지 않습니다.') : ''));
    return;
  }
  pair = matchSlides(html, md);
  const off = html.filter((h, i) => pair[i] < 0 || md[pair[i]].text !== h.text).length + Math.max(0, md.length - html.length);
  note(barred || (off ? tr('The HTML differs from the Markdown. Render it again to see the current slides.', 'HTML이 MD와 다릅니다. 다시 만들면 지금 내용이 보입니다.') : ''));
}

/** The HTML slide a memo is on, and where; -1 when its place is gone. */
function place(m: Memo): { slide: number; at: number } {
  if (m.own) return pagePlace(html, m.memo.anchor) ?? { slide: -1, at: 0 };
  if (m.line >= 0) {
    for (let j = 0; j < md.length; j++) {
      const at = toSlide(md[j].blocks, lines, m.line, m.col, m.memo.anchor.text);
      if (at !== null) return { slide: pair.indexOf(j), at };
    }
  }
  return { slide: -1, at: 0 };
}

function draw(): void {
  const list = $('deck-memos');
  const placed = memos.map((m) => ({ ...m, ...place(m) })).sort((a, b) => (a.slide < 0 ? 1e6 : a.slide) - (b.slide < 0 ? 1e6 : b.slide) || a.at - b.at);
  if (html.length) say({ marks: placed.filter((p) => p.slide >= 0).map((p) => ({ id: p.memo.id, slide: p.slide, at: p.at, text: p.memo.anchor.text })), on });
  document.body.classList.toggle('doc', doc);
  document.body.classList.toggle('no-md', !toMd);
  $('deck-page').textContent = `${slide + 1} / ${html.length || '–'}`;
  if (form) return;   // the list is redrawn once the memo being written is done
  list.replaceChildren(div('deck-count', tr(`${memos.length} memos`, `메모 ${memos.length}개`)));
  if (gone) {
    const g = gone;
    const row = div('deck-gone', tr('Memo deleted. ', '메모를 지웠습니다. '));
    row.append(button(tr('Undo', '되돌리기'), '', () => { gone = null; vscode.postMessage({ type: 'restore', memo: g.memo, own: g.own }); }));
    list.append(row);
  }
  if (!memos.length) list.append(div('deck-empty', barred || (doc ? tr('Select text on the page, or use “Memo on this page”.', '글을 끌어 고르거나 ‘이 문서에 메모’를 누르세요.') : tr('Select text on the slide, or use “Memo on this slide”.', '화면에서 글을 끌어 고르거나 ‘이 화면에 메모’를 누르세요.'))));
  for (const p of placed) {
    const c = div(`deck-card${!doc && p.slide === slide ? ' here' : ''}${p.memo.id === on ? ' on' : ''}`);
    c.dataset['id'] = p.memo.id;
    c.append(div('deck-where', `${p.slide < 0 ? tr('(no longer in this HTML) · ', '(이 HTML에 없음) · ') : doc ? '' : tr(`Slide ${p.slide + 1} · `, `${p.slide + 1}번 화면 · `)}${p.memo.anchor.text}`), div('deck-body', p.memo.body));
    const row = div('deck-row');
    row.append(
      button(tr('Edit', '고치기'), '', () => edit(c, p)),
      button(tr('Delete', '지우기'), '', () => { gone = p; vscode.postMessage({ type: 'delete', id: p.memo.id, own: p.own }); }),
    );
    row.addEventListener('click', (e) => e.stopPropagation());
    c.append(row);
    c.addEventListener('click', () => { if (form) return; on = p.memo.id; if (!doc && p.slide >= 0 && p.slide !== slide) say({ go: p.slide }); draw(); if (doc) say({ see: on }); });
    list.append(c);
  }
  (list.querySelector('.on.here') ?? list.querySelector('.here'))?.scrollIntoView({ block: 'nearest' });
}

function box(label: string, start: string, save: (body: string) => void): HTMLElement {
  const f = div('deck-form');
  const area = document.createElement('textarea');
  area.value = start;
  area.rows = 4;
  area.placeholder = tr('Write a memo', '메모 입력');
  const close = (): void => { f.remove(); form = null; if (held !== null) { frame.srcdoc = held; held = null; } draw(); frame.focus(); };
  const keep = (): void => { const body = area.value.trim(); if (body) save(body); close(); };
  area.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); keep(); }
  });
  const row = div('deck-row');
  row.append(button(tr('Save (Ctrl+Enter)', '저장 (Ctrl+Enter)'), '', keep, 'main'), button(tr('Cancel', '취소'), 'Esc', close));
  f.append(div('deck-where', label), area, row);
  form = f;
  setTimeout(() => { area.focus(); area.setSelectionRange(area.value.length, area.value.length); }, 0);
  return f;
}

function edit(card: HTMLElement, { memo: m, own }: Memo): void {
  if (form) return;
  card.replaceWith(box(m.anchor.text, m.body, (body) => vscode.postMessage({ type: 'update', id: m.id, body, own })));
}

/** A memo on the selection, or on the whole slide. What is not text in the Markdown goes to the title of the slide. */
function write(s: Sel | null): void {
  if (form) return;
  $('deck-offer').hidden = true;
  const at = s?.slide ?? slide;
  if (!toMd) { writeOwn(s, at); return; }
  const m = md[pair[at]];
  if (!m) { note(tr('This slide is not in the Markdown file.', '이 화면은 MD에 없습니다.')); return; }
  let text = s?.text ?? '';
  let spot = s && !s.figure ? toSource(m.blocks, text, s.at) : null;
  let lead = '';
  if (!spot) {
    if (s) lead = s.figure ? tr(`[In the figure: “${text}”] `, `[도식의 “${text}”] `) : `[“${text}”] `;
    text = m.title || (m.blocks[0]?.text ?? '');
    spot = toSource(m.blocks, text, 0);
  }
  if (!spot) { note(tr('This slide has no text to attach a memo to.', '이 화면에는 메모를 붙일 글이 없습니다.')); return; }
  const to = spot;
  $('deck-memos').prepend(box(`${tr(`Slide ${at + 1}`, `${at + 1}번 화면`)} · ${s?.text ?? text}`, '', (body) => vscode.postMessage({ type: 'add', text, line: to.line, nth: to.nth, body: lead + body })));
  $('deck-memos').scrollTop = 0;
}

/** A memo kept with the HTML. Text of a figure is not searched: it goes to the title of the slide. */
function writeOwn(s: Sel | null, at: number): void {
  const h = html[at];
  if (!h) return;
  const text = s?.text ?? '';
  let anchor = s && !s.figure ? pageAnchor(html, at, text, s.at) : null;
  let lead = '';
  if (!anchor) {
    if (s) lead = s.figure ? tr(`[In the figure: “${text}”] `, `[도식의 “${text}”] `) : `[“${text}”] `;
    else if (doc) lead = tr('[Whole page] ', '[문서 전체] ');
    anchor = pageAnchor(html, at, h.title, 0) ?? pageAnchor(html, at, h.text.slice(0, 30), 0);
  }
  if (!anchor) { note(tr('There is no text here to attach a memo to.', '메모를 붙일 글이 없습니다.')); return; }
  const to = anchor;
  $('deck-memos').prepend(box(`${doc ? '' : tr(`Slide ${at + 1} · `, `${at + 1}번 화면 · `)}${s?.text ?? to.text}`, '', (body) => vscode.postMessage({ type: 'add', anchor: to, body: lead + body })));
  $('deck-memos').scrollTop = 0;
}

const offer = $('deck-offer');
offer.textContent = tr('Add memo (Tab)', '메모 달기 (Tab)');
offer.addEventListener('mousedown', (e) => e.preventDefault());
offer.addEventListener('click', () => write(sel));

interface FromFrame { deck: true; doc?: boolean; scroll?: number; link?: string; key?: KeyboardEventInit; slides?: DeckSlide[]; slide?: number; sel?: Sel | null; write?: boolean; memo?: string }
function fromFrame(m: FromFrame): void {
  if (m.slides) {
    html = m.slides;
    doc = !!m.doc;
    match();
    if (doc && back >= 0) say({ scroll });
    if (!doc && back > 0) say({ go: Math.min(back, html.length - 1) });
    back = -1;
    draw();
  }
  if (m.slide !== undefined) { slide = m.slide; sel = null; offer.hidden = true; draw(); }
  if (m.sel !== undefined) {
    sel = m.sel;
    offer.hidden = !sel || !!form || !!barred;
    if (sel) {
      const f = frame.getBoundingClientRect();
      const p = (frame.parentElement as HTMLElement).getBoundingClientRect();
      const above = sel.top > 34;
      offer.style.top = `${Math.min(p.height - 30, f.top - p.top + (above ? sel.top - 32 : sel.bottom + 6))}px`;
      offer.style.left = `${Math.max(4, Math.min(p.width - 150, f.left - p.left + sel.left))}px`;
    }
  }
  if (m.scroll !== undefined) scroll = m.scroll;
  if (m.key) document.body.dispatchEvent(new KeyboardEvent('keydown', { ...m.key, bubbles: true, cancelable: true }));
  if (m.link) vscode.postMessage({ type: 'link', url: m.link });
  if (m.write && sel) write(sel);
  if (m.memo && !form) { on = m.memo; draw(); }
}

addEventListener('message', (e: MessageEvent) => {
  if (e.source === frame.contentWindow) { if ((e.data as FromFrame)?.deck) fromFrame(e.data as FromFrame); return; }
  const m = e.data as { type: string; html: string; rendered: string; source: string; memos: Memo[]; text: string; md: boolean; cut: boolean };
  if (m.type === 'html') {
    cut = m.cut;
    if (slide > 0 || (doc && slide === 0)) back = slide;
    if (form) held = m.html; else frame.srcdoc = m.html;
  } else if (m.type === 'memos') {
    barred = '';
    toMd = m.md;
    lines = m.source.split(/\r?\n/);
    readMd(m.rendered);
    memos = m.memos;
    if (html.length) match();
    draw();
  } else if (m.type === 'error') {
    barred = m.text;
    note(barred);
    draw();
  }
});
vscode.postMessage({ type: 'ready' });
