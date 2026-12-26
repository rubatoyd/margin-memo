// src/core/prompt.ts
// Assembles the structured AI-review prompt from one or more commented files.
// Zero vscode imports: platform-agnostic.

import type { Comment } from './types.js';
import { relocateAnchor, approximateAnchor } from './anchor.js';

export interface FileInput {
  filename: string;
  comments: Comment[];
  /** current markdown text, used to report where each anchor is. */
  source?: string;
  /** Word or PDF file: a Markdown file of the same name it may be made from. */
  madeFrom?: string;
}

const PREAMBLE =
  'Please review all the comments below and make the ' +
  'necessary changes to the documents mentioned. Each comment is anchored to a specific text excerpt, ' +
  'with its line number (page number for Word, Hangul and PDF files) and the nearest heading above it where they could be determined ' +
  '(line numbers refer to the file before any of these edits) — ' +
  'use the anchor to locate the passage in the documents and apply the suggested edits. ' +
  'If you identify any conflicts or contradictions in the direction of my comments, ' +
  'do not attempt to resolve them silently — instead, highlight the conflict and ask me ' +
  'open-ended questions so I can decide which direction to go. ' +
  'Edit only the passages the comments point to, and leave the rest of each document unchanged.' +
  '\n\n---\n\n';

/**
 * Build a structured prompt from all files that have comments.
 * Files with zero comments are silently skipped.
 * Returns an empty string if every file has zero comments.
 *
 * Output format:
 *   {PREAMBLE}
 *
 *   # File: {filename}
 *
 *   **Anchor:** {anchor.text}
 *   **Comment:** {body}
 *
 *   (repeated per comment)
 *
 * Files are separated by "\n\n---\n\n".
 */
/**
 * "line N, under "## Heading"" for a comment, or '' when the
 * source is unknown or the anchor can no longer be found in it.
 */
export function describeLocation(source: string | undefined, comment: Comment): string {
  const { page, heading: under } = comment.anchor;
  if (page !== undefined) return under ? `page ${page}, under "${under}"` : `page ${page}`;
  if (source === undefined) return '';
  let offset = relocateAnchor(source, comment.anchor);
  let note = '';
  if (offset < 0) {
    offset = approximateAnchor(source, comment.anchor, false);
    if (offset < 0) return '';
    note = ' (the anchored text has since been rewritten; this is the nearest location)';
  }
  const lines = source.slice(0, offset).split('\n');
  let heading = '';
  let inFence = false;
  for (const raw of lines) {
    const line = raw.replace(/\r$/, '');
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (!inFence && /^#{1,6}\s+\S/.test(line)) heading = line.trim();
  }
  return (heading ? `line ${lines.length}, under "${heading}"` : `line ${lines.length}`) + note;
}

export function assembleReviewPrompt(files: FileInput[]): string {
  const sections: string[] = [];

  for (const file of files) {
    if (file.comments.length === 0) continue;

    const commentLines = file.comments
      .map((c) => {
        const where = describeLocation(file.source, c);
        return (where ? `**Location:** ${where}\n` : '') +
          `**Anchor:** ${c.anchor.text}\n**Comment:** ${c.body}`;
      })
      .join('\n\n');

    const origin = file.madeFrom
      ? `**Note:** There is a Markdown file of the same name, ${file.madeFrom}. If this document is made from it, edit that file and build the document again.\n\n`
      : '';
    sections.push(`# File: ${file.filename}\n\n${origin}${commentLines}`);
  }

  if (sections.length === 0) return '';

  return PREAMBLE + sections.join('\n\n---\n\n');
}
