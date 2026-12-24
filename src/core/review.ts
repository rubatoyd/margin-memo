// src/core/review.ts
// word-level review of changes made to the file from outside
// (an agent). Zero vscode imports: used by the host and the webview.
import { diffLines, rebaseTextChange } from './textHistory.js';

export interface ReviewChunk {
  /** Offset of `del` in the hunk's old text / of `ins` in its new text. */
  oOff: number; del: string; nOff: number; ins: string;
  /** Where the change starts in the file (0-based line and column). */
  line: number; col: number;
}
export interface ReviewHunk {
  /** Lines [fs, fe) of the accepted text became lines [ts, te) of the file. */
  fs: number; fe: number; ts: number; te: number; chunks: ReviewChunk[];
}

// Words, with markdown markers as tokens of their own so a change inside
// **bold** or a [link] stays apart from the words around it.
const TOK = /\s+|[*_`~[\]()]+|[^\s*_`~[\]()]+/g;
const isWs = (s: string): boolean => s.trim() === '';

/** Word-level changes between two texts; neighbouring changes separated only by spaces are merged. */
export function wordChunks(a: string, b: string): ReviewChunk[] {
  if (a === b) return [];
  const A = a.match(TOK) ?? [];
  const B = b.match(TOK) ?? [];
  const off = (xs: string[]): number[] => {
    const o: number[] = [];
    let s = 0;
    for (const x of xs) { o.push(s); s += x.length; }
    o.push(s);
    return o;
  };
  const ao = off(A);
  const bo = off(B);
  let p = 0;
  while (p < A.length && p < B.length && A[p] === B[p]) p++;
  let s = 0;
  while (s < A.length - p && s < B.length - p && A[A.length - 1 - s] === B[B.length - 1 - s]) s++;
  const n = A.length - p - s;
  const m = B.length - p - s;
  const raw: Array<[number, number, number, number]> = [];
  if (n * m > 2_000_000 || n === 0 || m === 0) {
    raw.push([p, p + n, p, p + m]);
  } else {
    const t: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        t[i][j] = A[p + i] === B[p + j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    let cur: [number, number, number, number] | null = null;
    while (i < n || j < m) {
      if (i < n && j < m && A[p + i] === B[p + j]) { cur = null; i++; j++; continue; }
      if (!cur) { cur = [p + i, p + i, p + j, p + j]; raw.push(cur); }
      if (j >= m || (i < n && t[i + 1][j] >= t[i][j + 1])) { i++; cur[1] = p + i; } else { j++; cur[3] = p + j; }
    }
  }
  // Merge changes separated only by whitespace tokens.
  const merged: Array<[number, number, number, number]> = [];
  for (const r of raw) {
    const last = merged[merged.length - 1];
    if (last && A.slice(last[1], r[0]).every(isWs) && B.slice(last[3], r[2]).every(isWs)) {
      last[1] = r[1]; last[3] = r[3];
    } else {
      merged.push([...r]);
    }
  }
  const out: ReviewChunk[] = [];
  for (const [a0, a1, b0, b1] of merged) {
    const del = A.slice(a0, a1).join('');
    const ins = B.slice(b0, b1).join('');
    if (isWs(del) && isWs(ins)) continue; // spacing only: not worth a review
    out.push({ oOff: ao[a0], del, nOff: bo[b0], ins, line: 0, col: 0 });
  }
  return out;
}

const split = (s: string): string[] => s.split(/\r?\n/);
const eolOf = (s: string): string => (s.includes('\r\n') ? '\r\n' : '\n');

/** Changes from the accepted text `base` to the file `cur`, by line hunk and word. */
export function reviewHunks(base: string, cur: string): ReviewHunk[] {
  const B = split(base);
  const T = split(cur);
  const out: ReviewHunk[] = [];
  for (const h of diffLines(B, T)) {
    const nt = T.slice(h.ts, h.te).join('\n');
    const chunks = wordChunks(B.slice(h.fs, h.fe).join('\n'), nt);
    for (const c of chunks) {
      const before = nt.slice(0, c.nOff);
      c.line = h.ts + (before.match(/\n/g) ?? []).length;
      c.col = c.nOff - (before.lastIndexOf('\n') + 1);
    }
    if (chunks.length > 0) out.push({ ...h, chunks });
  }
  return out;
}

export function chunkKey(h: ReviewHunk, c: ReviewChunk): string {
  void h;
  return `${c.line}:${c.col}:${c.del}\u0000${c.ins}`;
}

export function findChunk(hunks: ReviewHunk[], key: string): { h: ReviewHunk; c: ReviewChunk } | null {
  for (const h of hunks) for (const c of h.chunks) if (chunkKey(h, c) === key) return { h, c };
  return null;
}

/** Accept one change: the accepted text takes the file's version of it. */
export function acceptChunk(base: string, h: ReviewHunk, c: ReviewChunk): string {
  const B = split(base);
  const old = B.slice(h.fs, h.fe).join('\n');
  const next = old.slice(0, c.oOff) + c.ins + old.slice(c.oOff + c.del.length);
  return replaceLines(B, h.fs, h.fe, next, eolOf(base));
}

/** Decline one change: the file goes back to the accepted version of it. */
export function declineChunk(cur: string, h: ReviewHunk, c: ReviewChunk): string {
  const T = split(cur);
  const now = T.slice(h.ts, h.te).join('\n');
  const next = now.slice(0, c.nOff) + c.del + now.slice(c.nOff + c.ins.length);
  return replaceLines(T, h.ts, h.te, next, eolOf(cur));
}

function replaceLines(L: string[], start: number, end: number, text: string, eol: string): string {
  const repl = text === '' ? [] : text.split('\n');
  return [...L.slice(0, start), ...repl, ...L.slice(end)].join(eol);
}

/**
 * The user changed the file from `before` to `after` (typing in the preview,
 * saving in an editor). Carry that change into the accepted text `base`, so it
 * never shows up as an outside change. Pending outside changes that the user
 * edited over count as accepted.
 */
export function carryUserChange(base: string, before: string, after: string): string {
  const B = split(base);
  const P = split(before);
  const pend = diffLines(B, P);
  const user = diffLines(P, split(after));
  const touches = (h: { ts: number; te: number }): boolean =>
    user.some((u) => h.ts <= u.fe && u.fs <= h.te);
  const out: string[] = [];
  let bi = 0;
  for (const h of pend) {
    out.push(...B.slice(bi, h.fs));
    out.push(...(touches(h) ? P.slice(h.ts, h.te) : B.slice(h.fs, h.fe)));
    bi = h.fe;
  }
  out.push(...B.slice(bi));
  const b2 = out.join(eolOf(base));
  return rebaseTextChange(before, after, b2) ?? after;
}

/** One form for every kind of quote mark (the renderer curls straight ones). */
export function normQuotes(s: string): string {
  return s.replace(/[\u2018\u2019\u201a\u2032'`\u00b4]/g, "'").replace(/[\u201c\u201d\u201e\u2033"]/g, '"');
}

/** Markdown reduced to the characters it renders, without any whitespace. */
export function mdKey(md: string): string {
  return normQuotes(md
    .replace(/\[\^[^\]]*\]/g, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]{0,3}(#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+[.)][ \t]+)/gm, '')
    .replace(/^\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/gm, '')
    .replace(/\\([\\`*_{}[\]()#+\-.!|~])/g, '$1')
    .replace(/\*\*|__|~~|`|\*/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\|/g, '')
    .replace(/---/g, '\u2014').replace(/--/g, '\u2013').replace(/\.\.\./g, '\u2026')
    .replace(/\(c\)/gi, '\u00a9').replace(/\(r\)/gi, '\u00ae').replace(/\(tm\)/gi, '\u2122').replace(/\+-/g, '\u00b1')
    .replace(/\s+/g, ''));
}

/** Markdown reduced to readable text (for showing a deleted part). */
export function mdPlain(md: string): string {
  return md
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]{0,3}(#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+[.)][ \t]+)/gm, '')
    .replace(/\*\*|__|~~|`|\*/g, '')
    .replace(/\s+/g, ' ');
}
