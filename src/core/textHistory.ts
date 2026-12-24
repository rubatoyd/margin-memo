// src/core/textHistory.ts
// undo/redo of one save, applied on top of the file as it is now.
// Zero vscode imports: platform-agnostic.

export interface LineHunk {
  /** Lines [fs, fe) of `a` are replaced by lines [ts, te) of `b`. */
  fs: number; fe: number; ts: number; te: number;
}

/** Line-level diff of `a` → `b` as a list of replaced ranges (LCS based). */
export function diffLines(a: string[], b: string[]): LineHunk[] {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const n = a.length - p - s;
  const m = b.length - p - s;
  if (n === 0 && m === 0) return [];
  if (n === 0 || m === 0 || n * m > 4_000_000) return [{ fs: p, fe: p + n, ts: p, te: p + m }];
  const A = a.slice(p, p + n);
  const B = b.slice(p, p + m);
  const t: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      t[i][j] = A[i] === B[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
    }
  }
  const out: LineHunk[] = [];
  let cur: LineHunk | null = null;
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) { cur = null; i++; j++; continue; }
    if (!cur) { cur = { fs: p + i, fe: p + i, ts: p + j, te: p + j }; out.push(cur); }
    if (j >= m || (i < n && t[i + 1][j] >= t[i][j + 1])) { i++; cur.fe = p + i; } else { j++; cur.te = p + j; }
  }
  return out;
}

/**
 * Apply the change `from` → `to` to `current`, which may since have changed
 * elsewhere. Each changed range is located in `current` by its own old lines
 * plus the nearest non-blank line on each side; that context must occur
 * exactly once. Returns null when any range cannot be placed safely (the same
 * place was changed again), so the caller never guesses.
 */
export function rebaseTextChange(from: string, to: string, current: string): string | null {
  if (current === from) return to;
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  const F = from.split(/\r?\n/);
  const T = to.split(/\r?\n/);
  const C = current.split(/\r?\n/);
  const hunks = diffLines(F, T);
  if (hunks.length === 0) return current;

  const placed: Array<{ cs: number; ce: number; lines: string[] }> = [];
  for (const h of hunks) {
    let l = h.fs - 1;
    while (l >= 0 && F[l].trim() === '') l--;
    const atStart = l < 0;
    const left = atStart ? 0 : l;
    let r = h.fe;
    while (r < F.length && F[r].trim() === '') r++;
    const atEnd = r >= F.length;
    const right = atEnd ? F.length : r + 1;
    // Try the widest context first; drop one neighbour at a time when it was
    // itself changed. A context found more than once is ambiguous: give up.
    const tries: Array<[number, number, boolean, boolean]> = [
      [left, right, atStart, atEnd],
      [atStart ? left : l + 1, right, false, atEnd],
      [left, atEnd ? right : r, atStart, false],
      [atStart ? left : l + 1, atEnd ? right : r, false, false],
    ];
    let at = -1;
    let ambiguous = false;
    const seen = new Set<string>();
    for (const [ps, pe, fixStart, fixEnd] of tries) {
      const key = `${ps}:${pe}:${fixStart}:${fixEnd}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const pat = F.slice(ps, pe);
      if (!pat.some((x) => x.trim() !== '')) continue;
      const hits: number[] = [];
      for (let i = 0; i + pat.length <= C.length; i++) {
        if (fixStart && i > 0) break;
        if (fixEnd && i + pat.length !== C.length) continue;
        let same = true;
        for (let k = 0; k < pat.length; k++) {
          if (C[i + k] !== pat[k]) { same = false; break; }
        }
        if (same) hits.push(i);
      }
      if (hits.length > 1) { ambiguous = true; break; }
      if (hits.length === 1) { at = hits[0] - ps; break; }
    }
    if (ambiguous || at < 0) return null;
    placed.push({ cs: h.fs + at, ce: h.fe + at, lines: T.slice(h.ts, h.te) });
  }
  for (let k = 1; k < placed.length; k++) {
    if (placed[k].cs < placed[k - 1].ce || placed[k].cs < placed[k - 1].cs) return null;
  }
  const out = C.slice();
  for (let k = placed.length - 1; k >= 0; k--) {
    out.splice(placed[k].cs, placed[k].ce - placed[k].cs, ...placed[k].lines);
  }
  return out.join(eol);
}
