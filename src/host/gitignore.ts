// src/host/gitignore.ts
// Keeps the workspace .gitignore in sync so the extension's local data
// (comment sidecars and saved revisions) never gets committed to the user's repo.

import * as fs from 'fs/promises';
import * as path from 'path';

const MARKER = '# Comment extension — local data (auto-added)';

/** Patterns the extension manages. Mirrors the files.exclude globs set on activation. */
const PATTERNS = ['CommentRevisions/', '**/.*.comments.json'];

function _isNodeError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

/**
 * Ensure `<workspaceRoot>/.gitignore` ignores the extension's local data files.
 *
 * Only acts when the workspace root is a git repository (a `.git` entry exists),
 * so it never creates a stray .gitignore in a non-git folder. Appends a small
 * managed block only when a pattern is missing; it's a no-op once present, so
 * it's safe to call on every activation.
 */
export async function ensureGitignore(workspaceRoot: string): Promise<void> {
  // Only manage .gitignore inside an actual git repo.
  try {
    await fs.access(path.join(workspaceRoot, '.git'));
  } catch {
    return;
  }

  const gitignorePath = path.join(workspaceRoot, '.gitignore');

  let existing = '';
  try {
    existing = await fs.readFile(gitignorePath, 'utf8');
  } catch (err: unknown) {
    if (!(_isNodeError(err) && err.code === 'ENOENT')) {
      console.warn(`[comment] Failed to read ${gitignorePath}:`, err);
      return;
    }
    // ENOENT — no .gitignore yet; we'll create one below.
  }

  // Match patterns as whole lines so a substring elsewhere doesn't fool us.
  const lines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const missing = PATTERNS.filter((p) => !lines.has(p));
  if (missing.length === 0) {
    return;
  }

  const needsLeadingNewline = existing.length > 0 && !existing.endsWith('\n');
  const block = `${needsLeadingNewline ? '\n' : ''}\n${MARKER}\n${missing.join('\n')}\n`;

  try {
    await fs.appendFile(gitignorePath, block, 'utf8');
  } catch (err: unknown) {
    console.warn(`[comment] Failed to update ${gitignorePath}:`, err);
  }
}
