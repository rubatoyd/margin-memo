// src/core/types.ts
// Canonical TypeScript type definitions — imported by all core and host modules.
// Zero vscode imports: this file is platform-agnostic.

export interface CommentAnchor {
  text: string;
  sourceOffset: number;
  contextBefore: string;
  contextAfter: string;
}

export interface Comment {
  id: string;        // uuid v4
  anchor: CommentAnchor;
  body: string;
  createdAt: string; // ISO 8601
  /** Set for a memo kept inside a PDF, Word or Hangul file, in the format of that file. */
  native?: true;
  author?: string;
  /** PDF: where it is. 1-based page, and four corners (8 numbers) for each stretch of a line. */
  spot?: { page: number; quads: number[][] };
  /** PDF: its own mark is replaced by ours. */
  covered?: true;
}

/** A change to the memos inside a file. */
export type MemoEdit =
  | { add: Array<{ anchor: CommentAnchor; body: string; createdAt: string; author: string; spot?: Comment['spot'] }> }
  | { update: string; body: string }
  | { remove: string };

export interface Sidecar {
  version: 1;
  comments: Comment[];
}

export interface RevisionFileResult {
  path: string;          // absolute path of the written revision file
  revisionNumber: number;
}
