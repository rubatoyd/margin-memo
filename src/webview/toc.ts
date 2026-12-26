// src/webview/toc.ts — the table of contents beside the document, the same in every preview.

import { tr } from '../core/l10n.js';

export interface TocItem { title: string; depth: number; /** page or slide number */ tag?: string; go(): void }

export interface Toc { draw(items: TocItem[]): void; mark(index: number): void; toggle(): void; isOpen(): boolean }

/** `nav` is the element to fill, `button` the one that opens it (hidden while there are no headings). */
export function tocPane(nav: HTMLElement, button: HTMLElement, host: { postMessage(m: unknown): void }, changed: () => void): Toc {
  let list: TocItem[] = [];
  let drawn = '';
  let at = -1;
  const isOpen = (): boolean => document.body.classList.contains('toc');
  const press = (): void => button.setAttribute('aria-pressed', String(isOpen()));
  nav.setAttribute('aria-label', tr('Table of contents', '목차'));
  nav.addEventListener('mousedown', (e) => { if ((e.target as HTMLElement).closest('button')) e.preventDefault(); });
  nav.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('.toc-item');
    if (b) list[Array.from(nav.children).indexOf(b)]?.go();
  });
  const show = (): void => {
    (nav.children[at] as HTMLElement | undefined)?.classList.add('on');
    if (isOpen()) (nav.children[at] as HTMLElement | undefined)?.scrollIntoView({ block: 'nearest' });
  };
  press();
  return {
    isOpen,
    draw(items) {
      list = items;
      const now = JSON.stringify(items);
      if (now === drawn) return;
      drawn = now;
      const top = nav.scrollTop;
      const had = document.body.classList.contains('has-toc');
      document.body.classList.toggle('has-toc', items.length > 0);
      button.hidden = items.length === 0;
      nav.replaceChildren(...items.map((h) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'toc-item';
        b.title = h.title;
        b.style.paddingLeft = `${12 + Math.min(h.depth, 5) * 14}px`;
        b.append(h.title);
        if (h.tag) { const s = document.createElement('span'); s.textContent = h.tag; b.append(s); }
        return b;
      }));
      nav.scrollTop = top;
      show();
      if (had !== items.length > 0 && isOpen()) changed();
    },
    mark(index) {
      if (index === at && nav.children[at]?.classList.contains('on')) return;
      nav.querySelector('.on')?.classList.remove('on');
      at = index;
      show();
    },
    toggle() {
      document.body.classList.toggle('toc');
      press();
      host.postMessage({ type: 'pane', toc: isOpen() });
      show();
      changed();
    },
  };
}
