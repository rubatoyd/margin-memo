// src/host/memoFile.ts
// Keeps the memos of a PDF, Word or Hangul document inside the document, in its own format.
// No vscode imports.

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { docxMemos, editDocx } from '../core/docxMemos.js';
import { editHwpx, hwpxMemos } from '../core/hwpxMemos.js';
import { tr } from '../core/l10n.js';
import { editPdf, pdfMemos } from '../core/pdfMemos.js';
import type { Comment, MemoEdit } from '../core/types.js';

interface Format { read(b: Buffer): Comment[]; /** the whole file, changed */ edit(b: Buffer, e: MemoEdit): Buffer; /** a change only adds to the end */ grows?: true }
const FORMATS: Array<[RegExp, Format]> = [
  [/\.pdf$/i, { read: pdfMemos, edit: (b, e) => Buffer.concat([b, editPdf(b, e)]), grows: true }],
  [/\.doc[xm]$/i, { read: docxMemos, edit: editDocx }],
  [/\.hwpx$/i, { read: hwpxMemos, edit: editHwpx }],
];
const formatOf = (file: string): Format | undefined => FORMATS.find(([re]) => re.test(file))?.[1];

/** How to get from one state of the file to another. */
export interface Step { length?: number; tail?: Buffer; bytes?: Buffer }

/** The memos in the file; none when its kind or its state does not let us read them. */
export function memosIn(file: string, data: Buffer): Comment[] {
  try { return formatOf(file)?.read(data) ?? []; } catch (e) { console.warn('[margin-memo] memos in the file not read:', e); return []; }
}

export const holdsMemos = (file: string): boolean => !!formatOf(file);

/** In words why a memo could not go into the file. */
export function whyNot(e: unknown, app: string): string {
  const { code, message } = e as NodeJS.ErrnoException;
  if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') return tr(`The file is open in ${app} or cannot be written.`, `파일이 ${app}에서 열려 있거나 쓸 수 없는 상태입니다.`);
  if (message === 'signed') return tr('The file is signed, and a change would break the signature.', '서명된 파일이라 고치면 서명이 깨집니다.');
  if (message === 'encrypted') return tr('The file is encrypted.', '암호화된 파일입니다.');
  if (message === 'the memo is no longer in the file') return tr('The memo is no longer in the file.', '그 메모가 파일에 없습니다.');
  return tr(`The file does not take memos (${message}).`, `이 파일에는 메모를 넣지 못했습니다(${message}).`);
}

/** Keep a copy of the file as it was before the first change; the 20 latest are kept. */
export async function backup(file: string, data: Buffer, dir: string): Promise<void> {
  await fs.promises.mkdir(dir, { recursive: true });
  const name = `${new Date().toISOString().replace(/[:.]/g, '-')} ${path.basename(file)}`;
  await fs.promises.writeFile(path.join(dir, name), data);
  for (const f of (await fs.promises.readdir(dir)).sort().slice(0, -20)) await fs.promises.unlink(path.join(dir, f)).catch(() => undefined);
}

/** Change the memos in the file. Returns the way back and the way forth again. */
export async function editMemos(file: string, data: Buffer, edit: MemoEdit): Promise<{ after: Buffer; undo: Step; redo: Step }> {
  const format = formatOf(file) as Format;
  const before = format.read(data).length;
  const after = format.edit(data, edit);
  // Read the result before any of it goes to the disk.
  const memos = format.read(after);
  if (memos.length !== before + ('add' in edit ? edit.add.length : 'remove' in edit ? -1 : 0)) throw new Error('check failed');
  const [undo, redo]: Step[] = format.grows ? [{ length: data.length }, { length: data.length, tail: after.subarray(data.length) }] : [{ bytes: data }, { bytes: after }];
  await step(file, data, redo);
  return { after, undo, redo };
}

/** Take a step in the file, if it is still as `now` says. Written in place: a cloud drive then keeps its history. */
export async function step(file: string, now: Buffer, s: Step): Promise<Buffer> {
  const h = await fs.promises.open(file, 'r+');
  try {
    const on = await h.readFile();
    if (!same(on, now)) throw new Error('the file has changed');
    const next = s.bytes ?? Buffer.concat([now.subarray(0, s.length), s.tail ?? Buffer.alloc(0)]);
    try {
      const from = s.bytes ? 0 : Math.min(s.length as number, now.length);
      const part = next.subarray(from);
      for (let at = 0; at < part.length;) at += (await h.write(part, at, part.length - at, from + at)).bytesWritten;
      await h.truncate(next.length);
      await h.sync();
      const check = Buffer.alloc(next.length);
      for (let at = 0; at < check.length;) { const { bytesRead } = await h.read(check, at, check.length - at, at); if (!bytesRead) break; at += bytesRead; }
      if (!same(check, next)) throw new Error('the file was not written');
    } catch (e) {
      for (let at = 0; at < now.length;) at += (await h.write(now, at, now.length - at, at)).bytesWritten;
      await h.truncate(now.length);
      throw e;
    }
    return next;
  } finally { await h.close(); }
}
const same = (a: Buffer, b: Buffer): boolean => a.length === b.length && crypto.createHash('sha1').update(a).digest().equals(crypto.createHash('sha1').update(b).digest());
