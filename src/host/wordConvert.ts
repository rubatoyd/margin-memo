// src/host/wordConvert.ts
// Lets the installed Word or Hancom Hwp lay a document out and export it as PDF. No vscode imports.

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { fixFonts, splitBold } from '../core/fixFonts.js';
import { withoutHwpxMemos } from '../core/hwpxMemos.js';
import { tr } from '../core/l10n.js';

const KEEP = 60;          // laid-out documents kept on disk
const EACH = 3;           // and of one file, which may be made again and again
const TIMEOUT = 120000;
const VERSION = '3';      // raise when the export changes
let _queue: Promise<unknown> = Promise.resolve();

const _win = (): string => process.env['WINDIR'] ?? 'C:\\Windows';

const _powershell = (): string => path.join(_win(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const isHwp = (ext: string): boolean => /^\.hwpx?$/.test(ext);

/** Resolves when the PDF is written; `ended` when the program is gone as well, which takes Word seconds more. */
function _export(script: string, app: string, input: string, output: string): { written: Promise<void>; ended: Promise<void> } {
  let end = (): void => undefined;
  const ended = new Promise<void>((r) => { end = r; });
  const written = new Promise<void>((resolve, reject) => {
    const p = spawn(_powershell(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-In', input, '-Out', output],
      { windowsHide: true });
    let log = '';
    p.stdout.setEncoding('utf8').on('data', (d: string) => { log += d; if (/^OK\r?$/m.test(log)) resolve(); });
    p.stderr.setEncoding('utf8').on('data', (d: string) => { log += d; });
    const timer = setTimeout(() => {
      // End only the Word that this run started.
      const id = Number(/^PID (\d+)/m.exec(log)?.[1] ?? 0);
      // A Word with a window on the screen has a document of the user in it.
      if (id) spawn(_powershell(), ['-NoProfile', '-NonInteractive', '-Command', `$p = Get-Process -Id ${id}; if ($p.ProcessName -eq 'WINWORD' -and $p.MainWindowHandle -eq 0) { $p.Kill() }`], { windowsHide: true }).on('error', () => undefined);
      p.kill();
      reject(new Error(_late(app)));
    }, TIMEOUT);
    p.on('error', (e) => { clearTimeout(timer); end(); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      end();
      if (code === 0 && fs.existsSync(output)) { resolve(); return; }
      if (code === 3) { reject(new Error(tr(`${app} was not found on this PC.`, `이 PC에서 ${app}을(를) 찾을 수 없습니다.`))); return; }
      if (code === 4) { reject(new Error(_late(app))); return; }
      reject(new Error(/^ERR (.*)/m.exec(log)?.[1] ?? (log.trim() || `${app}: ${code}`)));
    });
  });
  return { written, ended };
}

const _late = (app: string): string => tr(`${app} did not finish in time. The document may ask a question when it is opened: try opening it in ${app}.`, `${app}이(가) 제때 조판을 마치지 못했습니다. 여는 동안 물음 창이 뜨는 문서일 수 있으니 ${app}에서 직접 열어 보세요.`);

/** Notes that `key` is the layout of `file`, and drops the older ones of that file. */
export function noteLayout(dir: string, file: string, key: string): void {
  const list = path.join(dir, `${crypto.createHash('sha1').update(path.resolve(file).toLowerCase()).digest('hex')}.of`);
  let had: string[] = [];
  try { had = fs.readFileSync(list, 'utf8').split('\n').filter((k) => /^[0-9a-f]{40}$/.test(k)); } catch { /* the first time */ }
  if (had[0] === key) return;
  const all = [key, ...had.filter((k) => k !== key)];
  fs.writeFileSync(list, all.slice(0, EACH).join('\n'));
  for (const k of all.slice(EACH)) { try { fs.unlinkSync(path.join(dir, `${k}.pdf`)); } catch { /* gone, or in use */ } }
}

function _prune(dir: string): void {
  const files = fs.readdirSync(dir).filter((f) => /^[0-9a-f]{40}\.pdf$/.test(f))
    .map((f) => ({ f: path.join(dir, f), t: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  for (const { f } of files.slice(KEEP)) { try { fs.unlinkSync(f); } catch { /* in use */ } }
  for (const f of fs.readdirSync(dir).filter((n) => /\.(same|of)$/.test(n))) {
    const p = path.join(dir, f);
    try { if (!fs.readFileSync(p, 'utf8').split('\n').some((k) => fs.existsSync(path.join(dir, `${k}.pdf`)))) fs.unlinkSync(p); } catch { /* in use */ }
  }
}

const _key = (ext: string, data: Buffer): string => crypto.createHash('sha1').update(VERSION).update(ext).update(data).digest('hex');
/** The layout of a document that differs from another in its memos only is that of the other. */
const _laid = (dir: string, key: string): string => { try { return fs.readFileSync(path.join(dir, `${key}.same`), 'utf8'); } catch { return key; } };
export function keepLayout(ext: string, before: Buffer, after: Buffer, dir: string): void {
  const [old, now] = [_laid(dir, _key(ext, before)), _key(ext, after)];
  if (old !== now && fs.existsSync(path.join(dir, `${old}.pdf`))) fs.writeFileSync(path.join(dir, `${now}.same`), old);
}

/** Path of the PDF of `file`. The same content is laid out only once; `slow` is called when it has to be laid out now. */
export async function officeToPdf(file: string, cacheDir: string, scriptDir: string, slow?: () => void): Promise<string> {
  if (process.platform !== 'win32') {
    throw new Error(tr('This document can be shown only on Windows with Microsoft Word or Hancom Hwp installed.', '이 문서는 Microsoft Word나 한글이 설치된 Windows에서만 볼 수 있습니다.'));
  }
  const data = await fs.promises.readFile(file);
  if (data.length === 0) throw new Error(tr('The file is empty.', '빈 파일입니다.'));
  const ext = path.extname(file).toLowerCase();
  const hwp = isHwp(ext);
  // Hwp answers a damaged file with a message box nobody can see.
  if (hwp && !['504b0304', 'd0cf11e0'].includes(data.toString('hex', 0, 4)) && !data.toString('latin1', 0, 17).startsWith('HWP Document File')) {
    throw new Error(tr('This is not a Hangul document, or it is damaged.', '한글 문서가 아니거나 손상된 파일입니다.'));
  }
  const key = _laid(cacheDir, _key(ext, data));
  const out = path.join(cacheDir, `${key}.pdf`);
  if (!fs.existsSync(out)) slow?.();
  let ended: Promise<void> = Promise.resolve();
  const job = _queue.then(async () => {
    fs.mkdirSync(cacheDir, { recursive: true });
    if (fs.existsSync(out)) { const now = new Date(); fs.utimesSync(out, now, now); noteLayout(cacheDir, file, key); return out; }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-memo-'));
    try {
      const src = path.join(tmp, `in${ext}`);
      const pdf = path.join(tmp, 'out.pdf');
      let plain = data;
      if (ext === '.hwpx') { try { plain = withoutHwpxMemos(data); } catch (e) { console.warn('[margin-memo] memos left in the layout:', e); } }
      fs.writeFileSync(src, plain);
      const run = _export(path.join(scriptDir, hwp ? 'convert-hwp.ps1' : 'convert.ps1'), hwp ? tr('Hancom Hwp', '한글') : 'Microsoft Word', src, pdf);
      ended = run.ended;
      await run.written;
      let bytes: Buffer = fs.readFileSync(pdf);
      try {
        const fonts = path.join(_win(), 'Fonts');
        if (!hwp) bytes = await fixFonts(bytes, fonts);
        else if (fs.existsSync(`${pdf}.marked`)) bytes = await splitBold(bytes, fonts);
      } catch (e) { console.warn('[margin-memo] fonts left as they are:', e); }
      fs.writeFileSync(`${out}.tmp`, bytes);
      fs.renameSync(`${out}.tmp`, out);
      noteLayout(cacheDir, file, key);
      _prune(cacheDir);
      return out;
    } finally {
      // The next document waits for this, the reader of this one does not.
      ended = ended.then(() => fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })).catch(() => undefined);
    }
  });
  _queue = job.catch(() => undefined).then(() => ended);
  return job;
}
