// src/host/layAhead.ts
// Lays a Word or Hangul document that was opened before out again when it changes, before it is opened.

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { officeToPdf } from './wordConvert.js';

const EVERY = 5000;
const FILES = 6;
/** A file that is being made again and again is left alone until it has been still for this long. */
const STILL = 8000;

/** `files`: those opened before, the latest last. `log` gets what was done. */
export function layAhead(files: () => string[], cacheDir: string, scriptDir: string, log: (s: string) => void): vscode.Disposable {
  if (process.platform !== 'win32') return new vscode.Disposable(() => undefined);
  const seen = new Map<string, string>();
  let busy = false;
  const look = async (): Promise<void> => {
    // One window does it: the one in use.
    if (busy || !vscode.window.state.focused) return;
    busy = true;
    try {
      for (const file of files().slice(-FILES).reverse()) {
        const s = await fs.promises.stat(file).catch(() => null);
        if (!s || Date.now() - s.mtimeMs < STILL) continue;
        const now = `${s.mtimeMs}-${s.size}`;
        if (seen.get(file) === now) continue;
        seen.set(file, now);   // also when it fails: it is told when the file is opened
        const from = Date.now();
        let slow = false;
        try {
          await officeToPdf(file, cacheDir, scriptDir, () => { slow = true; });
          if (slow) log(`${path.basename(file)}: laid out ahead in ${Date.now() - from}ms`);
        } catch (e) { log(`${path.basename(file)}: not laid out ahead: ${String(e)}`); }
      }
    } finally { busy = false; }
  };
  const timer = setInterval(() => { void look(); }, EVERY);
  return new vscode.Disposable(() => clearInterval(timer));
}
