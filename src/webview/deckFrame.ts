// src/webview/deckFrame.ts
// Runs inside the shown HTML (a sandboxed frame): tells the page around it what is selected and which slide
// is on, and marks the text of memos. It changes nothing in the page itself. A page that is not made of Marp
// slides counts as one slide.

type Range1 = { id: string; slide: number; at: number; text: string };
interface Char { node: Text; off: number }

(() => {
  const deck = Array.from(document.querySelectorAll<Element>('svg[data-marpit-svg]'));
  const doc = deck.length === 0;
  const slides = doc ? [document.body as Element] : deck;
  const tell = (m: Record<string, unknown>): void => { parent.postMessage({ deck: true, ...m }, '*'); };
  const quotes = (s: string): string => s.replace(/[\u2018\u2019\u201a\u2032'`\u00b4]/g, "'").replace(/[\u201c\u201d\u201e\u2033"]/g, '"');
  const key = (s: string): string => quotes(s).replace(/\s+/g, '');

  /** The characters of a slide without whitespace, its header, footer and drawn figures. */
  const read = (slide: Element): { chars: Char[]; text: string } => {
    const chars: Char[] = [];
    let text = '';
    (doc ? [slide] : Array.from(slide.querySelectorAll('section'))).forEach((sec) => {
      const walk = document.createTreeWalker(sec, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
        acceptNode: (n) => (n.nodeType === 1 && (doc ? /^(style|script|noscript|template|textarea)$/i.test((n as Element).tagName) : /^(style|script|svg)$/i.test((n as Element).tagName) || (/^(header|footer)$/i.test((n as Element).tagName) && n.parentNode === sec))
          ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
      });
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        if (n.nodeType !== 3) continue;
        const s = quotes((n as Text).data);
        for (let i = 0; i < s.length; i++) if (!/\s/.test(s[i])) { chars.push({ node: n as Text, off: i }); text += s[i]; }
      }
    });
    return { chars, text };
  };

  const active = (): number => doc ? 0 : slides.findIndex((s) => s.classList.contains('bespoke-marp-active'));
  let last = -2;
  const moved = (): void => {
    const i = active();
    if (i === last) return;
    last = i;
    getSelection()?.removeAllRanges();
    tell({ slide: i });
  };
  if (!doc && slides[0].parentNode) new MutationObserver(moved).observe(slides[0].parentNode, { subtree: true, attributes: true, attributeFilter: ['class'] });

  const selected = (): void => {
    const s = getSelection();
    if (!s || s.isCollapsed || !s.rangeCount || !s.toString().trim()) { tell({ sel: null }); return; }
    const r = s.getRangeAt(0);
    const from = r.startContainer.nodeType === 1 ? r.startContainer as Element : r.startContainer.parentElement;
    const slide = slides.findIndex((x) => x.contains(from));
    const own = doc ? null : from?.closest('header, footer');
    if (slide < 0 || (own && own.parentElement?.tagName.toLowerCase() === 'section')) { tell({ sel: null }); return; }
    const box = Array.from(r.getClientRects()).find((b) => b.width > 1) ?? r.getBoundingClientRect();
    const figure = !doc && !!from?.closest('section svg');
    const { chars, text: all } = read(slides[slide]);
    // The characters are in order: the first one in the selection, and the first one after it.
    const first = (past: (c: Char) => boolean): number => {
      let [lo, hi] = [0, chars.length];
      while (lo < hi) { const mid = (lo + hi) >> 1; if (past(chars[mid])) hi = mid; else lo = mid + 1; }
      return lo;
    };
    const at = first((c) => r.comparePoint(c.node, c.off) >= 0);
    const end = first((c) => r.comparePoint(c.node, c.off + 1) > 0);
    // Styles can change the case of what is shown, and leave parts out: the page itself is what is searched.
    const said = s.toString().trim();
    const real = all.slice(at, end);
    const text = !real || key(said) === real ? said : key(r.toString()) === real ? r.toString().trim() : real;
    tell({ sel: { slide, text, at, figure, top: box.top, left: box.left, bottom: box.bottom } });
  };
  document.addEventListener('pointerup', () => setTimeout(selected, 0));
  document.addEventListener('keyup', (e) => { if (e.shiftKey || e.key === 'Shift') selected(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && !e.shiftKey && !getSelection()?.isCollapsed) { e.preventDefault(); e.stopPropagation(); tell({ write: true }); }
  }, true);

  // VS Code hears the keys of the page around this frame only. Editing keys stay here.
  addEventListener('keydown', (e) => {
    const fn = /^F\d+$/.test(e.key);
    if (!e.isTrusted || e.defaultPrevented || !(fn || e.ctrlKey || e.metaKey || e.altKey) || /^(Control|Shift|Alt|Meta)$/.test(e.key)) return;
    if (!fn && !e.altKey && !e.shiftKey && /^Key[ACVXYZ]$/.test(e.code)) return;
    tell({ key: { key: e.key, code: e.code, keyCode: e.keyCode, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey, repeat: e.repeat } });
  });

  const registry = CSS.highlights as unknown as Map<string, Highlight>;
  const marks = new Map<string, Range>();
  const css = document.createElement('style');
  css.textContent = '::highlight(margin-memo){background-color:rgba(255,210,0,.45)}::highlight(margin-memo-on){background-color:rgba(255,170,0,.75)}';
  document.head.appendChild(css);
  const paint = (list: Range1[], on: string): void => {
    marks.clear();
    const texts = new Map<number, ReturnType<typeof read>>();
    for (const m of list) {
      if (!slides[m.slide]) continue;
      const t = texts.get(m.slide) ?? read(slides[m.slide]);
      texts.set(m.slide, t);
      const k = key(m.text);
      let at = -1;
      for (let i = k ? t.text.indexOf(k) : -1; i >= 0; i = t.text.indexOf(k, i + 1)) if (at < 0 || Math.abs(i - m.at) < Math.abs(at - m.at)) at = i;
      if (at < 0) continue;
      const r = document.createRange();
      const end = t.chars[at + k.length - 1];
      r.setStart(t.chars[at].node, t.chars[at].off);
      r.setEnd(end.node, end.off + 1);
      marks.set(m.id, r);
    }
    registry.set('margin-memo', new Highlight(...Array.from(marks).filter(([id]) => id !== on).map(([, r]) => r)));
    const hot = marks.get(on);
    registry.set('margin-memo-on', hot ? new Highlight(hot) : new Highlight());
    tell({ painted: Array.from(marks.keys()) });
  };
  document.addEventListener('click', (e) => {
    if (!getSelection()?.isCollapsed) return;
    for (const [id, r] of marks) {
      if (Array.from(r.getClientRects()).some((b) => e.clientX >= b.left && e.clientX <= b.right && e.clientY >= b.top && e.clientY <= b.bottom)
        && slides[active()]?.contains(r.startContainer)) { tell({ memo: id }); return; }
    }
  });

  const press = (k: string, code: number): void => {
    const e = new KeyboardEvent('keydown', { key: k, code: k, bubbles: true, cancelable: true });
    Object.defineProperty(e, 'which', { value: code });
    Object.defineProperty(e, 'keyCode', { value: code });
    document.body.dispatchEvent(e);
  };
  /** Shows the text of a memo on a page that is scrolled. */
  const see = (id: string): void => {
    const e = marks.get(id)?.startContainer.parentElement;
    for (let d = e?.closest('details:not([open])'); d; d = d.parentElement?.closest('details:not([open])')) d.setAttribute('open', '');
    e?.scrollIntoView({ block: 'center' });
  };
  /** Steps through the slides as the keys do. A slide that shows its items one by one takes more than one step. */
  const go = (to: number): void => {
    for (let n = 0; n < 2000 && active() !== to; n++) {
      const was = active();
      press(was < to ? 'ArrowRight' : 'ArrowLeft', was < to ? 39 : 37);
      if (was < 0) break;
    }
  };
  addEventListener('message', (e: MessageEvent) => {
    if (e.source !== parent) return;
    const m = e.data as { see?: string; scroll?: number; go?: number; step?: number; replay?: boolean; marks?: Range1[]; on?: string; clear?: boolean };
    if (m.go !== undefined) go(m.go);
    if (m.step) press(m.step > 0 ? 'ArrowRight' : 'ArrowLeft', m.step > 0 ? 39 : 37);
    if (m.replay) press('r', 82);
    if (m.marks) paint(m.marks, m.on ?? '');
    if (m.clear) getSelection()?.removeAllRanges();
    if (m.see) see(m.see);
    if (m.scroll !== undefined) scrollTo(0, m.scroll);
  });
  // A link would take the frame to another page.
  document.addEventListener('click', (e) => {
    const a = (e.target as Element | null)?.closest?.('a[href]');
    if (!a || !e.isTrusted) return;
    const href = a.getAttribute('href') ?? '';
    if (/^(https?|mailto):/i.test(href)) { e.preventDefault(); tell({ link: href }); return; }
    if (doc) {
      e.preventDefault();
      if (!href.startsWith('#')) return;
      let id = href.slice(1);
      try { id = decodeURIComponent(id); } catch { /* as it is */ }
      if (id) (document.getElementById(id) ?? document.getElementsByName(id)[0])?.scrollIntoView(); else scrollTo(0, 0);
    }
  });

  let told = '';
  const describe = (): void => {
    const all = slides.map((s) => ({ text: read(s).text, title: s.querySelector('h1, h2, h3')?.textContent?.trim() ?? '' }));
    const now = JSON.stringify(all);
    if (now === told) return;
    told = now;
    tell({ slides: all, doc });
  };
  describe();
  if (doc) {
    // Scripts of the page can fill it in later.
    let wait: ReturnType<typeof setTimeout> | undefined;
    new MutationObserver(() => { wait ??= setTimeout(() => { wait = undefined; describe(); }, 700); }).observe(document.body, { subtree: true, childList: true, characterData: true });
    let still: ReturnType<typeof setTimeout> | undefined;
    addEventListener('scroll', () => { tell({ sel: null }); clearTimeout(still); still = setTimeout(() => tell({ scroll: scrollY }), 150); }, { passive: true });
  }
  moved();
})();
