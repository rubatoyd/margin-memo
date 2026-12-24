// src/core/anchor.ts
// Four-pass anchor relocation — platform-agnostic (zero vscode imports).

import type { CommentAnchor } from './types.js';
import { findInStrippedSource } from './stripMarkdown.js';

/**
 * Locate the character offset of `anchor.text` in `source` using a four-pass
 * strategy:
 *   Pass 1 — exact offset: if source[offset … offset+len] === text, return offset.
 *   Pass 2 — context search: find contextBefore + text + contextAfter as a
 *             substring; return position of text within that match.
 *   Pass 3 — overlap scoring: find all occurrences of text; score each by how
 *             well the surrounding 40-char context matches the stored context;
 *             return the highest-scoring position.
 *   Pass 4 — typographer reversal: reverse markdown-it typographer chars in
 *             `text` (' ' → ', — → ---, etc.) and repeat passes 1–3 against
 *             the ASCII source. Handles anchors stored in rendered (Unicode)
 *             form when the source still has ASCII equivalents.
 *
 * Returns -1 if no occurrence can be matched (orphaned anchor).
 */
export function relocateAnchor(source: string, anchor: CommentAnchor): number {
  const { text, sourceOffset, contextBefore, contextAfter } = anchor;


  if (text.length === 0) {
    return -1;
  }

  const result = _relocateWithText(source, text, sourceOffset, contextBefore, contextAfter);
  if (result !== -1) {
    return result;
  }

  // ── Pass 4: reverse typographer and retry ────────────────────────────────
  const reversedText = _reverseTypographer(text);
  if (reversedText !== text) {
    const r4 = _relocateWithText(source, reversedText, sourceOffset, contextBefore, contextAfter);
    if (r4 !== -1) {
      return r4;
    }
  }

  return -1;
}

/** Runs passes 1–3 for a given candidate text string. */
function _relocateWithText(
  source: string,
  text: string,
  sourceOffset: number,
  contextBefore: string,
  contextAfter: string,
): number {
  // ── Pass 1: exact offset ─────────────────────────────────────────────────
  if (
    sourceOffset >= 0 &&
    sourceOffset + text.length <= source.length &&
    source.slice(sourceOffset, sourceOffset + text.length) === text
  ) {
    return sourceOffset;
  }

  // ── Pass 2: context string search ────────────────────────────────────────
  const fullContext = contextBefore + text + contextAfter;
  if (fullContext.length > text.length) {
    const ctxIdx = source.indexOf(fullContext);
    if (ctxIdx !== -1) {
      return ctxIdx + contextBefore.length;
    }

    if (contextBefore.length > 0) {
      const leftIdx = source.indexOf(contextBefore + text);
      if (leftIdx !== -1) {
        return leftIdx + contextBefore.length;
      }
    }

    if (contextAfter.length > 0) {
      const rightIdx = source.indexOf(text + contextAfter);
      if (rightIdx !== -1) {
        return rightIdx;
      }
    }
  }

  // ── Pass 3: overlap scoring ───────────────────────────────────────────────
  let bestOffset = -1;
  let bestScore = -1;
  let searchFrom = 0;
  let occurrenceCount = 0;

  while (true) {
    const idx = source.indexOf(text, searchFrom);
    if (idx === -1) break;
    occurrenceCount++;

    const actualBefore = source.slice(Math.max(0, idx - 40), idx);
    const actualAfter = source.slice(idx + text.length, idx + text.length + 40);

    const score =
      _suffixOverlap(actualBefore, contextBefore) +
      _prefixOverlap(actualAfter, contextAfter);


    if (score > bestScore) {
      bestScore = score;
      bestOffset = idx;
    }

    searchFrom = idx + 1;
  }


  if (bestScore > 0 || (bestOffset !== -1 && bestScore === 0)) return bestOffset;

  // ── Pass 5: stripped/fuzzy search ────────────────────────────────────────
  // Handles anchor.text (rendered form, no inline markers) against raw source
  // that contains backtick code spans, asterisks, etc.
  let sn = 0;
  while (true) {
    const found = findInStrippedSource(source, text, sn);
    if (found === null) break;
    const actualBefore = source.slice(Math.max(0, found.offset - 40), found.offset);
    const actualAfter = source.slice(
      found.offset + found.sourceText.length,
      found.offset + found.sourceText.length + 40,
    );
    const score = _suffixOverlap(actualBefore, contextBefore) + _prefixOverlap(actualAfter, contextAfter);
    if (score > bestScore) {
      bestScore = score;
      bestOffset = found.offset;
    }
    sn++;
  }


  return bestScore >= 0 && bestOffset !== -1 ? bestOffset : -1;
}

/**
 * Reverse markdown-it typographer transformations: convert rendered Unicode
 * punctuation back to the ASCII sequences the source file contains.
 */
function _reverseTypographer(text: string): string {
  return text
    .replace(/\u2018|\u2019/g, "'") // ' ' → straight apostrophe
    .replace(/\u201C|\u201D/g, '"') // " " → straight double quote
    .replace(/\u2014/g, '---') // — (em dash) → triple hyphen
    .replace(/\u2013/g, '--') // – (en dash) → double hyphen
    .replace(/\u2026/g, '...'); // … → three dots
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Count the length of the longest common suffix of `a` and `b`.
 * Used to score contextBefore similarity.
 */
function _suffixOverlap(a: string, b: string): number {
  let score = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 1; i <= len; i++) {
    if (a[a.length - i] === b[b.length - i]) {
      score++;
    } else {
      break;
    }
  }
  return score;
}

/**
 * Count the length of the longest common prefix of `a` and `b`.
 * Used to score contextAfter similarity.
 */
function _prefixOverlap(a: string, b: string): number {
  let score = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] === b[i]) {
      score++;
    } else {
      break;
    }
  }
  return score;
}

/**
 * when `relocateAnchor` fails because the anchored passage was
 * rewritten, estimate where the comment belongs. Short windows of the anchor
 * text and of its stored context vote for the source line they still occur
 * in; the line with the most votes wins. Without votes it returns the stored
 * offset, or -1 when `useStored` is false or the source is empty.
 */
export function approximateAnchor(source: string, anchor: CommentAnchor, useStored = true): number {
  if (source.length === 0) return -1;
  const W = 8;
  const stored = Math.min(Math.max(anchor.sourceOffset, 0), source.length - 1);
  const votes = new Map<number, number>();
  const parts: Array<[string, number]> = [
    [anchor.text, 2], [anchor.contextBefore, 1], [anchor.contextAfter, 1],
  ];
  for (const [part, weight] of parts) {
    for (let i = 0; i + W <= part.length; i++) {
      const w = part.slice(i, i + W);
      if (w.trim().length < W - 2 || w.includes('\n')) continue;
      const pos = source.indexOf(w);
      if (pos === -1 || source.indexOf(w, pos + 1) !== -1) continue;
      const lineStart = source.lastIndexOf('\n', pos - 1) + 1;
      votes.set(lineStart, (votes.get(lineStart) ?? 0) + weight);
    }
  }
  let best = -1;
  let bestScore = 0;
  for (const [lineStart, score] of votes) {
    if (score > bestScore ||
        (score === bestScore && Math.abs(lineStart - stored) < Math.abs(best - stored))) {
      best = lineStart;
      bestScore = score;
    }
  }
  return best !== -1 ? best : useStored ? stored : -1;
}
