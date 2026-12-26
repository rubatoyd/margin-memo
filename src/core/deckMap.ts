// src/core/deckMap.ts
// Where the text of rendered HTML slides is in the Markdown they were made from. Zero vscode imports.

export const plain = (s: string): string => s
  .replace(/[\u2018\u2019\u201a\u2032'`\u00b4]/g, "'").replace(/[\u201c\u201d\u201e\u2033"]/g, '"').replace(/\s+/g, '');

/** A block of a slide in the Markdown: its lines and its text without whitespace. */
export interface DeckBlock { line: number; end: number; text: string }
export interface DeckSlide { title: string; text: string }

/** For each HTML slide, the Markdown slide it shows; -1 when there is none. */
export function matchSlides(html: DeckSlide[], md: DeckSlide[]): number[] {
  const near = (i: number, same: (j: number) => boolean): number => {
    let best = -1;
    md.forEach((_, j) => { if (same(j) && (best < 0 || Math.abs(j - i) < Math.abs(best - i))) best = j; });
    return best;
  };
  return html.map((h, i) => {
    const whole = near(i, (j) => md[j].text === h.text);
    if (whole >= 0) return whole;
    const title = h.title ? near(i, (j) => plain(md[j].title) === plain(h.title)) : -1;
    return title >= 0 ? title : i < md.length ? i : -1;
  });
}

/** The source line of the block `text` is in, and how many times it occurs before it there. */
export function toSource(blocks: DeckBlock[], text: string, at: number): { line: number; nth: number } | null {
  const k = plain(text);
  const all = blocks.map((b) => b.text).join('');
  let hit = -1;
  for (let i = k ? all.indexOf(k) : -1; i >= 0; i = all.indexOf(k, i + 1)) if (hit < 0 || Math.abs(i - at) < Math.abs(hit - at)) hit = i;
  if (hit < 0) return null;
  let start = 0;
  let b = 0;
  while (b < blocks.length - 1 && start + blocks[b].text.length <= hit) start += blocks[b++].text.length;
  let nth = 0;
  for (let i = all.indexOf(k, start); i >= 0 && i < hit; i = all.indexOf(k, i + 1)) nth++;
  return { line: blocks[b].line, nth };
}

/** About where in the text of a slide a place in the source is; null when it is not on the slide. */
export function toSlide(blocks: DeckBlock[], lines: string[], line: number, col: number, text: string): number | null {
  const b = blocks.findIndex((x) => x.line <= line && line < x.end);
  if (b < 0) return null;
  const before = blocks.slice(0, b).reduce((n, x) => n + x.text.length, 0);
  const lead = lines.slice(blocks[b].line, line).join('') + (lines[line] ?? '').slice(0, col);
  // The same words can come more than once in a block: take as many as come before in the source.
  const ahead = plain(lead.replace(/^\s*(?:#+|>|[-+*]|\d+\.)\s/, '').replace(/<[^>]*>|[*_|]/g, ''));
  const k = plain(text);
  if (!k) return before;
  let nth = 0;
  for (let i = ahead.indexOf(k); i >= 0; i = ahead.indexOf(k, i + 1)) nth++;
  let hit = -1;
  for (let i = blocks[b].text.indexOf(k); i >= 0; i = blocks[b].text.indexOf(k, i + 1)) { hit = i; if (nth-- === 0) break; }
  return before + (hit < 0 ? 0 : hit);
}
