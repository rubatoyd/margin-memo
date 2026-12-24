// src/host/gitignore.ts
// Keeps the extension's data files (memo files and saved copies) out of the
// Explorer and out of git. Runs when the first memo is saved in a workspace, never
// just because a Markdown file was opened, and each part has a setting.

import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';

const MARKER = '# Margin Memo: memo files';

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
async function ensureGitignore(workspaceRoot: string): Promise<void> {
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
      console.warn(`[margin-memo] Failed to read ${gitignorePath}:`, err);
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
    console.warn(`[margin-memo] Failed to update ${gitignorePath}:`, err);
  }
}

const _done = new Set<string>();

/**
 * Hide and ignore the data files of the workspace that holds `file`.
 * Never throws: a memo is saved even when this cannot be done.
 */
export async function prepareWorkspace(file: string): Promise<void> {
  try {
    await _prepare(file);
  } catch (err: unknown) {
    console.warn('[margin-memo] Could not hide or ignore the memo files:', err);
  }
}

async function _prepare(file: string): Promise<void> {
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file));
  if (!folder || _done.has(folder.uri.fsPath)) return;
  _done.add(folder.uri.fsPath);
  const settings = vscode.workspace.getConfiguration('marginMemo', folder.uri);

  if (settings.get<boolean>('addToGitignore', true)) await ensureGitignore(folder.uri.fsPath);

  if (settings.get<boolean>('hideDataFiles', true)) {
    const files = vscode.workspace.getConfiguration('files');
    const seen = files.get<Record<string, boolean>>('exclude') ?? {};
    const missing = PATTERNS.filter((p) => !(p in seen));
    if (missing.length > 0) {
      const own = files.inspect<Record<string, boolean>>('exclude')?.workspaceValue ?? {};
      const next = { ...own, ...Object.fromEntries(missing.map((p) => [p, true])) };
      await files.update('exclude', next, vscode.ConfigurationTarget.Workspace);
    }
  }
}
