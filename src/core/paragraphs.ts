// src/core/paragraphs.ts
// Copying from a laid-out page: the lines of a paragraph are joined, paragraphs stay apart.
// A PDF holds lines only; where a paragraph ends is read from the shape of the lines.
// Zero vscode and DOM imports: platform-agnostic.

import type { TextRun } from './wordText.js';

export interface PlacedRun extends TextRun { x: number; y: number; h: number; w: number; /** direction of the line, when it is not level */ dir?: [number, number]; font?: string }
interface Line { text: string; left: number; right: number; y: number; h: number; page: number; picked: string; /** length of the run that gave `h` */ main: number; last: number }
export type Gap = (page: number, run: number) => boolean | undefined;

const CJK = /[\u1100-\u11ff\u3040-\u30ff\u3130-\u318f\u3400-\u9fff\uac00-\ud7a3]/;
const ITEM = /^\s*([•·▪■□○●◦※-]|[①-⑳]|\(?\d{1,2}[.)]\s|[가-하][.)]\s)/;
/** "다. " may also be the end of a sentence. */
const LETTER = /^\s*[가-하]\.\s/;

/** Lines of one page; `pick` gives the selected part of a run. */
function lines(runs: PlacedRun[], page: number, pick: (run: number) => string): Line[] {
  const out: Line[] = [];
  let cur: Line | null = null;
  runs.forEach((r, i) => {
    if (r.artifact) return;
    if (r.str.trim()) {
      if (cur && Math.abs(cur.y - r.y) > Math.max(cur.h, r.h) * 0.6) cur = null;
      if (!cur) { cur = { text: '', left: r.x, right: r.x, y: r.y, h: r.h, page, picked: '', main: 0, last: i }; out.push(cur); }
      cur.left = Math.min(cur.left, r.x);
      cur.right = Math.max(cur.right, r.x + r.w);
      // A bullet or a raised number may be of another size: the longest run counts.
      if (r.str.length > cur.main) { cur.h = r.h; cur.main = r.str.length; }
      cur.last = i;
    }
    if (cur) { cur.text += r.str; cur.picked += pick(i); }
    if (r.eol) cur = null;
  });
  return out;
}

const beside = (a: Line, b: Line): boolean => a.page === b.page && a.left < b.right && b.left < a.right;

/** Does a new paragraph start at line `i`? */
function starts(all: Line[], i: number): boolean {
  const a = all[i - 1];
  const b = all[i];
  if (Math.abs(a.h - b.h) > 0.12 * Math.max(a.h, b.h) || (ITEM.test(b.text) && (!LETTER.test(b.text) || /[.?!:)\]]\s*$/.test(a.text)))) return true;
  // The right edge of the text around the line above.
  const near = all.slice(Math.max(0, i - 4), i + 3).filter((l) => beside(a, l) && Math.abs(l.h - a.h) < 0.12 * a.h);
  if (a.right < Math.max(...near.map((l) => l.right)) - 3 * a.h) return true;
  if (!beside(a, b)) return false;
  const gap = a.y - b.y;
  const gaps = near.slice(1).map((l, k) => near[k].y - l.y).filter((g) => g > 0.5 * a.h);
  if (gaps.length && gap > 1.25 * Math.min(...gaps)) return true;
  const c = all[i + 1];
  // Indented first line; the second line of a list item looks the same.
  return !ITEM.test(a.text) && !!c && beside(b, c) && b.left - a.left > 0.8 * b.h && b.left - c.left > 0.8 * b.h;
}

const bare = (w: string): string => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

/** The words inside the lines of a document, where white space is certain. */
export function wordsOf(pages: PlacedRun[][]): Set<string> {
  const out = new Set<string>();
  pages.forEach((runs, p) => {
    for (const l of lines(runs, p, () => '')) for (const w of l.text.trim().split(/\s+/).slice(1, -1)) out.add(bare(w));
  });
  out.delete('');
  return out;
}

/** Two lines of a file that does not tell whether a word goes on: judged by the words it uses elsewhere. */
function apart(before: string, after: string, words: ReadonlySet<string>): boolean {
  if (/[,.?!;:]$/.test(before) || !CJK.test(bare(before).slice(-1))) return true;
  const a = /[\p{L}\p{N}]*$/u.exec(before)?.[0] ?? '';
  const b = /^[\p{L}\p{N}]*/u.exec(after.trimStart())?.[0] ?? '';
  return !words.has(bare(a + b)) && words.has(bare(a)) && words.has(bare(b));
}

/**
 * The selected text; `pick(page, run)` gives the selected part of a run ('' when there is none),
 * `gap` whether white space follows a run in the file (undefined: the file does not tell): Korean lines may break inside a word.
 */
export function paragraphs(pages: PlacedRun[][], first: number, last: number, pick: (page: number, run: number) => string, gap: Gap = () => undefined, words: ReadonlySet<string> = new Set()): string {
  const all: Line[] = [];
  for (let p = first; p <= last; p++) all.push(...lines(pages[p], p, (r) => pick(p, r)));
  let out = '';
  let spaced: boolean | undefined;
  all.forEach((l, i) => {
    const s = l.picked.replace(/\s+/g, ' ');
    if (!s.trim()) return;
    if (!out) out = s.trimStart();
    else if (starts(all, i)) out = `${out.trimEnd()}\n${s.trimStart()}`;
    else {
      const glue = /\s$/.test(out) || /^\s/.test(s) || (spaced === undefined ? CJK.test(s[0]) && !apart(out, s, words) : !spaced);
      out += glue ? s : ` ${s}`;
    }
    spaced = gap(l.page, l.last);
  });
  return out.trim();
}

/**
 * Hwp and others do not tell headers, footers and page numbers from the text. What stands at the same
 * height in the outer margin of three pages or more, but for its numbers, is one of them.
 */
export function markMargins(pages: PlacedRun[][], heights: number[]): void {
  if (pages.some((runs) => runs.some((r) => r.artifact))) return;
  const seen = new Map<string, PlacedRun[][]>();
  pages.forEach((runs, p) => {
    const rows = new Map<number, PlacedRun[]>();
    for (const r of runs) {
      if (r.y > 0.075 * heights[p] && r.y < 0.925 * heights[p]) continue;
      const y = Math.round(r.y);
      rows.set(y, [...(rows.get(y) ?? []), r]);
    }
    for (const [y, row] of rows) {
      const text = row.map((r) => r.str).join('').replace(/\s+/g, '').replace(/\d+/g, '#');
      if (text) seen.set(`${y}|${text}`, [...(seen.get(`${y}|${text}`) ?? []), row]);
    }
  });
  for (const rows of seen.values()) if (rows.length >= 3) for (const row of rows) for (const r of row) r.artifact = true;
}
