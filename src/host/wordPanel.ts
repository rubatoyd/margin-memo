// src/host/wordPanel.ts
// PDF files, and Word and Hangul documents as their own programs lay them out, with memos in the margin.
// The text is read-only. Memos go into the file itself, in its own format; where that cannot be, into a
// memo file beside it.

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { Comment, CommentAnchor, MemoEdit, Sidecar } from '../core/types.js';
import { createComment, deleteComment, updateComment } from '../core/comment.js';
import { tr } from '../core/l10n.js';
import { memoWidth } from '../core/memoWidth.js';
import { getSidecarPath, readSidecar, writeSidecar } from '../core/sidecar.js';
import { prepareWorkspace } from './gitignore.js';
import { backup, editMemos, holdsMemos, memosIn, step, whyNot, type Step } from './memoFile.js';
import { layAhead } from './layAhead.js';
import { keepLayout, officeToPdf } from './wordConvert.js';

export const WORD_VIEW = 'marginMemo.word';
export const PDF_VIEW = 'marginMemo.pdf';
export const HWP_VIEW = 'marginMemo.hwp';
/** Whether the memo column is open, for every preview. */
const PANE_KEY = 'marginMemo.memoColumn';
/** Whether the table of contents is open, for every preview. */
const TOC_KEY = 'marginMemo.toc';
export const WIDTH_KEY = 'marginMemo.memoColumnWidth';
const VIEWS_KEY = 'marginMemo.views';
/** The laid-out copy each Word and Hangul file was last shown with. */
const LAID_KEY = 'marginMemo.laidOut';
export const isWordFile = (p: string): boolean => /\.(docx|docm|doc|rtf)$/i.test(p);
export const isHwpFile = (p: string): boolean => /\.hwpx?$/i.test(p);
export const isPdfFile = (p: string): boolean => /\.pdf$/i.test(p);
/** The editor for a file shown page by page; undefined for Markdown. */
export const pagedView = (p: string): string | undefined => (/\.html?$/i.test(p) ? 'marginMemo.html' : isPdfFile(p) ? PDF_VIEW : isWordFile(p) ? WORD_VIEW : isHwpFile(p) ? HWP_VIEW : undefined);

const stamp = (s: fs.Stats): string => `${s.mtimeMs}-${s.size}`;

type Msg = { type: string; [key: string]: unknown };
type Spot = Comment['spot'];
/** What a change did, to take it back. */
interface Past { sidecar?: { before: Sidecar; after: Sidecar }; undo?: Step; redo?: Step }

export class WordPanel {
  private readonly _file: string;
  private readonly _sidecar: string;
  private readonly _cache: vscode.Uri;
  /** When the steps of opening the file were reached, for the log. */
  private readonly _times = { open: Date.now(), read: 0, ready: 0 };
  private _closed = false;
  private _seq = 0;
  private _shown = '';
  private _timer: ReturnType<typeof setTimeout> | undefined;
  /** The first read, begun while the page of the editor is still being set up. */
  private _early: ReturnType<WordPanel['_read']> | undefined;
  private _slow = false;
  private _listening = false;
  private _undo: Past[] = [];
  private _redo: Past[] = [];
  /** The file as we last wrote it, not to be taken for a change from outside. */
  private _own = '';
  private _saved = false;
  /** Messages change the memo file one after another. */
  private _work: Promise<void> = Promise.resolve();

  private static _log: vscode.LogOutputChannel | undefined;

  static register(context: vscode.ExtensionContext): vscode.Disposable {
    WordPanel._log = vscode.window.createOutputChannel('Margin Memo', { log: true });
    const ahead = layAhead(() => Object.keys(context.globalState.get<Record<string, string>>(LAID_KEY, {})), vscode.Uri.joinPath(context.globalStorageUri, 'word').fsPath,
      vscode.Uri.joinPath(context.extensionUri, 'media', 'word').fsPath, (s) => WordPanel._log?.info(s));
    return vscode.Disposable.from(WordPanel._log, ahead, ...[WORD_VIEW, PDF_VIEW, HWP_VIEW].map((view) => vscode.window.registerCustomEditorProvider(view, {
      openCustomDocument: (uri: vscode.Uri) => ({ uri, dispose: () => undefined }),
      resolveCustomEditor: (doc: vscode.CustomDocument, panel: vscode.WebviewPanel) => { new WordPanel(context, panel, doc.uri); },
    } as vscode.CustomReadonlyEditorProvider, {
      webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: false,
    })));
  }

  private constructor(private readonly _context: vscode.ExtensionContext, private readonly _panel: vscode.WebviewPanel, private readonly _uri: vscode.Uri) {
    this._file = _uri.fsPath;
    this._sidecar = getSidecarPath(this._file);
    this._cache = vscode.Uri.joinPath(_context.globalStorageUri, 'word');
    const web = _panel.webview;
    web.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(_context.extensionUri, 'out', 'webview')] };
    const sub = web.onDidReceiveMessage((m: Msg) => {
      this._work = this._work.then(() => this._handle(m)).catch((e: unknown) => {
        void vscode.window.showErrorMessage(tr('The memo could not be saved. ', '메모를 저장하지 못했습니다. ') + (e instanceof Error ? e.message : String(e)));
      });
    });
    // Polling: file events are unreliable on cloud drives.
    const onDoc = (a: fs.Stats, b: fs.Stats): void => {
      if ((a.mtimeMs === b.mtimeMs && a.size === b.size) || stamp(b) === this._own) return;
      if (this._timer) clearTimeout(this._timer);
      this._timer = setTimeout(() => { void this._load(); }, 600);
    };
    const onMemos = (a: fs.Stats, b: fs.Stats): void => { if (a.mtimeMs !== b.mtimeMs) void this._sendMemos(); };
    if (_uri.scheme === 'file') {
      fs.watchFile(this._file, { interval: 1000 }, onDoc);
      fs.watchFile(this._sidecar, { interval: 1000 }, onMemos);
    }
    _panel.onDidDispose(() => {
      this._closed = true;
      if (this._timer) clearTimeout(this._timer);
      fs.unwatchFile(this._file, onDoc);
      fs.unwatchFile(this._sidecar, onMemos);
      sub.dispose();
    });
    if (_uri.scheme === 'file') {
      this._early = this._read();
      this._early.catch(() => undefined); // told by _load
    }
    web.html = this._html();
  }

  private _post(m: Msg): void { if (!this._closed) void this._panel.webview.postMessage(m); }

  /** The pages of the file as they are now; no data when they are the ones already shown. */
  private async _read(): Promise<{ key: string; data?: Uint8Array }> {
    let pdf = this._file;
    let version = '';
    if (isPdfFile(pdf)) {
      const s = await fs.promises.stat(pdf);
      version = `|${stamp(s)}`;
    } else {
      pdf = await officeToPdf(this._file, this._cache.fsPath, vscode.Uri.joinPath(this._context.extensionUri, 'media', 'word').fsPath, () => { this._slow = true; void this._showLast(); });
      this._slow = false;
    }
    const key = pdf + version;
    if (key === this._shown) return { key };
    // The bytes themselves: a webview may not read the storage folder of an
    // extension, nor every folder a document can be in.
    const data = new Uint8Array(await fs.promises.readFile(pdf));
    this._times.read ||= Date.now();
    return { key, data };
  }

  /** While a changed document is being laid out again, show the pages it had the last time. */
  private async _showLast(): Promise<void> {
    const last = this._context.globalState.get<Record<string, string>>(LAID_KEY, {})[this._file];
    if (!last || !this._listening || !this._slow || this._shown) return;
    const data = await fs.promises.readFile(path.join(this._cache.fsPath, path.basename(last))).catch(() => undefined);
    if (data && this._slow && !this._shown) this._post({ type: 'pdf', data: new Uint8Array(data), last: true });
  }

  private async _load(): Promise<void> {
    const n = ++this._seq;
    if (this._uri.scheme !== 'file') { this._post({ type: 'error', text: tr('Only files on this PC can be shown.', '이 PC에 있는 파일만 볼 수 있습니다.') }); return; }
    this._post({ type: 'busy' });
    try {
      const early = this._early;
      this._early = undefined;
      const { key, data } = await (early ?? this._read());
      if (n !== this._seq) return;
      // Memos first: the pages are drawn without the marks that ours replace.
      await this._sendMemos(isPdfFile(this._file) && data ? Buffer.from(data.buffer, data.byteOffset, data.length) : undefined);
      if (!data) { this._post({ type: 'idle' }); return; }
      this._shown = key;
      this._post({ type: 'pdf', data });
      if (!isPdfFile(this._file)) {
        const { [this._file]: _old, ...rest } = this._context.globalState.get<Record<string, string>>(LAID_KEY, {});
        await this._context.globalState.update(LAID_KEY, Object.fromEntries([...Object.entries(rest).slice(-29), [this._file, path.basename(key)]]));
      }
    } catch (e: unknown) {
      if (n === this._seq) this._post({ type: 'error', text: e instanceof Error ? e.message : String(e) });
    }
  }

  private async _sendMemos(data?: Buffer): Promise<void> {
    const { comments } = await readSidecar(this._sidecar);
    const inside = holdsMemos(this._file) ? memosIn(this._file, data ?? await fs.promises.readFile(this._file)) : [];
    this._post({ type: 'memos', comments: [...inside, ...comments], me: this._author() });
  }

  private _author(): string {
    return vscode.workspace.getConfiguration('marginMemo').get<string>('author')?.trim() || os.userInfo().username;
  }

  private _app(): string { return isPdfFile(this._file) ? tr('another program', '다른 프로그램') : isHwpFile(this._file) ? tr('Hwp', '한글') : 'Word'; }

  private _keep(p: Past): void {
    this._undo.push(p);
    // Each step of a Word or Hangul file holds the file.
    while (this._undo.length > (p.undo?.bytes ? 30 : 200)) this._undo.shift();
    this._redo = [];
  }

  /** After the file was written by us: it is not new, and its layout is the one on the screen. */
  private async _wrote(before: Buffer, after: Buffer): Promise<void> {
    const s = await fs.promises.stat(this._file);
    this._own = stamp(s);
    if (isPdfFile(this._file)) this._shown = `${this._file}|${this._own}`;
    else keepLayout(path.extname(this._file).toLowerCase(), before, after, this._cache.fsPath);
  }

  /** Change memos in the file. */
  private async _inside(edit: MemoEdit, sidecar?: Past['sidecar']): Promise<void> {
    const data = await fs.promises.readFile(this._file);
    if (!this._saved) await backup(this._file, data, vscode.Uri.joinPath(this._context.globalStorageUri, 'backup').fsPath);
    const { after, undo, redo } = await editMemos(this._file, data, edit);
    this._saved = true;
    await this._wrote(data, after);
    this._keep({ undo, redo, sidecar });
    if (sidecar) await writeSidecar(this._sidecar, sidecar.after);
    await this._sendMemos(after);
  }

  /** Change memos in the memo file beside the document. */
  private async _beside(make: (s: Sidecar) => Sidecar): Promise<void> {
    const before = await readSidecar(this._sidecar);
    const after = make(before);
    await prepareWorkspace(this._sidecar);
    await writeSidecar(this._sidecar, after);
    this._keep({ sidecar: { before, after } });
    await this._sendMemos();
  }

  private async _add(anchor: CommentAnchor, body: string, spot: Spot, spots: Record<string, Spot>): Promise<void> {
    const memo = createComment(anchor, body);
    if (holdsMemos(this._file)) {
      const author = this._author();
      const one = { anchor, body, createdAt: memo.createdAt, author, spot };
      const before = await readSidecar(this._sidecar);
      // Memos of earlier versions, kept beside the file, go into it along with this one where they have a place.
      const old = before.comments.filter((c) => !isPdfFile(this._file) || spots[c.id]);
      const move = old.map((c) => ({ anchor: c.anchor, body: c.body, createdAt: c.createdAt, author, spot: spots[c.id] }));
      try {
        if (old.length) {
          try {
            await this._inside({ add: [...move, one] }, { before, after: { ...before, comments: before.comments.filter((c) => !old.includes(c)) } });
            return;
          } catch (e) { WordPanel._log?.warn(`earlier memos not moved: ${String(e)}`); }
        }
        await this._inside({ add: [one] });
        return;
      } catch (e) {
        WordPanel._log?.warn(`${path.basename(this._file)}: ${String(e)}`);
        void vscode.window.showWarningMessage(`${whyNot(e, this._app())} ${tr('The memo was kept in a memo file beside the document.', '메모는 문서 옆의 메모 파일에 보관했습니다.')}`);
      }
    }
    await this._beside((s) => ({ ...s, comments: [...s.comments, memo] }));
  }

  /** Change or delete a memo where it is. */
  private async _change(id: string, edit: MemoEdit, make: (s: Sidecar) => Sidecar): Promise<void> {
    if ((await readSidecar(this._sidecar)).comments.some((c) => c.id === id)) { await this._beside(make); return; }
    try { await this._inside(edit); } catch (e) {
      WordPanel._log?.warn(`${path.basename(this._file)}: ${String(e)}`);
      void vscode.window.showErrorMessage(`${tr('The memo was not changed.', '메모를 바꾸지 못했습니다.')} ${whyNot(e, this._app())}`);
      await this._sendMemos();
    }
  }

  private async _back(forth: boolean): Promise<void> {
    const [from, to] = forth ? [this._redo, this._undo] : [this._undo, this._redo];
    const p = from[from.length - 1];
    if (!p) return;
    const s = forth ? p.redo : p.undo;
    try {
      if (s) {
        const now = await fs.promises.readFile(this._file);
        if (stamp(await fs.promises.stat(this._file)) !== this._own) throw new Error('changed');
        await this._wrote(now, await step(this._file, now, s));
      }
      if (p.sidecar) await writeSidecar(this._sidecar, forth ? p.sidecar.after : p.sidecar.before);
      from.pop();
      to.push(p);
    } catch (e) {
      const changed = /changed/.test(String(e));
      if (changed) { this._undo = []; this._redo = []; }
      void vscode.window.showWarningMessage(changed ? tr('The file has changed since: the memo cannot be taken back.', '그 뒤에 파일이 바뀌어 되돌릴 수 없습니다.') : whyNot(e, this._app()));
    }
    await this._sendMemos();
  }

  private async _handle(m: Msg): Promise<void> {
    switch (m.type) {
      case 'ready':
        this._times.ready ||= Date.now();
        this._shown = '';
        this._post({ type: 'view', view: this._views()[this._file] });
        if (!isPdfFile(this._file)) await this._sendMemos().catch(() => undefined);   // a file that cannot be read is told by _load
        void this._load();
        this._listening = true;
        void this._showLast();
        break;
      case 'timing': {
        const { open, read, ready } = this._times;
        const at = (t: unknown): string => `${Number(t) - open}ms`;
        WordPanel._log?.info(`${path.basename(this._file)} (${m['pages']}p): ${read ? `file read ${at(read)}` : 'earlier layout shown while the document is laid out'}, view started ${at(m['start'])}, script ready ${at(ready)}, data received ${at(m['got'])}, first pages ${at(m['shown'])}, all text ${at(m['text'])}`);
        break;
      }
      case 'reload': this._shown = ''; void this._load(); break;
      case 'addMemo': {
        const body = String(m['body'] ?? '').trim();
        if (body) await this._add(m['anchor'] as CommentAnchor, body, m['spot'] as Spot, (m['spots'] ?? {}) as Record<string, Spot>);
        break;
      }
      case 'updateMemo': await this._change(String(m['id']), { update: String(m['id']), body: String(m['body']) }, (s) => updateComment(s, String(m['id']), String(m['body']))); break;
      case 'deleteMemo': await this._change(String(m['id']), { remove: String(m['id']) }, (s) => deleteComment(s, String(m['id']))); break;
      case 'undo': await this._back(false); break;
      case 'redo': await this._back(true); break;
      case 'view': {
        // Where each file was left; the ones not opened for longest are dropped.
        const { [this._file]: _old, ...rest } = this._views();
        await this._context.globalState.update(VIEWS_KEY, Object.fromEntries([...Object.entries(rest).slice(-299), [this._file, m['view']]]));
        break;
      }
      case 'savePdf': void this._savePdf().catch((e: unknown) => {
        void vscode.window.showErrorMessage(tr('The PDF could not be saved. ', 'PDF를 저장하지 못했습니다. ') + (e instanceof Error ? e.message : String(e)));
      }); break;
      case 'pane': await savePane(this._context, m); break;
      case 'openWord': await vscode.env.openExternal(this._uri); break;
      case 'openOther': await vscode.commands.executeCommand('workbench.action.reopenWithEditor'); break;
      case 'link':
        if (/^(https?|mailto):/i.test(String(m['url']))) await vscode.env.openExternal(vscode.Uri.parse(String(m['url'])));
        break;
      case 'notify': void vscode.window.showInformationMessage(String(m['message'])); break;
    }
  }

  private _views(): Record<string, unknown> { return this._context.globalState.get<Record<string, unknown>>(VIEWS_KEY, {}); }

  /** The shown pages as a file of their own. */
  private async _savePdf(): Promise<void> {
    const { dir, name, ext } = path.parse(this._file);
    // A PDF of the same name may be another edition: do not offer to replace it.
    const plain = path.join(dir, `${name}.pdf`);
    const target = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(fs.existsSync(plain) ? path.join(dir, `${name}_${ext.slice(1)}.pdf`) : plain),
      filters: { PDF: ['pdf'] },
    });
    if (!target) return;
    const pdf = await officeToPdf(this._file, this._cache.fsPath, vscode.Uri.joinPath(this._context.extensionUri, 'media', 'word').fsPath);
    await fs.promises.writeFile(target.fsPath, await fs.promises.readFile(pdf));
    const open = tr('Open', '열기');
    if (await vscode.window.showInformationMessage(tr('Saved: ', '저장했습니다: ') + path.basename(target.fsPath), open) === open) await vscode.commands.executeCommand('vscode.open', target);
  }

  private _html(): string {
    const web = this._panel.webview;
    const uri = (f: string): string => web.asWebviewUri(vscode.Uri.joinPath(this._context.extensionUri, 'out', 'webview', f)).toString();
    const nonce = crypto.randomBytes(16).toString('hex');
    const csp = `default-src 'none'; script-src 'nonce-${nonce}' 'wasm-unsafe-eval'; worker-src blob:; connect-src ${web.cspSource} blob:; `
      + `img-src ${web.cspSource} data: blob:; font-src ${web.cspSource} data: blob:; style-src ${web.cspSource} 'unsafe-inline'`;
    return pagedHtml(vscode.env.language, isPdfFile(this._file) ? 'pdf' : isHwpFile(this._file) ? 'hwp' : 'word', path.parse(this._file).name, paneClasses(this._context), memoWidth(this._context.globalState.get(WIDTH_KEY)), csp, nonce, uri);
  }
}

/** The classes of the page body that open and close the panes. */
export function paneClasses(context: vscode.ExtensionContext): string {
  return [context.globalState.get<boolean>(PANE_KEY, true) ? '' : 'no-pane', context.globalState.get<boolean>(TOC_KEY, false) ? 'toc' : ''].filter(Boolean).join(' ');
}

/** What a pane told: closed or open, or the new width of the memo column (null: the default). */
export async function savePane(context: vscode.ExtensionContext, m: Record<string, unknown>): Promise<void> {
  if ('width' in m) await context.globalState.update(WIDTH_KEY, m['width'] ?? undefined);
  else if ('toc' in m) await context.globalState.update(TOC_KEY, m['toc']);
  else await context.globalState.update(PANE_KEY, m['open']);
}

function pagedHtml(lang: string, kind: string, name: string, classes: string, width: string, csp: string, nonce: string, uri: (f: string) => string): string {
  return `<!DOCTYPE html>
<html lang="${lang.replace(/[^\w-]/g, '')}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<link rel="preload" as="fetch" crossorigin href="${uri('pdf.worker.js')}">
<link rel="stylesheet" href="${uri('pdf_viewer.css')}">
<link rel="stylesheet" href="${uri('styles.css')}">
<link rel="stylesheet" href="${uri('word.css')}">
</head>
<body class="${classes}"${width ? ` style="--memo-w: ${width}"` : ''} data-kind="${kind}" data-name="${name.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}" data-worker="${uri('pdf.worker.js')}" data-cmaps="${uri('cmaps')}/" data-fonts="${uri('standard_fonts')}/">
<div id="word-bar" role="toolbar"></div>
<div id="stage"><nav id="toc"></nav><div id="container"><div id="viewer" class="pdfViewer"></div><div id="gutter"></div></div>
<div id="message" hidden></div></div>
<script type="module" nonce="${nonce}" src="${uri('word.js')}"></script>
</body>
</html>`;
}
