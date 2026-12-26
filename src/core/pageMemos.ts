// src/core/pageMemos.ts
// Places of memos on an HTML page or HTML slides that have no Markdown file. Zero vscode imports.

import type { CommentAnchor } from './types.js';
import { plain, type DeckSlide } from './deckMap.js';

const AROUND = 40;

/** The anchor of text on a slide. Offsets and context count the text of all slides without whitespace. */
export function pageAnchor(slides: DeckSlide[], slide: number, text: string, at: number): CommentAnchor | null {
  const all = slides.map((s) => s.text).join('');
  const start = slides.slice(0, slide).reduce((n, s) => n + s.text.length, 0);
  const k = plain(text);
  const own = slides[slide]?.text ?? '';
  let hit = -1;
  for (let i = k ? own.indexOf(k) : -1; i >= 0; i = own.indexOf(k, i + 1)) if (hit < 0 || Math.abs(i - at) < Math.abs(hit - at)) hit = i;
  if (hit < 0) return null;
  const from = start + hit;
  return { text, sourceOffset: from, contextBefore: all.slice(Math.max(0, from - AROUND), from), contextAfter: all.slice(from + k.length, from + k.length + AROUND) };
}

/** Where an anchor is now: of the places with its text, the one with most of the same text around it. */
export function pagePlace(slides: DeckSlide[], anchor: CommentAnchor): { slide: number; at: number } | null {
  const all = slides.map((s) => s.text).join('');
  const k = plain(anchor.text);
  const { contextBefore: before, contextAfter: after, sourceOffset } = anchor;
  let best: { slide: number; at: number } | null = null;
  let [most, near] = [-1, 0];
  let [slide, start] = [0, 0];
  for (let i = k ? all.indexOf(k) : -1; i >= 0; i = all.indexOf(k, i + 1)) {
    while (slide < slides.length - 1 && start + slides[slide].text.length <= i) start += slides[slide++].text.length;
    if (i + k.length > start + slides[slide].text.length) continue;   // runs over into the next slide
    let same = 0;
    for (let n = 1; n <= before.length && all[i - n] === before[before.length - n]; n++) same++;
    for (let n = 0; n < after.length && all[i + k.length + n] === after[n]; n++) same++;
    const far = Math.abs(i - sourceOffset);
    if (same > most || (same === most && far < near)) { best = { slide, at: i - start }; most = same; near = far; }
  }
  return best;
}
