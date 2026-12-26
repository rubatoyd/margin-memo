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
import { isHtmlFile } from './htmlPanel.js';
import { pagedView } from './wordPanel.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Derive the .md filename from a sidecar path (.{filename}.comments.json). */
function mdFilenameFromSidecar(sidecarFsPath: string): string {
  const base = path.basename(sidecarFsPath); // .file.md.comments.json
  return base.slice(1).replace(/\.comments\.json$/, ''); // file.md
}

/** markdown text for location info in the prompt; undefined if unreadable. */
function readSourceIfAny(mdFsPath: string): string | undefined {
  if (isHtmlFile(mdFsPath)) return undefined;   // its lines say little, and the memos are placed by the shown text
  try {
    return fs.readFileSync(mdFsPath, 'utf8');
  } catch {
    return undefined;
  }
}

/** Memo files of Markdown and HTML documents. Memos of the other kinds are their readers' own, not a request to an agent. */
async function markdownSidecars(): Promise<vscode.Uri[]> {
  return (await vscode.workspace.findFiles('**/.*.comments.json', null)).filter((u) => { const f = mdFilenameFromSidecar(u.fsPath); return isHtmlFile(f) || !pagedView(f); });
}

const preamble = (): string | undefined => vscode.workspace.getConfiguration('marginMemo').get<string>('copyPrompt');

// ── marginMemo.copyAndSave ───────────────────────────────────────────────────────

export async function copyAndSave(): Promise<void> {
  const workspaceFolders = vscode.workspace.workspaceFolders;
  if (!workspaceFolders || workspaceFolders.length === 0) {
    vscode.window.showInformationMessage(tr('Open a folder first.', '먼저 폴더를 여세요.'));
    return;
  }

  const workspaceRoot = workspaceFolders[0].uri.fsPath;

  // Find all sidecar files in the workspace
  const sidecarUris = await markdownSidecars();

  // For each sidecar, read comments only (no .md file content needed)
  const fileInputs = await Promise.all(
    sidecarUris.map(async (uri) => {
      const sidecar = await readSidecar(uri.fsPath);
      const filename = mdFilenameFromSidecar(uri.fsPath);
      return {
        filename,
        comments: sidecar.comments,
        source: readSourceIfAny(path.join(path.dirname(uri.fsPath), filename)),
      };
    }),
  );

  // Guard: no comments anywhere
  const hasComments = fileInputs.some((f) => f.comments.length > 0);
  if (!hasComments) {
    vscode.window.showInformationMessage(tr('There are no memos.', '메모가 없습니다.'));
    return;
  }

  const prompt = assembleReviewPrompt(fileInputs, preamble());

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

/** `also`: another file whose memos go along. */
export async function copyFileComments(item: { resourceUri: vscode.Uri; also?: vscode.Uri }): Promise<void> {
  const workspaceFolders = vscode.workspace.workspaceFolders;
  if (!workspaceFolders || workspaceFolders.length === 0) {
    vscode.window.showInformationMessage(tr('Open a folder first.', '먼저 폴더를 여세요.'));
    return;
  }

  const workspaceRoot = workspaceFolders[0].uri.fsPath;
  const mdFilePath = item.resourceUri.fsPath;
  const files = [];
  for (const file of [mdFilePath, item.also?.fsPath]) {
    const comments = file ? (await readSidecar(getSidecarPath(file))).comments : [];
    if (file && comments.length) files.push({ filename: path.basename(file), comments, source: readSourceIfAny(file) });
  }

  if (files.length === 0) {
    vscode.window.showInformationMessage(tr('There are no memos in this file.', '이 파일에 메모가 없습니다.'));
    return;
  }

  const prompt = assembleReviewPrompt(files, preamble());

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

  vscode.window.showInformationMessage(tr(`Deleted all memos in ${filename}.`, `${filename}의 메모를 모두 지웠습니다.`));
}

// ── marginMemo.deleteAllComments ─────────────────────────────────────────────────

export async function deleteAllComments(): Promise<void> {
  const del = tr('Delete All', '모두 지우기');
  const answer = await vscode.window.showWarningMessage(
    tr('Delete the memos of all Markdown files? This cannot be undone. Copy and save them first if you need them.',
      '모든 마크다운 파일의 메모를 다 지울까요? 되살릴 수 없습니다. 필요하면 먼저 복사해 저장하세요.'),
    { modal: true },
    del,
  );

  if (answer !== del) {
    return;
  }

  const sidecarUris = await markdownSidecars();

  await Promise.all(sidecarUris.map((uri) => clearSidecar(uri.fsPath)));

  // Refresh the active preview so highlights and gutter cards disappear immediately
  await CommentPreviewPanel.refresh();

  vscode.window.showInformationMessage(
    tr(`Deleted all memos (${sidecarUris.length} files).`, `메모를 모두 지웠습니다(파일 ${sidecarUris.length}개).`),
  );
}
