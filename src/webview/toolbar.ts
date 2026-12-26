// src/webview/toolbar.ts
// The bar above the preview: one row that never wraps. Text tools on the left,
// document tools on the right. When the panel is narrow, labels go first and then
// the less used text tools, which stay reachable in the style menu.

import { tr } from '../core/l10n.js';

export type Style = 'p' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'blockquote' | 'pre';

export interface ToolbarState {
  /** The open file is a Marp deck, so the view can be switched. */
  marp: boolean;
  slides: boolean;
  /** The cursor is (or was last) in the text, so text tools have a target. */
  hasCursor: boolean;
  style: Style;
  /** False inside lists and tables, where a paragraph style has no meaning. */
  canStyle: boolean;
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  bullets: boolean;
  numbers: boolean;
  link: boolean;
  inTable: boolean;
  memos: number;
  save: 'saved' | 'pending' | 'unsaved' | 'paused';
  autoSave: boolean;
}

export type Action =
  | `style:${Style}`
  | 'bold' | 'italic' | 'strike' | 'code' | 'bullets' | 'numbers'
  | 'link' | 'image' | 'rule' | 'codeBlock'
  | 'table' | 'rowAdd' | 'rowDelete' | 'colAdd' | 'colDelete' | 'tableDelete'
  | 'memoPane' | 'toc' | 'viewSlides' | 'viewText' | 'find' | 'source' | 'memos'
  | 'save' | 'autoSave' | 'discard';

export type MenuItem =
  | 'separator'
  | { action: string; /** in place of the toolbar's own handler */ run?: () => void; label: string; hint?: string; checked?: boolean; disabled?: boolean; cls?: string };

const svg = (body: string): string =>
  `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

const ICON: Record<string, string> = {
  bold: svg('<path stroke-width="1.9" d="M4.8 3h3.6a2.4 2.4 0 0 1 0 4.8H4.8zM4.8 7.8h4.3a2.6 2.6 0 0 1 0 5.2H4.8z"/>'),
  italic: svg('<path d="M6.8 3h4.4M4.8 13h4.4M9.2 3 6.8 13"/>'),
  strike: svg('<path d="M2.8 8h10.4M11 5c-.3-1.3-1.4-2-3-2-1.8 0-3 .8-3 2.1 0 .7.3 1.2.9 1.6M5 11c.3 1.3 1.4 2 3 2 1.8 0 3-.8 3-2.1 0-.4-.1-.8-.3-1.1"/>'),
  code: svg('<path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5"/>'),
  bullets: svg('<path d="M6.5 4H14M6.5 8H14M6.5 12H14"/><g fill="currentColor" stroke="none"><circle cx="3" cy="4" r="1.1"/><circle cx="3" cy="8" r="1.1"/><circle cx="3" cy="12" r="1.1"/></g>'),
  numbers: svg('<path d="M7 4h7M7 8h7M7 12h7"/><path stroke-width="1.1" d="M2.4 3.3 3.4 2.6V6M2.2 10.6c.2-.6.6-.8 1.1-.8.6 0 1 .3 1 .9 0 .8-2.1 1.3-2.1 2.6h2.2"/>'),
  insert: svg('<path d="M8 3v10M3 8h10"/>'),
  table: svg('<rect x="2" y="3" width="12" height="10" rx="1"/><path d="M2 6.4h12M2 9.7h12M6.5 6.4V13"/>'),
  find: svg('<circle cx="7" cy="7" r="4"/><path d="m10 10 3.5 3.5"/>'),
  source: svg('<path d="M9 2H4.2A1.2 1.2 0 0 0 3 3.2v9.6A1.2 1.2 0 0 0 4.2 14h7.6a1.2 1.2 0 0 0 1.2-1.2V6zM9 2v4h4M5.6 8.8h4.8M5.6 11.2h3.2"/>'),
  memos: svg('<path d="M3.2 2.5h9.6a1 1 0 0 1 1 1v6.6a1 1 0 0 1-1 1H6.6L3.6 13.8v-2.7h-.4a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1zM5 5.6h6M5 8.1h4"/>'),
  saved: svg('<path stroke-width="1.6" d="m3.2 8.4 3.2 3.2 6.4-7"/>'),
  pending: svg('<circle cx="8" cy="8" r="5.2"/><path d="M8 5.2V8l2 1.4"/>'),
  unsaved: svg('<circle cx="8" cy="8" r="3.4" fill="currentColor"/>'),
  paused: svg('<path d="M8 2.4 14.4 13.4H1.6zM8 6.4v3.2M8 11.4v.1"/>'),
  prev: svg('<path d="m4 10 4-4 4 4"/>'),
  next: svg('<path d="m4 6 4 4 4-4"/>'),
  toc: svg('<path d="M2.5 3.5H10M5.5 8h8M5.5 12.5h6"/><g fill="currentColor" stroke="none"><circle cx="2.9" cy="8" r=".8"/><circle cx="2.9" cy="12.5" r=".8"/></g>'),
  file: svg('<path d="M9 2H4.2A1.2 1.2 0 0 0 3 3.2v9.6A1.2 1.2 0 0 0 4.2 14h7.6a1.2 1.2 0 0 0 1.2-1.2V6zM9 2v4h4M8 7.6v4M6.3 10 8 11.7 9.7 10"/>'),
  minus: svg('<path d="M3.5 8h9"/>'),
  close: svg('<path d="m4 4 8 8M12 4l-8 8"/>'),
  pane: svg('<rect x="2" y="3" width="12" height="10" rx="1.2"/><path d="M10 3v10"/>'),
  caret: '<svg class="tb-caret" width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m1.5 3 2.5 2.5L6.5 3"/></svg>',
};

let _bar: HTMLElement;
let _run: (a: Action) => void = () => undefined;
let _state: ToolbarState;
let _menu: { el: HTMLElement; owner: HTMLElement } | null = null;

const $ = (id: string): HTMLButtonElement => _bar.querySelector(`#${id}`) as HTMLButtonElement;

function _styleName(s: Style): string {
  if (s === 'p') return tr('Text', '본문');
  if (s === 'blockquote') return tr('Quote', '인용');
  if (s === 'pre') return tr('Code block', '코드 블록');
  return tr(`Heading ${s[1]}`, `제목 ${s[1]}`);
}

/** An icon button. Pressing it never takes the cursor out of the text. */
export function iconButton(id: string, icon: string, title: string, fn: (e: MouseEvent) => void, label = ''): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.id = id;
  b.className = 'tb-btn';
  b.title = title;
  b.setAttribute('aria-label', title);
  b.innerHTML = icon ? ICON[icon] : '';
  if (label) {
    const s = document.createElement('span');
    s.className = 'tb-label';
    s.textContent = label;
    b.appendChild(s);
  }
  b.addEventListener('mousedown', (e) => e.preventDefault());
  b.addEventListener('click', fn);
  return b;
}

export function group(cls: string, label: string, ...kids: HTMLElement[]): HTMLElement {
  const g = document.createElement('div');
  g.className = `tb-group ${cls}`;
  g.setAttribute('role', 'group');
  g.setAttribute('aria-label', label);
  g.append(...kids);
  return g;
}

export function menuButton(id: string, icon: string, title: string, label: string, items: () => MenuItem[]): HTMLButtonElement {
  const b = iconButton(id, icon, title, (e) => _toggleMenu(b, items(), e.detail === 0), label);
  b.insertAdjacentHTML('beforeend', ICON['caret']);
  b.setAttribute('aria-haspopup', 'menu');
  b.setAttribute('aria-expanded', 'false');
  return b;
}

export function createToolbar(run: (a: Action) => void): HTMLElement {
  _run = run;
  _bar = document.createElement('div');
  _bar.id = 'editor-toolbar';
  _bar.setAttribute('role', 'toolbar');
  _bar.setAttribute('aria-label', tr('Preview tools', '미리보기 도구'));

  const simple = (a: Action, title: string, cls = ''): HTMLButtonElement => {
    const b = iconButton(`tb-${a}`, a, title, () => _run(a));
    if (cls) b.classList.add(cls);
    return b;
  };
  const view = (a: 'viewSlides' | 'viewText', label: string, title: string): HTMLButtonElement => {
    const b = iconButton(`tb-${a}`, '', title, () => _run(a), label);
    b.classList.add('tb-seg');
    return b;
  };

  const left = document.createElement('div');
  left.className = 'tb-side tb-left';
  left.append(
    group('tb-toc', tr('Contents', '목차'), simple('toc', tr('Table of contents', '목차'))),
    group('tb-view', tr('View', '보기'),
      view('viewSlides', tr('Slides', '슬라이드'), tr('Show the deck as slides. Memos work here too.', '슬라이드 모습으로 봅니다. 메모도 달 수 있습니다.')),
      view('viewText', tr('Text', '글'), tr('Show the deck as text you can edit.', '글로 보면서 고칩니다.'))),
    group('tb-text', tr('Style', '글 모양'),
      menuButton('tb-style', '', tr('Paragraph style', '문단 모양'), _styleName('p'), _styleItems)),
    group('tb-text tb-fmt', tr('Format', '서식'),
      simple('bold', tr('Bold', '굵게'), 'tb-drop4'),
      simple('italic', tr('Italic', '기울임'), 'tb-drop4'),
      simple('strike', tr('Strikethrough', '취소선'), 'tb-drop2'),
      simple('code', tr('Inline code', '코드 글꼴'), 'tb-drop2'),
      simple('bullets', tr('Bulleted list', '글머리 목록'), 'tb-drop3'),
      simple('numbers', tr('Numbered list', '번호 목록'), 'tb-drop3')),
    group('tb-text', tr('Insert', '삽입'),
      menuButton('tb-insert', 'insert', tr('Insert a link, picture, rule or code block', '링크, 그림, 구분선, 코드 블록 넣기'), tr('Insert', '삽입'), _insertItems),
      menuButton('tb-table', 'table', tr('Insert or change a table', '표 넣기와 고치기'), tr('Table', '표'), _tableItems)),
  );

  const right = document.createElement('div');
  right.className = 'tb-side tb-right';
  right.append(group('', tr('Document', '문서'),
    simple('find', tr('Find (Ctrl+F)', '찾기 (Ctrl+F)')),
    iconButton('tb-source', 'source', tr('Open the source file at this place. Ctrl+click on a paragraph does the same.', '원고 파일을 지금 보이는 위치에서 엽니다. 문단을 Ctrl+클릭해도 그 줄이 열립니다.'), () => _run('source'), tr('Source', '원고')),
    iconButton('memo-list-btn', 'memos', tr('List of memos', '메모 목록'), () => _run('memos'), '0'),
    iconButton('memo-pane-btn', 'pane', '', () => _run('memoPane')),
    menuButton('tb-save', 'saved', '', '', _saveItems)));

  _bar.append(left, right);
  new ResizeObserver(() => { closeMenu(); _fit(); }).observe(_bar);
  watchMenus();
  return _bar;
}

/** Menus close on a click elsewhere and are used with the arrow keys. Once per page. */
export function watchMenus(): void {
  document.addEventListener('mousedown', (e) => {
    if (_menu && !_menu.el.contains(e.target as Node) && !_menu.owner.contains(e.target as Node)) closeMenu();
  }, true);
  document.addEventListener('keydown', _onMenuKey, true);
  window.addEventListener('blur', () => closeMenu());
}

// ── Menus ─────────────────────────────────────────────────────────────────────

function _level(): number { return Number(_bar.dataset['fit'] ?? 0); }

function _styleItems(): MenuItem[] {
  const s = _state;
  const styles: Style[] = ['p', 'h1', 'h2', 'h3', 'h4', 'blockquote'];
  const items: MenuItem[] = styles.map((x) => ({
    action: `style:${x}` as Action, label: _styleName(x), checked: s.canStyle && s.style === x, disabled: !s.canStyle, cls: `tb-as-${x}`,
  }));
  const more: MenuItem[] = [];
  if (_level() >= 4) more.push({ action: 'bold', label: tr('Bold', '굵게'), checked: s.bold }, { action: 'italic', label: tr('Italic', '기울임'), checked: s.italic });
  if (_level() >= 2) more.push({ action: 'strike', label: tr('Strikethrough', '취소선'), checked: s.strike }, { action: 'code', label: tr('Inline code', '코드 글꼴'), checked: s.code });
  if (_level() >= 3) more.push({ action: 'bullets', label: tr('Bulleted list', '글머리 목록'), checked: s.bullets }, { action: 'numbers', label: tr('Numbered list', '번호 목록'), checked: s.numbers });
  return more.length ? [...items, 'separator', ...more] : items;
}

function _insertItems(): MenuItem[] {
  return [
    { action: 'link', label: _state.link ? tr('Edit link…', '링크 고치기…') : tr('Link…', '링크…') },
    { action: 'image', label: tr('Picture…', '그림…') },
    'separator',
    { action: 'rule', label: tr('Horizontal rule', '구분선') },
    { action: 'codeBlock', label: tr('Code block', '코드 블록') },
  ];
}

function _tableItems(): MenuItem[] {
  const off = !_state.inTable;
  return [
    { action: 'table', label: tr('Insert table', '표 넣기'), disabled: !off },
    'separator',
    { action: 'rowAdd', label: tr('Add row below', '아래에 행 추가'), disabled: off },
    { action: 'colAdd', label: tr('Add column to the right', '오른쪽에 열 추가'), disabled: off },
    'separator',
    { action: 'rowDelete', label: tr('Delete row', '행 지우기'), disabled: off },
    { action: 'colDelete', label: tr('Delete column', '열 지우기'), disabled: off },
    { action: 'tableDelete', label: tr('Delete table', '표 지우기'), disabled: off },
  ];
}

function _saveItems(): MenuItem[] {
  const clean = _state.save === 'saved';
  return [
    { action: 'save', label: tr('Save now', '지금 저장'), hint: 'Ctrl+S', disabled: clean },
    { action: 'autoSave', label: tr('Save automatically', '자동 저장'), checked: _state.autoSave },
    'separator',
    { action: 'discard', label: tr('Discard unsaved edits', '저장 안 된 수정 버리기'), disabled: clean },
  ];
}

function _toggleMenu(owner: HTMLElement, items: MenuItem[], byKeyboard: boolean): void {
  const again = _menu?.owner === owner;
  closeMenu();
  if (again) return;
  const el = document.createElement('div');
  el.className = 'tb-menu';
  el.setAttribute('role', 'menu');
  el.addEventListener('mousedown', (e) => e.preventDefault());
  for (const it of items) {
    if (it === 'separator') {
      const s = document.createElement('div');
      s.className = 'tb-menu-sep';
      s.setAttribute('role', 'separator');
      el.appendChild(s);
      continue;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `tb-menu-item ${it.cls ?? ''}`;
    b.dataset['action'] = it.action;
    b.disabled = it.disabled === true;
    b.setAttribute('role', it.checked === undefined ? 'menuitem' : 'menuitemcheckbox');
    if (it.checked !== undefined) b.setAttribute('aria-checked', String(it.checked));
    const label = document.createElement('span');
    label.textContent = it.label;
    b.appendChild(label);
    if (it.hint) {
      const h = document.createElement('span');
      h.className = 'tb-menu-hint';
      h.textContent = it.hint;
      b.appendChild(h);
    }
    b.addEventListener('click', () => { closeMenu(); if (it.run) it.run(); else _run(it.action as Action); });
    el.appendChild(b);
  }
  document.body.appendChild(el);
  placeUnder(el, owner);
  owner.setAttribute('aria-expanded', 'true');
  _menu = { el, owner };
  if (byKeyboard) (el.querySelector('button:not(:disabled)') as HTMLElement | null)?.focus();
}

/** Put a floating panel right under its button, inside the window. */
export function placeUnder(el: HTMLElement, owner: HTMLElement): void {
  const r = owner.getBoundingClientRect();
  el.style.top = `${r.bottom + 3}px`;
  el.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - el.offsetWidth - 4))}px`;
}

export function closeMenu(): void {
  if (!_menu) return;
  const { el, owner } = _menu;
  _menu = null;
  owner.setAttribute('aria-expanded', 'false');
  if (el.contains(document.activeElement)) owner.focus();
  el.remove();
}

function _onMenuKey(e: KeyboardEvent): void {
  if (!_menu) return;
  const items = Array.from(_menu.el.querySelectorAll('button:not(:disabled)')) as HTMLElement[];
  const at = items.indexOf(document.activeElement as HTMLElement);
  const go = (n: number): void => { items[(n + items.length) % items.length]?.focus(); };
  if (e.key === 'Escape') closeMenu();
  else if (e.key === 'ArrowDown') go(at + 1);
  else if (e.key === 'ArrowUp') go(at < 0 ? items.length - 1 : at - 1);
  else if (e.key === 'Home' && at >= 0) go(0);
  else if (e.key === 'End' && at >= 0) go(items.length - 1);
  else if (at >= 0 && (e.key === 'Enter' || e.key === ' ')) return; // the button's own click
  else { closeMenu(); return; } // typing goes on in the text
  e.preventDefault();
  e.stopPropagation();
}

// ── State → bar ───────────────────────────────────────────────────────────────

export function updateToolbar(state: ToolbarState): void {
  if (!_bar) return;
  _state = state;
  (_bar.querySelector('.tb-view') as HTMLElement).hidden = !state.marp;
  _bar.querySelectorAll('.tb-text').forEach((g) => { (g as HTMLElement).hidden = state.slides; });
  $('tb-viewSlides').setAttribute('aria-pressed', String(state.slides));
  $('tb-viewText').setAttribute('aria-pressed', String(!state.slides));

  const press = (id: string, on: boolean): void => {
    const b = $(id);
    b.disabled = !state.hasCursor;
    b.setAttribute('aria-pressed', String(state.hasCursor && on));
  };
  press('tb-bold', state.bold);
  press('tb-italic', state.italic);
  press('tb-strike', state.strike);
  press('tb-code', state.code);
  press('tb-bullets', state.bullets);
  press('tb-numbers', state.numbers);
  for (const id of ['tb-style', 'tb-insert', 'tb-table']) $(id).disabled = !state.hasCursor;
  $('tb-table').classList.toggle('tb-in', state.hasCursor && state.inTable);

  const label = (id: string, text: string): void => {
    const el = $(id).querySelector('.tb-label') as HTMLElement;
    if (el.textContent !== text) el.textContent = text;
  };
  label('tb-style', !state.canStyle ? (state.inTable ? tr('Table', '표') : tr('List', '목록')) : _styleName(state.style));
  label('memo-list-btn', String(state.memos));

  const save = $('tb-save');
  if (save.dataset['save'] !== state.save || !save.title) {
    save.dataset['save'] = state.save;
    const names = {
      saved: tr('Saved', '저장됨'), pending: tr('Saving…', '저장 중'),
      unsaved: tr('Not saved', '저장 안 됨'), paused: tr('Not saved', '저장 멈춤'),
    };
    save.title = names[state.save];
    save.setAttribute('aria-label', tr(`${names[state.save]} – save options`, `${names[state.save]}, 저장 메뉴`));
    save.innerHTML = `${ICON[state.save]}<span class="tb-label">${names[state.save]}</span>${ICON['caret']}`;
  }
  _fit();
}

/** Drop labels, then rarely used tools, until the row fits its width. */
function _fit(): void { fitBar(_bar, 5); }

/** `data-fit` rises until the left side fits; the style sheet says what goes at each level. */
export function fitBar(bar: HTMLElement, max: number): void {
  const left = bar.querySelector('.tb-left') as HTMLElement;
  const key = `${bar.clientWidth}|${bar.textContent}|${left.querySelectorAll('[hidden]').length}`;
  if (bar.dataset['key'] === key || bar.clientWidth === 0) return;
  for (let level = 0; level <= max; level++) {
    bar.dataset['fit'] = String(level);
    if (left.scrollWidth <= left.clientWidth) break;
  }
  bar.dataset['key'] = key;
}

// ── A small form under a button (link, picture) ───────────────────────────────

export interface FormField { name: string; label: string; value: string; placeholder?: string }

/** Webviews have no `prompt()`. Resolves to null when dismissed. */
export function askUnder(
  ownerId: string, fields: FormField[], ok: string, extra?: { id: string; label: string },
): Promise<{ button: string; values: Record<string, string> } | null> {
  document.querySelector('.tb-form')?.dispatchEvent(new Event('dismiss'));
  return new Promise((resolve) => {
    const form = document.createElement('form');
    form.className = 'tb-form';
    const inputs = fields.map((f) => {
      const row = document.createElement('label');
      const name = document.createElement('span');
      name.textContent = f.label;
      const input = document.createElement('input');
      input.type = 'text';
      input.name = f.name;
      input.value = f.value;
      input.placeholder = f.placeholder ?? '';
      input.spellcheck = false;
      row.append(name, input);
      form.appendChild(row);
      return input;
    });
    const row = document.createElement('div');
    row.className = 'tb-form-buttons';
    const outside = (e: MouseEvent): void => { if (!form.contains(e.target as Node)) done(null); };
    let finished = false;
    const done = (button: string | null): void => {
      if (finished) return;
      finished = true;
      document.removeEventListener('mousedown', outside, true);
      const values = Object.fromEntries(inputs.map((i) => [i.name, i.value.trim()]));
      form.remove();
      resolve(button === null ? null : { button, values });
    };
    if (extra) {
      const x = document.createElement('button');
      x.type = 'button';
      x.textContent = extra.label;
      x.addEventListener('click', () => done(extra.id));
      row.appendChild(x);
    }
    const yes = document.createElement('button');
    yes.type = 'submit';
    yes.className = 'tb-primary';
    yes.textContent = ok;
    row.appendChild(yes);
    form.appendChild(row);
    form.addEventListener('submit', (e) => { e.preventDefault(); done('ok'); });
    form.addEventListener('dismiss', () => done(null));
    form.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); done(null); }
    });
    document.addEventListener('mousedown', outside, true);
    document.body.appendChild(form);
    placeUnder(form, document.getElementById(ownerId) ?? _bar);
    inputs[0].focus();
    inputs[0].select();
  });
}
