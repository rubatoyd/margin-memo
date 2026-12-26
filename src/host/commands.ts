// src/host/commands.ts
// VS Code command handlers for:
//   marginMemo.copyAndSave    — assemble prompt, copy to clipboard, write revision file
//   marginMemo.deleteAllComments — confirm then clear all sidecars workspace-wide
//   marginMemo.deleteRevision — confirm then delete a single revision file

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { assembleReviewPrompt } from '../core/prompt.js';
import { writeRevisionFile } from '../core/revision.js';
import { tr } from '../core/l10n.js';
import { clearSidecar, getSidecarPath, readSidecar } from '../core/sidecar.js';
import { prepareWorkspace } from './gitignore.js';
import { CommentPreviewPanel } from './previewPanel.js';
import { WordPanel, pagedView } from './wordPanel.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Derive the .md filename from a sidecar path (.{filename}.comments.json). */
function mdFilenameFromSidecar(sidecarFsPath: string): string {
  const base = path.basename(sidecarFsPath); // .file.md.comments.json
  return base.slice(1).replace(/\.comments\.json$/, ''); // file.md
}

/** markdown text for location info in the prompt; undefined if unreadable. */
function readSourceIfAny(mdFsPath: string): string | undefined {
  if (pagedView(mdFsPath)) return undefined;
  try {
    return fs.readFileSync(mdFsPath, 'utf8');
  } catch {
    return undefined;
  }
}

/** Word documents and PDF files: the Markdown file of the same name beside it or one folder up. */
function markdownOrigin(file: string): string | undefined {
  if (!pagedView(file)) return undefined;
  const dir = path.dirname(file);
  const name = `${path.basename(file, path.extname(file))}.md`;
  const found = [path.join(dir, name), path.join(path.dirname(dir), name)].find((p) => fs.existsSync(p));
  return found && vscode.workspace.asRelativePath(found);
}

// ── marginMemo.copyAndSave ───────────────────────────────────────────────────────

export async function copyAndSave(): Promise<void> {
  const workspaceFolders = vscode.workspace.workspaceFolders;
  if (!workspaceFolders || workspaceFolders.length === 0) {
    vscode.window.showInformationMessage(tr('Open a folder first.', '먼저 폴더를 여세요.'));
    return;
  }

  const workspaceRoot = workspaceFolders[0].uri.fsPath;

  // Find all sidecar files in the workspace
  const sidecarUris = await vscode.workspace.findFiles('**/.*.comments.json', null);

  // For each sidecar, read comments only (no .md file content needed)
  const fileInputs = await Promise.all(
    sidecarUris.map(async (uri) => {
      const sidecar = await readSidecar(uri.fsPath);
      const filename = mdFilenameFromSidecar(uri.fsPath);
      return {
        filename,
        comments: sidecar.comments,
        source: readSourceIfAny(path.join(path.dirname(uri.fsPath), filename)),
        madeFrom: markdownOrigin(path.join(path.dirname(uri.fsPath), filename)),
      };
    }),
  );

  // Guard: no comments anywhere
  const hasComments = fileInputs.some((f) => f.comments.length > 0);
  if (!hasComments) {
    vscode.window.showInformationMessage(tr('There are no memos.', '메모가 없습니다.'));
    return;
  }

  const prompt = assembleReviewPrompt(fileInputs);

  // Write revision file
  const revisionsDir = path.join(workspaceRoot, 'CommentRevisions');
  let revisionPath: string;
  try {
    await prepareWorkspace(revisionsDir);
    const result = await writeRevisionFile(revisionsDir, prompt);
    revisionPath = result.path;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(
      tr(`Could not write to ${revisionsDir}: ${msg}`, `${revisionsDir}에 기록 파일을 쓰지 못했습니다. ${msg}`),
    );
    return;
  }

  // Copy to clipboard
  await vscode.env.clipboard.writeText(prompt);

  vscode.window.showInformationMessage(
    tr(`All memos copied, and saved to ${path.relative(workspaceRoot, revisionPath)}`, `메모를 모두 복사하고 ${path.relative(workspaceRoot, revisionPath)}에 저장했습니다.`),
  );
}

// ── marginMemo.deleteRevision ────────────────────────────────────────────────────

export async function deleteRevision(item: { filePath: string }): Promise<void> {
  const del = tr('Delete', '지우기');
  const answer = await vscode.window.showWarningMessage(
    tr(`Delete ${path.basename(item.filePath)}?`, `${path.basename(item.filePath)}을(를) 지울까요?`),
    { modal: true },
    del,
  );

  if (answer !== del) {
    return;
  }

  await fs.promises.unlink(item.filePath);
}

// ── marginMemo.copyFileComments ──────────────────────────────────────────────────

export async function copyFileComments(item: { resourceUri: vscode.Uri }): Promise<void> {
  const workspaceFolders = vscode.workspace.workspaceFolders;
  if (!workspaceFolders || workspaceFolders.length === 0) {
    vscode.window.showInformationMessage(tr('Open a folder first.', '먼저 폴더를 여세요.'));
    return;
  }

  const workspaceRoot = workspaceFolders[0].uri.fsPath;
  const mdFilePath = item.resourceUri.fsPath;
  const sidecarPath = getSidecarPath(mdFilePath);
  const sidecar = await readSidecar(sidecarPath);

  if (sidecar.comments.length === 0) {
    vscode.window.showInformationMessage(tr('There are no memos in this file.', '이 파일에 메모가 없습니다.'));
    return;
  }

  const prompt = assembleReviewPrompt([
    {
      filename: path.basename(mdFilePath),
      comments: sidecar.comments,
      source: readSourceIfAny(mdFilePath),
      madeFrom: markdownOrigin(mdFilePath),
    },
  ]);

  const revisionsDir = path.join(workspaceRoot, 'CommentRevisions');
  let revisionPath: string;
  try {
    await prepareWorkspace(revisionsDir);
    const result = await writeRevisionFile(revisionsDir, prompt);
    revisionPath = result.path;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(
      tr(`Could not write to ${revisionsDir}: ${msg}`, `${revisionsDir}에 기록 파일을 쓰지 못했습니다. ${msg}`),
    );
    return;
  }

  await vscode.env.clipboard.writeText(prompt);

  vscode.window.showInformationMessage(
    tr(`Memos of ${path.basename(mdFilePath)} copied, and saved to ${path.relative(workspaceRoot, revisionPath)}`, `${path.basename(mdFilePath)}의 메모를 복사하고 ${path.relative(workspaceRoot, revisionPath)}에 저장했습니다.`),
  );
}

// ── marginMemo.deleteFileComments ────────────────────────────────────────────────

export async function deleteFileComments(item: { resourceUri: vscode.Uri }): Promise<void> {
  const mdFilePath = item.resourceUri.fsPath;
  const filename = path.basename(mdFilePath);

  const del = tr('Delete', '지우기');
  const answer = await vscode.window.showWarningMessage(
    tr(`Delete all memos in ${filename}?`, `${filename}의 메모를 모두 지울까요?`),
    { modal: true },
    del,
  );

  if (answer !== del) {
    return;
  }

  await clearSidecar(getSidecarPath(mdFilePath));
  await CommentPreviewPanel.refresh();
  await WordPanel.refresh();

  vscode.window.showInformationMessage(tr(`Deleted all memos in ${filename}.`, `${filename}의 메모를 모두 지웠습니다.`));
}

// ── marginMemo.deleteAllComments ─────────────────────────────────────────────────

export async function deleteAllComments(): Promise<void> {
  const del = tr('Delete All', '모두 지우기');
  const answer = await vscode.window.showWarningMessage(
    tr('Delete all memos in all files? This cannot be undone. Copy and save them first if you need them.',
      '모든 파일의 메모를 다 지울까요? 되살릴 수 없습니다. 필요하면 먼저 복사해 저장하세요.'),
    { modal: true },
    del,
  );

  if (answer !== del) {
    return;
  }

  const sidecarUris = await vscode.workspace.findFiles('**/.*.comments.json', null);

  await Promise.all(sidecarUris.map((uri) => clearSidecar(uri.fsPath)));

  // Refresh the active preview so highlights and gutter cards disappear immediately
  await CommentPreviewPanel.refresh();
  await WordPanel.refresh();

  vscode.window.showInformationMessage(
    tr(`Deleted all memos (${sidecarUris.length} files).`, `메모를 모두 지웠습니다(파일 ${sidecarUris.length}개).`),
  );
}
