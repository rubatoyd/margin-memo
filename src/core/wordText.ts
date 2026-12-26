// src/core/wordText.ts
// The text of a laid-out (PDF) document as one string, and the way back from a
// place in it to a page, a text run and a character. White space is left out:
// where the lines break depends on the layout, not on the document.
// Zero vscode and DOM imports: platform-agnostic.

import type { CommentAnchor } from './types.js';
import { relocateAnchor } from './anchor.js';

export interface TextRun { str: string; eol: boolean; /** header, footer, page number */ artifact: boolean }
export interface Spot { page: number; run: number; off: number }

const CONTEXT = 40;
const squeeze = (s: string): string => s.replace(/\s+/g, '');
const CJK = /[\u1100-\u11ff\u3040-\u30ff\u3130-\u318f\u3400-\u9fff\uac00-\ud7a3]/;

export class WordText {
  readonly key: string;
  private readonly _page: number[] = [];
  private readonly _run: number[] = [];
  private readonly _off: number[] = [];
  /** first key position of a run: `${page}:${run}` */
  private readonly _start = new Map<string, number>();

  constructor(private readonly _pages: TextRun[][]) {
    const chars: string[] = [];
    _pages.forEach((runs, p) => runs.forEach((run, r) => {
      if (run.artifact) return;
      this._start.set(`${p}:${r}`, chars.length);
      for (let i = 0; i < run.str.length; i++) {
        if (/\s/.test(run.str[i])) continue;
        chars.push(run.str[i]);
        this._page.push(p); this._run.push(r); this._off.push(i);
      }
    }));
    this.key = chars.join('');
  }

  spot(at: number): Spot { return { page: this._page[at], run: this._run[at], off: this._off[at] }; }

  /** Key position of the first character at or after `off` in a run; -1 for header and footer text. */
  at(page: number, run: number, off: number): number {
    let k = this._start.get(`${page}:${run}`);
    if (k === undefined) return -1;
    while (k < this.key.length && this._page[k] === page && this._run[k] === run && this._off[k] < off) k++;
    return k;
  }

  /** The runs a stretch of text covers, as [from, to) in each run. */
  runs(from: number, to: number): Array<Spot & { end: number }> {
    const out: Array<Spot & { end: number }> = [];
    for (let k = from; k < to; k++) {
      const s = this.spot(k);
      const last = out[out.length - 1];
      if (last && last.page === s.page && last.run === s.run) last.end = s.off + 1;
      else out.push({ ...s, end: s.off + 1 });
    }
    return out;
  }

  /** Readable text of [from, to): lines are joined again. */
  text(from: number, to: number): string {
    if (to <= from) return '';
    const a = this.spot(from);
    const b = this.spot(to - 1);
    let out = '';
    let broken = false;
    for (let p = a.page; p <= b.page; p++) {
      const runs = this._pages[p];
      const first = p === a.page ? a.run : 0;
      const last = p === b.page ? b.run : runs.length - 1;
      for (let r = first; r <= last; r++) {
        const run = runs[r];
        if (run.artifact) continue;
        const s = run.str.slice(p === a.page && r === a.run ? a.off : 0, p === b.page && r === b.run ? b.off + 1 : undefined);
        if (s) {
          // Korean lines break inside a word; a space at the break is kept by Word.
          if (broken && out && !/\s$/.test(out) && !/^\s/.test(s) && !(CJK.test(out[out.length - 1]) && CJK.test(s[0]))) out += ' ';
          out += s;
          broken = false;
        }
        if (run.eol) broken = true;
      }
      broken = true;
    }
    return out.replace(/\s+/g, ' ').trim();
  }

  anchor(from: number, to: number): CommentAnchor {
    return {
      text: this.text(from, to),
      sourceOffset: from,
      contextBefore: this.key.slice(Math.max(0, from - CONTEXT), from),
      contextAfter: this.key.slice(to, to + CONTEXT),
    };
  }

  find(anchor: CommentAnchor): Found | null { return findPlace(this.key, anchor); }

  /** The first character on a page or after it. */
  first(page: number): number {
    const k = this._page.findIndex((p) => p >= page);
    return k < 0 ? this.key.length : k;
  }
}

/** `exact` is false when the text was rewritten; `whole` then tells that both ends of it were found. */
export interface Found { from: number; to: number; exact: boolean; whole?: boolean }

/** Where a memo belongs now in a text without white space. */
export function findPlace(key: string, anchor: CommentAnchor): Found | null {
  const text = squeeze(anchor.text);
  const before = squeeze(anchor.contextBefore);
  const after = squeeze(anchor.contextAfter);
  if (!text || !key) return null;
  // The stored place counts only while the words around it are the same too.
  const o = anchor.sourceOffset;
  const same = o >= 0 && key.startsWith(text, o) && key.slice(0, o).endsWith(before.slice(-8));
  const at = (t: string, b: string, a: string): number => relocateAnchor(key, { text: t, sourceOffset: -1, contextBefore: b, contextAfter: a });
  const from = same ? o : at(text, before, after);
  if (from >= 0) return { from, to: from + text.length, exact: true };

  // Something in the middle differs, such as a list number that one of the two texts does not have.
  const n = Math.min(16, text.length >> 1);
  if (n >= 4) {
    const head = at(text.slice(0, n), before, text.slice(n, n + CONTEXT));
    const tail = at(text.slice(-n), text.slice(-n - CONTEXT, -n), after);
    const length = tail + n - head;
    if (head >= 0 && tail > head && length > text.length / 2 && length < text.length * 1.5 + CONTEXT) return { from: head, to: tail + n, exact: false, whole: true };
  }

  // Rewritten: short pieces of the old text and of its surroundings that occur
  // once each point to a place; take the middle one.
  const all = before + text + after;
  const W = 8;
  const hits: number[] = [];
  for (let i = 0; i + W <= all.length; i++) {
    const w = all.slice(i, i + W);
    const k = key.indexOf(w);
    if (k >= 0 && key.indexOf(w, k + 1) < 0) hits.push(k - i + before.length);
  }
  if (hits.length === 0) return null;
  hits.sort((x, y) => x - y);
  const near = Math.min(Math.max(hits[hits.length >> 1], 0), key.length - 1);
  return { from: near, to: near + 1, exact: false };
}
