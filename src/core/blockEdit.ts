// src/core/blockEdit.ts
// write preview edits back by replacing only the source lines of
// the blocks that changed. Zero vscode imports: platform-agnostic.

export interface BlockEdit {
  /** 0-based first line of the range to replace. */
  start: number;
  /** 0-based line after the range (start === end inserts before `start`). */
  end: number;
  /** Replacement markdown; '' deletes the range. Lines separated by \n. */
  text: string;
}

/**
 * Apply `edits` to `source` and return the new text. Lines outside the edited
 * ranges are returned byte-for-byte; the file's line ending is kept. A blank
 * line is kept between replaced text and its neighbours.
 * Throws if a range is out of bounds or two ranges overlap.
 */
export function applyBlockEdits(source: string, edits: BlockEdit[]): string {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source.split(/\r?\n/);
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);

  let limit = lines.length;
  for (const edit of sorted) {
    const { start } = edit;
    let { end } = edit;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > limit) {
      throw new Error(`invalid or overlapping line range ${start}-${end}`);
    }
    limit = start;

    // Leave blank lines that trail the block where they are.
    while (end > start && lines[end - 1].trim() === '') end--;

    const replacement = edit.text === '' ? [] : edit.text.split('\n');
    if (replacement.length > 0) {
      if (start > 0 && lines[start - 1].trim() !== '') replacement.unshift('');
      if (end < lines.length && lines[end].trim() !== '') replacement.push('');
    }
    lines.splice(start, end - start, ...replacement);
  }
  return lines.join(eol);
}

/**
 * the file changed after the preview was rendered from `base`.
 * Move each edit to the place its block has in `current`. An edit can move
 * only if the lines it replaces are unchanged and occur exactly once in
 * `current`; an insertion is placed by the unchanged line after (or before) it.
 * Returns the moved edits, or null when any edit cannot be placed safely.
 */
export function rebaseBlockEdits(base: string, current: string, edits: BlockEdit[]): BlockEdit[] | null {
  const baseLines = base.split(/\r?\n/);
  const curLines = current.split(/\r?\n/);
  const findAll = (block: string[]): number[] => {
    const found: number[] = [];
    for (let i = 0; i + block.length <= curLines.length; i++) {
      let same = true;
      for (let j = 0; j < block.length; j++) {
        if (curLines[i + j] !== block[j]) { same = false; break; }
      }
      if (same) found.push(i);
    }
    return found;
  };
  const uniqueLine = (line: string): number => {
    if (line.trim() === '') return -1;
    if (baseLines.filter((l) => l === line).length !== 1) return -1;
    const at = findAll([line]);
    return at.length === 1 ? at[0] : -1;
  };

  const moved: BlockEdit[] = [];
  for (const edit of edits) {
    const { start } = edit;
    let { end } = edit;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > baseLines.length) {
      return null;
    }
    while (end > start && baseLines[end - 1].trim() === '') end--;
    if (end > start) {
      const at = findAll(baseLines.slice(start, end));
      if (at.length !== 1) return null;
      moved.push({ start: at[0], end: at[0] + (end - start), text: edit.text });
      continue;
    }
    // Insertion: anchor on the nearest non-blank line after, else before.
    let next = start;
    while (next < baseLines.length && baseLines[next].trim() === '') next++;
    let prev = start - 1;
    while (prev >= 0 && baseLines[prev].trim() === '') prev--;
    const nextAt = next < baseLines.length ? uniqueLine(baseLines[next]) : -1;
    const prevAt = prev >= 0 ? uniqueLine(baseLines[prev]) : -1;
    if (nextAt !== -1) moved.push({ start: nextAt, end: nextAt, text: edit.text });
    else if (prevAt !== -1) moved.push({ start: prevAt + 1, end: prevAt + 1, text: edit.text });
    else return null;
  }
  // Reject overlapping or reordered results.
  const sorted = [...moved].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].start < sorted[i - 1].end) return null;
  }
  return moved;
}
