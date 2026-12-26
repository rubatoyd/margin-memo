import * as vscode from 'vscode';
import { copyAndSave, copyFileComments, deleteAllComments, deleteFileComments, deleteRevision } from './commands.js';
import { MarkdownFileTree } from './fileTree.js';
import { RevisionTreeProvider } from './revisionsTree.js';
import { CommentPreviewPanel } from './previewPanel.js';
import { HtmlPanel } from './htmlPanel.js';
import { WordPanel, pagedView } from './wordPanel.js';
import { setLanguage, tr } from '../core/l10n.js';

export function activate(context: vscode.ExtensionContext): void {
  setLanguage(vscode.env.language);
  // The side bar lists the files of the first folder; without a folder, a single
  // file still opens in the preview.
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (workspaceRoot) {
    const fileTree = new MarkdownFileTree(workspaceRoot);
    const history = new RevisionTreeProvider(workspaceRoot);
    context.subscriptions.push(
      fileTree,
      history,
      vscode.window.registerTreeDataProvider('marginMemo.files', fileTree),
      vscode.window.registerTreeDataProvider('marginMemo.history', history),
    );
  }

  // marginMemo.openPreview — opens/reveals the preview panel for a given .md file
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'marginMemo.openPreview',
      (uri?: vscode.Uri) => {
        const filePath = uri?.fsPath;
        const view = uri && pagedView(uri.fsPath);
        if (view) {
          void vscode.commands.executeCommand('vscode.openWith', uri, view);
          return;
        }
        CommentPreviewPanel.createOrShow(context, filePath);
      },
    ),
  );

  // open the comment preview for the current markdown file,
  // beside the editor, without going through the Comment sidebar.
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'marginMemo.openPreviewToSide',
      (uri?: vscode.Uri) => {
        const target = uri ?? vscode.window.activeTextEditor?.document.uri;
        const view = target && pagedView(target.fsPath);
        if (view) {
          void vscode.commands.executeCommand('vscode.openWith', target, view, vscode.ViewColumn.Beside);
          return;
        }
        if (!target || target.scheme !== 'file' || !/\.(md|markdown)$/i.test(target.fsPath)) {
          void vscode.window.showInformationMessage(tr('Open a Markdown file first.', '먼저 마크다운 파일을 여세요.'));
          return;
        }
        CommentPreviewPanel.createOrShow(context, target.fsPath, true);
      },
    ),
  );

  // accept outside changes in the current file, or in all files.
  context.subscriptions.push(
    vscode.commands.registerCommand('marginMemo.acceptAllChanges', (uri?: vscode.Uri) => {
      const doc = uri ?? vscode.window.activeTextEditor?.document.uri;
      const file = doc?.scheme === 'file' && /\.(md|markdown)$/i.test(doc.fsPath)
        ? doc.fsPath
        : CommentPreviewPanel.activeFilePath;
      if (!file) {
        void vscode.window.showInformationMessage(tr('Open a Markdown file first.', '먼저 마크다운 파일을 여세요.'));
        return;
      }
      CommentPreviewPanel.acceptAllInFile(context, file);
    }),
    vscode.commands.registerCommand('marginMemo.acceptAllChangesInAllFiles', () => {
      void CommentPreviewPanel.acceptAllInAllFiles(context);
    }),
  );

  // list "Comment Preview" in the editor picker for markdown files.
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(
      'marginMemo.preview',
      {
        resolveCustomTextEditor(document: vscode.TextDocument, panel: vscode.WebviewPanel): void {
          CommentPreviewPanel.adopt(context, panel, document.uri.fsPath);
        },
      },
      { webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: false },
    ),
  );

  // PDF files, and Word and Hangul documents laid out by the installed programs.
  context.subscriptions.push(WordPanel.register(context), HtmlPanel.register(context));

  // marginMemo.copyAndSave — assemble prompt from all commented files, copy + save (US3)
  context.subscriptions.push(
    vscode.commands.registerCommand('marginMemo.copyAndSave', () => {
      void copyAndSave();
    }),
  );

  // marginMemo.deleteAllComments — confirm then clear all sidecars workspace-wide (US4)
  context.subscriptions.push(
    vscode.commands.registerCommand('marginMemo.deleteAllComments', () => {
      void deleteAllComments();
    }),
  );

  // marginMemo.copyFileComments — copy & save comments for a single file
  context.subscriptions.push(
    vscode.commands.registerCommand('marginMemo.copyFileComments', (item) => {
      void copyFileComments(item);
    }),
  );

  // marginMemo.deleteFileComments — confirm then clear a single file's sidecar
  context.subscriptions.push(
    vscode.commands.registerCommand('marginMemo.deleteFileComments', (item) => {
      void deleteFileComments(item);
    }),
  );

  // marginMemo.deleteRevision — confirm then delete a single revision file
  context.subscriptions.push(
    vscode.commands.registerCommand('marginMemo.deleteRevision', (item) => {
      void deleteRevision(item);
    }),
  );
}

export function deactivate(): void {
  // Disposables are cleaned up via context.subscriptions in activate()
}
