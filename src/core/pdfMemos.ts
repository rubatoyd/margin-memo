// src/core/pdfMemos.ts
// Memos as the annotations of a PDF file, the ones Acrobat and other readers show. A change is
// appended to the file, as the format provides for: the bytes that are there stay as they are.
// Only the objects that are needed are read, so a large file takes no longer than a small one.
// Zero vscode imports.

import { decodePDFRawStream, PDFArray, PDFContext, PDFDict, PDFHexString, PDFName, PDFNumber, PDFObjectParser, PDFRawStream, PDFRef, PDFString, type PDFObject } from 'pdf-lib';
import type { Comment, MemoEdit } from './types.js';

type Where = { at: number; gen: number } | { inside: number; index: number } | null;
/** Marks on text and notes: drawn by us beside the memo. The others are pictures and stay. */
const COVERED = new Set(['Highlight', 'Underline', 'Squiggly', 'StrikeOut', 'Text']);
const DRAWN = new Set(['Square', 'Circle', 'Line', 'Polygon', 'PolyLine', 'Ink', 'Caret', 'Stamp']);
const N = (s: string): PDFName => PDFName.of(s);

class PdfFile {
  private readonly _ctx = PDFContext.create();
  private readonly _where = new Map<number, Where>();
  private readonly _got = new Map<number, PDFObject | undefined>();
  private readonly _packs = new Map<number, { bytes: Uint8Array; at: number[] }>();
  readonly trailer: PDFDict;
  readonly start: number;
  /** the file ends with a cross-reference stream, not a table */
  readonly streamed: boolean;
  size = 0;

  constructor(private readonly _b: Buffer) {
    if (_b.toString('latin1', 0, 5) !== '%PDF-') throw new Error('not a PDF file');
    const m = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(_b.toString('latin1', Math.max(0, _b.length - 1200)).replace(/\0+$/, ''));
    if (!m) throw new Error('damaged PDF file');
    this.start = Number(m[1]);
    const seen = new Set<number>();
    const todo = [this.start];
    let first: { dict: PDFDict; streamed: boolean } | undefined;
    while (todo.length) {
      const at = todo.shift() as number;
      if (seen.has(at)) continue;
      seen.add(at);
      const x = this._section(at);
      first ??= x;
      for (const k of ['XRefStm', 'Prev']) { const n = x.dict.get(N(k)); if (n instanceof PDFNumber) todo.push(n.asNumber()); }
      this.size = Math.max(this.size, (x.dict.get(N('Size')) as PDFNumber | undefined)?.asNumber() ?? 0);
    }
    this.trailer = (first as { dict: PDFDict }).dict;
    this.streamed = (first as { streamed: boolean }).streamed;
    for (const n of this._where.keys()) this.size = Math.max(this.size, n + 1);
    if (this.trailer.get(N('Encrypt'))) throw new Error('encrypted');
  }

  private _parse(at: number): PDFObject { return PDFObjectParser.forBytes(this._b.subarray(at), this._ctx).parseObject(); }
  /** Where the object after "12 0 obj" begins. */
  private _head(at: number): { num: number; body: number } {
    const m = /^\s*(\d+)\s+(\d+)\s+obj/.exec(this._b.toString('latin1', at, at + 60));
    if (!m) throw new Error('damaged PDF file');
    return { num: Number(m[1]), body: at + m[0].length };
  }

  private _section(at: number): { dict: PDFDict; streamed: boolean } {
    const set = (n: number, w: Where): void => { if (!this._where.has(n)) this._where.set(n, w); };
    if (/^\s*xref/.test(this._b.toString('latin1', at, at + 12))) {
      const end = this._b.indexOf('trailer', at);
      if (end < 0) throw new Error('damaged PDF file');
      const words = this._b.toString('latin1', at, end).trim().split(/\s+/);
      for (let i = 1; i + 1 < words.length;) {
        const [from, count] = [Number(words[i]), Number(words[i + 1])];
        i += 2;
        for (let k = 0; k < count; k++, i += 3) set(from + k, words[i + 2] === 'n' ? { at: Number(words[i]), gen: Number(words[i + 1]) } : null);
      }
      const dict = this._parse(end + 7);
      if (!(dict instanceof PDFDict)) throw new Error('damaged PDF file');
      return { dict, streamed: false };
    }
    const s = this._parse(this._head(at).body);
    if (!(s instanceof PDFRawStream)) throw new Error('damaged PDF file');
    const bytes = decodePDFRawStream(s).decode();
    const nums = (k: string): number[] | undefined => { const a = s.dict.get(N(k)); return a instanceof PDFArray ? a.asArray().map((x) => (x as PDFNumber).asNumber()) : undefined; };
    const w = nums('W') as number[];
    const index = nums('Index') ?? [0, (s.dict.get(N('Size')) as PDFNumber).asNumber()];
    let p = 0;
    const field = (len: number, none: number): number => { if (!len) return none; let v = 0; for (let k = 0; k < len; k++) v = v * 256 + bytes[p++]; return v; };
    for (let i = 0; i < index.length; i += 2) {
      for (let k = 0; k < index[i + 1] && p < bytes.length; k++) {
        const [type, a, b] = [field(w[0], 1), field(w[1], 0), field(w[2], 0)];
        set(index[i] + k, type === 1 ? { at: a, gen: b } : type === 2 ? { inside: a, index: b } : null);
      }
    }
    return { dict: s.dict, streamed: true };
  }

  gen(num: number): number { const w = this._where.get(num); return w && 'gen' in w ? w.gen : 0; }

  get(num: number): PDFObject | undefined {
    if (this._got.has(num)) return this._got.get(num);
    const w = this._where.get(num);
    let o: PDFObject | undefined;
    if (w && 'at' in w) {
      const h = this._head(w.at);
      if (h.num !== num) throw new Error('damaged PDF file');
      o = this._parse(h.body);
    } else if (w) {
      let pack = this._packs.get(w.inside);
      if (!pack) {
        const s = this.get(w.inside) as PDFRawStream;
        const bytes = decodePDFRawStream(s).decode();
        const first = (s.dict.get(N('First')) as PDFNumber).asNumber();
        const nums = Buffer.from(bytes.subarray(0, first)).toString('latin1').trim().split(/\s+/).map(Number);
        pack = { bytes, at: nums.filter((_, i) => i % 2 === 1).map((n) => n + first) };
        this._packs.set(w.inside, pack);
      }
      o = PDFObjectParser.forBytes(pack.bytes.subarray(pack.at[w.index]), this._ctx).parseObject();
    }
    this._got.set(num, o);
    return o;
  }
  look(o: PDFObject | undefined): PDFObject | undefined { return o instanceof PDFRef ? this.get(o.objectNumber) : o; }
  dict(o: PDFObject | undefined): PDFDict | undefined { const d = this.look(o); return d instanceof PDFDict ? d : undefined; }
  array(o: PDFObject | undefined): PDFArray | undefined { const a = this.look(o); return a instanceof PDFArray ? a : undefined; }
  text(o: PDFObject | undefined): string { const s = this.look(o); return s instanceof PDFString || s instanceof PDFHexString ? s.decodeText().replace(/\r\n?/g, '\n') : ''; }
  name(o: PDFObject | undefined): string { const s = this.look(o); return s instanceof PDFName ? s.decodeText() : ''; }
  number(o: PDFObject | undefined): number { const s = this.look(o); return s instanceof PDFNumber ? s.asNumber() : 0; }

  pages(): number[] {
    const out: number[] = [];
    const seen = new Set<number>();
    const walk = (o: PDFObject | undefined): void => {
      if (!(o instanceof PDFRef) || seen.has(o.objectNumber)) return;
      seen.add(o.objectNumber);
      const d = this.dict(o);
      const kids = d && this.array(d.get(N('Kids')));
      if (kids) kids.asArray().forEach(walk); else if (d) out.push(o.objectNumber);
    };
    walk(this.dict(this.trailer.get(N('Root')))?.get(N('Pages')));
    return out;
  }
}

function date(s: string): string {
  const m = /^D:(\d{4})(\d\d)?(\d\d)?(\d\d)?(\d\d)?(\d\d)?(?:([+-])(\d\d)'?(\d\d)?)?/.exec(s);
  if (!m) return '';
  const zone = m[7] ? `${m[7]}${m[8]}:${m[9] ?? '00'}` : 'Z';
  const t = new Date(`${m[1]}-${m[2] ?? '01'}-${m[3] ?? '01'}T${m[4] ?? '00'}:${m[5] ?? '00'}:${m[6] ?? '00'}${zone}`);
  return Number.isNaN(t.getTime()) ? '' : t.toISOString();
}

const id = (num: number, gen: number): string => `${num}R${gen || ''}`;   // as PDF.js names it

export function pdfMemos(b: Buffer): Comment[] {
  const f = new PdfFile(b);
  const out: Comment[] = [];
  f.pages().forEach((num, i) => {
    const refs = f.array(f.dict(PDFRef.of(num))?.get(N('Annots')))?.asArray() ?? [];
    for (const r of refs) {
      const d = r instanceof PDFRef ? f.dict(r) : undefined;
      if (!d) continue;
      const kind = f.name(d.get(N('Subtype')));
      const body = f.text(d.get(N('Contents'))).trim();
      // Hidden ones, and the notes in which Acrobat keeps "accepted" and the like.
      if (!body || (!COVERED.has(kind) && !DRAWN.has(kind)) || f.number(d.get(N('F'))) & 2 || d.get(N('StateModel'))) continue;
      const to = f.dict(d.get(N('IRT'))) ?? d;   // an answer stands where its question does
      const nums = (a: PDFArray | undefined): number[] => a?.asArray().map((x) => f.number(x)) ?? [];
      const q = nums(f.array(to.get(N('QuadPoints'))));
      const quads: number[][] = [];
      for (let k = 0; k + 8 <= q.length; k += 8) quads.push(q.slice(k, k + 8));
      const [x1, y1, x2, y2] = nums(f.array(to.get(N('Rect'))));
      if (!quads.length) quads.push([x1, y2, x2, y2, x1, y1, x2, y1]);
      if (quads.flat().some((n) => !Number.isFinite(n))) continue;
      out.push({
        id: id((r as PDFRef).objectNumber, (r as PDFRef).generationNumber), native: true, body, author: f.text(d.get(N('T'))) || undefined,
        createdAt: date(f.text(d.get(N('CreationDate'))) || f.text(d.get(N('M')))),
        anchor: { text: '', sourceOffset: -1, contextBefore: '', contextAfter: '' }, spot: { page: i + 1, quads }, ...(COVERED.has(kind) ? { covered: true as const } : {}),
      });
    }
  });
  return out;
}

const stamp = (iso: string): string => `(D:${new Date(iso).toISOString().slice(0, 19).replace(/[-:T]/g, '')}Z)`;
const text = (s: string): string => PDFHexString.fromText(s).toString();
const num = (n: number): string => String(Math.round(n * 1000) / 1000);

/** What to append to the file. Throws when the file must not be changed, or cannot. */
export function editPdf(b: Buffer, edit: MemoEdit): Buffer {
  const f = new PdfFile(b);
  const root = f.dict(f.trailer.get(N('Root')));
  if (!root || root.get(N('Perms')) || f.number(f.dict(root.get(N('AcroForm')))?.get(N('SigFlags'))) & 1) throw new Error('signed');
  const objects = new Map<number, string>();
  let size = f.size;
  const pages = f.pages();
  const now = new Date().toISOString();

  /** Write the list of annotations of a page anew. */
  const list = (page: number, make: (refs: string[]) => string[]): void => {
    const d = f.dict(PDFRef.of(page)) as PDFDict;
    const old = d.get(N('Annots'));
    const refs = `[ ${make(f.array(old)?.asArray().map(String) ?? []).join(' ')} ]`;
    if (old instanceof PDFRef && f.array(old)) objects.set(old.objectNumber, refs);
    else objects.set(page, dictText(d, { Annots: refs }));
  };

  if ('add' in edit) {
    const by = new Map<number, string[]>();
    for (const a of edit.add) {
      const page = a.spot && pages[a.spot.page - 1];
      if (!a.spot || page === undefined || !a.spot.quads.length) throw new Error('the place was not found');
      const xs = a.spot.quads.flatMap((q) => [q[0], q[2], q[4], q[6]]);
      const ys = a.spot.quads.flatMap((q) => [q[1], q[3], q[5], q[7]]);
      const box = `[ ${[Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(num).join(' ')} ]`;
      const look = size++;
      const it = size++;
      const paint = `/G gs 1 0.85 0.3 rg\n${a.spot.quads.map((q) => [0, 2, 6, 4].map((k, i) => `${num(q[k])} ${num(q[k + 1])} ${i ? 'l' : 'm'}`).join(' ')).join(' h\n')} h f`;
      objects.set(look, `<< /Type /XObject /Subtype /Form /BBox ${box} /Group << /S /Transparency >> /Resources << /ExtGState << /G << /BM /Multiply >> >> >> /Length ${paint.length} >>\nstream\n${paint}\nendstream`);
      objects.set(it, `<< /Type /Annot /Subtype /Highlight /Rect ${box} /QuadPoints [ ${a.spot.quads.flat().map(num).join(' ')} ] /C [ 1 0.85 0.3 ] /F 4 /P ${page} ${f.gen(page)} R `
        + `/Contents ${text(a.body)} /T ${text(a.author)} /NM (margin-memo-${it}-${Date.now().toString(36)}) /CreationDate ${stamp(a.createdAt)} /M ${stamp(now)} /AP << /N ${look} 0 R >> >>`);
      by.set(page, [...(by.get(page) ?? []), `${it} 0 R`]);
    }
    for (const [page, refs] of by) list(page, (old) => [...old, ...refs]);
  } else {
    const which = 'update' in edit ? edit.update : edit.remove;
    const n = Number(/^\d+/.exec(which));
    const page = pages.find((p) => f.array(f.dict(PDFRef.of(p))?.get(N('Annots')))?.asArray().some((r) => r instanceof PDFRef && id(r.objectNumber, r.generationNumber) === which));
    const d = f.dict(PDFRef.of(n));
    if (page === undefined || !d) throw new Error('the memo is no longer in the file');
    if ('update' in edit) objects.set(n, dictText(d, { Contents: text(edit.body), M: stamp(now), RC: undefined }));
    else {
      // The object itself stays in the file, out of use. Its note window goes too; answers to it stay as notes.
      const popup = String(d.get(N('Popup')) ?? '');
      const own = `${n} ${f.gen(n)} R`;
      list(page, (old) => old.filter((r) => r !== own && r !== popup));
      for (const r of f.array(f.dict(PDFRef.of(page))?.get(N('Annots')))?.asArray() ?? []) {
        const a = r instanceof PDFRef ? f.dict(r) : undefined;
        if (a && String(a.get(N('IRT'))) === own) objects.set((r as PDFRef).objectNumber, dictText(a, { IRT: undefined, RT: undefined }));
      }
    }
  }

  let out = [10, 13].includes(b[b.length - 1]) ? '' : '\n';
  const at = new Map<number, number>();
  for (const [n, o] of objects) {
    at.set(n, b.length + out.length);
    out += `${n} ${f.gen(n)} obj\n${o}\nendobj\n`;
  }
  const start = b.length + out.length;
  const ids = f.array(f.trailer.get(N('ID')))?.asArray().map(String);
  const change = PDFHexString.of(Buffer.from(`${start}-${now}`.slice(-16).padStart(16)).toString('hex')).toString();
  const keys = ['Root', 'Info'].flatMap((k) => { const v = f.trailer.get(N(k)); return v ? [`/${k} ${v.toString()}`] : []; }).join(' ')
    + (ids?.length === 2 ? ` /ID [ ${ids[0]} ${change} ]` : '') + ` /Prev ${f.start}`;
  if (f.streamed) {
    at.set(size, start);
    const nums = [...at.keys()].sort((x, y) => x - y);
    const rows = Buffer.alloc(nums.length * 7);
    nums.forEach((n, i) => { rows[i * 7] = 1; rows.writeUInt32BE(at.get(n) as number, i * 7 + 1); rows.writeUInt16BE(f.gen(n), i * 7 + 5); });
    out += `${size} 0 obj\n<< /Type /XRef /Size ${size + 1} /W [ 1 4 2 ] /Index [ ${nums.map((n) => `${n} 1`).join(' ')} ] ${keys} /Length ${rows.length} >>\nstream\n${rows.toString('latin1')}\nendstream\nendobj\n`;
  } else {
    const line = (n: number): string => `${n} 1\n${String(at.get(n)).padStart(10, '0')} ${String(f.gen(n)).padStart(5, '0')} n \n`;
    out += `xref\n${[...at.keys()].sort((x, y) => x - y).map(line).join('')}trailer\n<< /Size ${size} ${keys} >>\n`;
  }
  return Buffer.from(`${out}startxref\n${start}\n%%EOF\n`, 'latin1');
}

/** A dictionary with some entries replaced or taken out. */
function dictText(d: PDFDict, change: Record<string, string | undefined>): string {
  const rest = d.entries().filter(([k]) => !(k.decodeText() in change)).map(([k, v]) => `${k.toString()} ${v.toString()}`);
  return `<< ${[...rest, ...Object.entries(change).flatMap(([k, v]) => (v === undefined ? [] : [`/${k} ${v}`]))].join('\n')} >>`;
}
