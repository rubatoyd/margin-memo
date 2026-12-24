// src/core/slides.ts
// draw Marp decks as slides. Zero vscode imports.
import { Marp } from '@marp-team/marp-core';
import { Element } from '@marp-team/marpit';

/** YAML front matter of `source`, or ''. */
function _frontMatter(source: string): string {
  const m = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  return m ? m[1] : '';
}

export function isMarpDeck(source: string): boolean {
  return /^marp:[ \t]*true[ \t]*$/m.test(_frontMatter(source));
}

/** Name in the front matter's `theme:`, or ''. */
export function deckTheme(source: string): string {
  return /^theme:[ \t]*["']?([\w-]+)/m.exec(_frontMatter(source))?.[1] ?? '';
}

interface LineToken { map: [number, number] | null; nesting: number; type: string; attrSet(name: string, value: string): void }

let _cached: { css: string[]; html: boolean | undefined; marp: Marp } | undefined;

function _engine(css: string[], html: boolean | undefined): Marp {
  if (_cached && _cached.html === html && _cached.css.length === css.length
      && _cached.css.every((c, i) => c === css[i])) return _cached.marp;
  const marp = new Marp({
    ...(html === undefined ? {} : { html }),
    script: false,
    slug: false, // heading ids could clash with the ids of the preview page
    emoji: { shortcode: 'twemoji', unicode: false },
    inlineSVG: true,
    container: new Element('div', { class: 'marpit' }),
    slideContainer: new Element('div', { class: 'slide-wrap' }),
  });
  for (const c of css) {
    try { marp.themeSet.add(c); } catch { /* not a Marp theme: skip it */ }
  }
  // Same line attributes as the text view, on the blocks inside each slide.
  marp.markdown.core.ruler.push('comment_source_line', (state: { tokens: LineToken[] }) => {
    for (const token of state.tokens) {
      if (token.map && token.nesting >= 0 && token.type !== 'inline' && !token.type.startsWith('marpit_')) {
        token.attrSet('data-line', String(token.map[0]));
        token.attrSet('data-line-end', String(token.map[1]));
      }
    }
  });
  _cached = { css: css.slice(), html, marp };
  return marp;
}

/** `html`: undefined keeps Marp's own list of allowed elements. */
export function renderSlides(source: string, themes: string[], html?: boolean): { html: string; css: string } {
  const out = _engine(themes, html).render(source);
  return { html: out.html, css: out.css };
}
