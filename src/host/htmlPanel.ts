// src/host/htmlPanel.ts
// HTML files with memos beside them. Slides made by Marp are shown as they are presented, and their memos are
// those of the Markdown file of the same name: that is the file to change, and they stay when the HTML is made
// again. Without that file, and for any other page, the memos are kept in a memo file of the HTML itself.

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { Comment, CommentAnchor, Sidecar } from '../core/types.js';
import { createComment, deleteComment, updateComment } from '../core/comment.js';
import { decodeHtml, framePage, inlineLocal, isMarpHtml, usesNetwork } from '../core/htmlPage.js';
import { tr } from '../core/l10n.js';
import { getSidecarPath, readSidecar, writeSidecar } from '../core/sidecar.js';
import { isMarpDeck, renderSlides } from '../core/slides.js';
import { prepareWorkspace } from './gitignore.js';
import { slideMarks, sourceAnchor } from './previewPanel.js';

export const HTML_VIEW = 'marginMemo.html';
export const isHtmlFile = (p: string): boolean => /\.html?$/i.test(p);

/** The slides note their number in the address, which a sandboxed frame does not allow. */
const QUIET = '<script>for(const k of["replaceState","pushState"]){const f=history[k];history[k]=function(...a){try{f.apply(history,a)}catch{}}}</script>';

export class HtmlPanel {
  private readonly _file: string;
  private readonly _md: string;
  private readonly _sidecar: string;
  /** Memos of the HTML itself. */
  private readonly _own: string;
  private _page = '';
  private _marp = false;
  /** Whether new memos go to the Markdown file. */
  private _toMd = false;
  private _source = '';
  private _closed = false;
  private _timer: ReturnType<typeof setTimeout> | undefined;
  private _work: Promise<void> = Promise.resolve();

  static register(context: vscode.ExtensionContext): vscode.Disposable {
    return vscode.window.registerCustomEditorProvider(HTML_VIEW, {
      openCustomDocument: (uri: vscode.Uri) => ({ uri, dispose: () => undefined }),
      resolveCustomEditor: (doc: vscode.CustomDocument, panel: vscode.WebviewPanel) => { new HtmlPanel(context, panel, doc.uri); },
    } as vscode.CustomReadonlyEditorProvider, { webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: false });
  }

  private constructor(private readonly _context: vscode.ExtensionContext, private readonly _panel: vscode.WebviewPanel, uri: vscode.Uri) {
    this._file = uri.fsPath;
    this._md = this._file.replace(/\.html?$/i, '.md');
    this._sidecar = getSidecarPath(this._md);
    this._own = getSidecarPath(this._file);
    const web = _panel.webview;
    web.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(_context.extensionUri, 'out', 'webview')] };
    const sub = web.onDidReceiveMessage((m: Record<string, unknown>) => {
      this._work = this._work.then(() => this._handle(m)).catch((e: unknown) => {
        void vscode.window.showErrorMessage(tr('The memo could not be saved. ', '메모를 저장하지 못했습니다. ') + (e instanceof Error ? e.message : String(e)));
      });
    });
    // Polling: file events are unreliable on cloud drives.
    const changed = (a: fs.Stats, b: fs.Stats): boolean => a.mtimeMs !== b.mtimeMs || a.size !== b.size;
    const onHtml = (a: fs.Stats, b: fs.Stats): void => {
      if (!changed(a, b) || !a.size) return;
      if (this._timer) clearTimeout(this._timer);
      this._timer = setTimeout(() => { void this._changed(); }, 600);
    };
    const onMd = (a: fs.Stats, b: fs.Stats): void => { if (changed(a, b)) void this._sendMemos(); };
    fs.watchFile(this._file, { interval: 1000 }, onHtml);
    fs.watchFile(this._md, { interval: 1000 }, onMd);
    fs.watchFile(this._sidecar, { interval: 1000 }, onMd);
    fs.watchFile(this._own, { interval: 1000 }, onMd);
    _panel.onDidDispose(() => {
      this._closed = true;
      if (this._timer) clearTimeout(this._timer);
      fs.unwatchFile(this._file, onHtml);
      fs.unwatchFile(this._md, onMd);
      fs.unwatchFile(this._sidecar, onMd);
      fs.unwatchFile(this._own, onMd);
      sub.dispose();
    });
    web.html = this._html();
  }

  private _post(m: unknown): void { if (!this._closed) void this._panel.webview.postMessage(m); }
  private _error(text: string): void { this._post({ type: 'error', text }); }

  private async _readPage(): Promise<void> {
    this._page = decodeHtml(await fs.promises.readFile(this._file));
    this._marp = isMarpHtml(this._page);
  }

  private async _changed(): Promise<void> {
    try {
      const was = this._marp;
      await this._readPage();
      if (was !== this._marp) await this._sendMemos();
      await this._sendHtml();
    } catch (e) { this._error(String(e)); }
  }

  private async _sendHtml(): Promise<void> {
    const script = await fs.promises.readFile(vscode.Uri.joinPath(this._context.extensionUri, 'out', 'webview', 'deckFrame.js').fsPath, 'utf8');
    const page = await inlineLocal(this._page, path.dirname(this._file));
    const html = framePage(page, QUIET, `<script>${script.replace(/<\/script/gi, '<\\/script')}</script>`);
    if (html !== undefined) this._post({ type: 'html', html, cut: usesNetwork(page) });
  }

  private async _sendMemos(): Promise<void> {
    const source = this._marp ? await fs.promises.readFile(this._md, 'utf8').catch(() => undefined) : undefined;
    this._toMd = source !== undefined && isMarpDeck(source);
    this._source = this._toMd ? source as string : '';
    const own = (await readSidecar(this._own)).comments.map((memo) => ({ memo, line: -1, col: 0, own: true }));
    const comments = this._toMd ? (await readSidecar(this._sidecar)).comments : [];
    const at = new Map(slideMarks(this._source, comments).map((m) => [m.id, m]));
    const memos = comments.map((memo) => ({ memo, line: at.get(memo.id)?.line ?? -1, col: at.get(memo.id)?.col ?? 0 }));
    // Only the text and the lines are used, so the theme does not matter.
    this._post({ type: 'memos', md: this._toMd, source: this._source, rendered: this._toMd ? renderSlides(this._source, [], true).html : '', memos: [...memos, ...own] });
  }

  private async _change(own: boolean, make: (s: Sidecar) => Sidecar): Promise<void> {
    const file = own ? this._own : this._sidecar;
    const after = make(await readSidecar(file));
    await prepareWorkspace(file);
    await writeSidecar(file, after);
    await this._sendMemos();
  }

  private async _handle(m: Record<string, unknown>): Promise<void> {
    switch (m['type']) {
      case 'ready':
        try { await this._readPage(); await this._sendMemos(); await this._sendHtml(); } catch (e) { this._error(String(e)); }
        break;
      case 'add': {
        // Where it goes was decided when the page was sent; the anchor says which it is.
        const anchor = m['anchor'] ? m['anchor'] as CommentAnchor : sourceAnchor(this._source, String(m['text']), Number(m['nth']), Number(m['line']));
        if (!anchor) throw new Error(tr('Its place was not found in the Markdown file.', '마크다운 파일에서 해당 구절을 찾지 못했습니다.'));
        await this._change(!!m['anchor'], (s) => ({ ...s, comments: [...s.comments, createComment(anchor, String(m['body']))] }));
        break;
      }
      case 'update': await this._change(m['own'] === true, (s) => updateComment(s, String(m['id']), String(m['body']))); break;
      case 'delete': await this._change(m['own'] === true, (s) => deleteComment(s, String(m['id']))); break;
      case 'restore': {
        const memo = m['memo'] as Comment;
        await this._change(m['own'] === true, (s) => (s.comments.some((c) => c.id === memo.id) ? s : { ...s, comments: [...s.comments, memo] }));
        break;
      }
      case 'copy': await vscode.commands.executeCommand('marginMemo.copyFileComments', this._toMd ? { resourceUri: vscode.Uri.file(this._md), also: vscode.Uri.file(this._file) } : { resourceUri: vscode.Uri.file(this._file) }); break;
      case 'link': if (/^(https?|mailto):/i.test(String(m['url']))) await vscode.env.openExternal(vscode.Uri.parse(String(m['url']))); break;
      case 'openMd': await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(this._md), 'marginMemo.preview'); break;
    }
  }

  private _html(): string {
    const web = this._panel.webview;
    const uri = (f: string): string => web.asWebviewUri(vscode.Uri.joinPath(this._context.extensionUri, 'out', 'webview', f)).toString();
    const nonce = crypto.randomBytes(8).toString('hex');
    // The slides bring their own scripts and styles, and the frame they run in takes over this policy. They
    // get no network, and the sandbox keeps them away from this page and from VS Code.
    const csp = `default-src 'none'; script-src ${web.cspSource} 'unsafe-inline'; style-src ${web.cspSource} 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:`;
    return `<!DOCTYPE html>
<html lang="${vscode.env.language.replace(/[^\w-]/g, '')}">
<head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><link rel="stylesheet" href="${uri('deck.css')}"></head>
<body data-kind="deck">
<div id="deck-bar" role="toolbar"></div>
<div id="deck-stage"><div id="deck-left"><iframe id="deck" name="deck-${nonce}" sandbox="allow-scripts" title="HTML"></iframe><button id="deck-offer" type="button" hidden></button><div id="deck-message" hidden></div></div><div id="deck-memos"></div></div>
<script src="${uri('deck.js')}"></script>
</body></html>`;
  }
}
