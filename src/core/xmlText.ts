// src/core/xmlText.ts
// What the memos of Word and Hangul documents need of XML: its tags one by one, the text of the
// document with the place of every character in the source, and edits by place. Zero vscode imports.

import type { CommentAnchor } from './types.js';

export interface Tag { at: number; end: number; name: string; kind: 'open' | 'close' | 'empty' | 'text' }

const TOKEN = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([\w:.-]+)(?:[^>"']|"[^"]*"|'[^']*')*>|[^<]+/g;

export function* tags(xml: string): Generator<Tag> {
  for (const m of xml.matchAll(TOKEN)) {
    const at = m.index as number;
    const end = at + m[0].length;
    if (m[2]) yield { at, end, name: m[2], kind: m[1] ? 'close' : m[0].endsWith('/>') ? 'empty' : 'open' };
    else if (m[0][0] !== '<') yield { at, end, name: '', kind: 'text' };
  }
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescape = (s: string): string => s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, h, d, n) => (h ? String.fromCodePoint(parseInt(h, 16)) : d ? String.fromCodePoint(Number(d)) : NAMED[n] ?? all));
// eslint-disable-next-line no-control-regex
export const escape = (s: string): string => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
  return m ? unescape(m[1] ?? m[2]) : undefined;
}

/** Word and Hwp write the local time and call it UTC. */
export const localTime = (iso: string): string => { const t = new Date(iso); return `${new Date(t.getTime() - t.getTimezoneOffset() * 60000).toISOString().slice(0, 19)}Z`; };

export interface Edit { at: number; end: number; text: string }
export function edited(xml: string, edits: Edit[]): string {
  let out = '';
  let from = 0;
  for (const e of [...edits].sort((a, b) => a.at - b.at || a.end - b.end)) {
    if (e.at < from) throw new Error('overlapping edits');
    out += xml.slice(from, e.at) + e.text;
    from = e.end;
  }
  return out + xml.slice(from);
}

/** The text of a document. `T` tells where a character is. */
export class BodyText<T extends { para: number }> {
  /** without white space, as WordText.key */
  key = '';
  readonly chars: Array<T & { at: number; end: number }> = [];
  private _raw = '';
  private readonly _rawAt: number[] = [];

  add(xml: string, at: number, end: number, where: T): void {
    const s = xml.slice(at, end);
    let key = '';
    for (const m of s.matchAll(/&(?:#\w+|\w+);|[\s\S]/g)) {
      const c = m[0].length > 1 ? unescape(m[0]) : m[0];
      const from = at + (m.index as number);
      for (const one of c.split('')) {
        if (!/\s/.test(one)) {
          this._rawAt.push(this._raw.length);
          this.chars.push({ ...where, at: from, end: from + m[0].length });
          key += one;
        }
        this._raw += one;
      }
    }
    this.key += key;
  }
  space(): void { this._raw += ' '; }

  /** All of a paragraph around a character. */
  paragraph(k: number): [number, number] {
    const n = this.chars[k].para;
    let from = k;
    let to = k + 1;
    while (from > 0 && this.chars[from - 1].para === n) from--;
    while (to < this.chars.length && this.chars[to].para === n) to++;
    return [from, to];
  }

  anchor(from: number, to: number): CommentAnchor {
    if (to <= from && this.chars.length) {
      // A memo at a point: show it at its paragraph.
      [from, to] = this.paragraph(Math.min(from, this.chars.length - 1));
      to = Math.min(to, from + 60);
    }
    return {
      text: to > from ? this._raw.slice(this._rawAt[from], this._rawAt[to - 1] + 1).replace(/\s+/g, ' ') : '',
      sourceOffset: -1,
      contextBefore: this.key.slice(Math.max(0, from - 40), from),
      contextAfter: this.key.slice(to, to + 40),
    };
  }
}
