// src/core/fixFonts.ts
// On some PCs Word embeds the bold face where a document uses the regular face of
// HCR Batang or HCR Dotum, so the whole PDF looks bold. The two faces share glyph
// numbers and widths: putting the regular outlines back changes no line or page.

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { PDFDocument, PDFName, PDFArray, PDFDict, PDFRawStream, PDFRef, decodePDFRawStream } from 'pdf-lib';

const PAIRS = [
  { re: /\+HCRBatang$/, regular: 'HANBatang.TTF', bold: 'HANBatangB.TTF' },
  { re: /\+HCRDotum$/, regular: 'HANDotum.TTF', bold: 'HANDotumB.TTF' },
];

type Tables = Record<string, Buffer>;
interface Font { t: Tables; n: number; glyph(i: number): Buffer }

function parse(buf: Buffer): Font {
  const t: Tables = {};
  for (let i = 0, n = buf.readUInt16BE(4); i < n; i++) {
    const p = 12 + i * 16;
    const off = buf.readUInt32BE(p + 8);
    t[buf.toString('latin1', p, p + 4)] = buf.subarray(off, off + buf.readUInt32BE(p + 12));
  }
  const long = t['head'].readInt16BE(50) === 1;
  const at = (i: number): number => (long ? t['loca'].readUInt32BE(i * 4) : t['loca'].readUInt16BE(i * 2) * 2);
  return { t, n: t['maxp'].readUInt16BE(4), glyph: (i) => t['glyf'].subarray(at(i), at(i + 1)) };
}

function build(tables: Tables): Buffer {
  const tags = Object.keys(tables).sort();
  const sel = Math.floor(Math.log2(tags.length));
  const head = Buffer.alloc(12 + tags.length * 16);
  head.writeUInt32BE(0x00010000, 0);
  head.writeUInt16BE(tags.length, 4);
  head.writeUInt16BE(16 << sel, 6);
  head.writeUInt16BE(sel, 8);
  head.writeUInt16BE(tags.length * 16 - (16 << sel), 10);
  const parts = [head];
  let off = head.length;
  tags.forEach((tag, i) => {
    const d = tables[tag];
    const padded = Buffer.concat([d, Buffer.alloc((4 - (d.length % 4)) % 4)]);
    let sum = 0;
    for (let k = 0; k < padded.length; k += 4) sum = (sum + padded.readUInt32BE(k)) >>> 0;
    const p = 12 + i * 16;
    head.write(tag, p, 'latin1');
    head.writeUInt32BE(sum, p + 4);
    head.writeUInt32BE(off, p + 8);
    head.writeUInt32BE(d.length, p + 12);
    parts.push(padded);
    off += padded.length;
  });
  return Buffer.concat(parts);
}

/** Numbers of the glyphs a composite glyph is put together from. */
function components(g: Buffer): number[] {
  const ids: number[] = [];
  if (g.length < 10 || g.readInt16BE(0) >= 0) return ids;
  for (let p = 10, flags = 0x20; flags & 0x20;) {
    flags = g.readUInt16BE(p);
    ids.push(g.readUInt16BE(p + 2));
    p += 4 + (flags & 1 ? 4 : 2) + (flags & 8 ? 2 : flags & 0x40 ? 4 : flags & 0x80 ? 8 : 0);
  }
  return ids;
}

/** The embedded font with regular outlines, or null when it is not the bold face. */
function toRegular(data: Buffer, regular: Font, bold: Font): Buffer | null {
  const old = parse(data);
  if (old.n !== regular.n || old.n !== bold.n) return null;
  const stack: number[] = [];
  let asBold = 0;
  let asRegular = 0;
  for (let i = 0; i < old.n; i++) {
    const g = old.glyph(i);
    if (!g.length) continue;
    stack.push(i);
    if (g.equals(bold.glyph(i))) asBold++;
    if (g.equals(regular.glyph(i))) asRegular++;
  }
  if (!stack.length || asBold < stack.length * 0.9 || asRegular >= asBold) return null;

  // The faces build their composites from different parts: take all the regular ones.
  const need = new Set<number>();
  while (stack.length) {
    const i = stack.pop() as number;
    if (need.has(i)) continue;
    need.add(i);
    stack.push(...components(regular.glyph(i)));
  }
  const loca = Buffer.alloc((old.n + 1) * 4);
  const glyphs: Buffer[] = [];
  let off = 0;
  for (let i = 0; i < old.n; i++) {
    loca.writeUInt32BE(off, i * 4);
    if (!need.has(i)) continue;
    const g = regular.glyph(i);
    const pad = Buffer.alloc((4 - (g.length % 4)) % 4);
    glyphs.push(g, pad);
    off += g.length + pad.length;
  }
  loca.writeUInt32BE(off, old.n * 4);
  const tables: Tables = { ...old.t, glyf: Buffer.concat(glyphs), loca };
  for (const tag of ['maxp', 'hhea', 'hmtx', 'fpgm', 'prep', 'cvt ']) {
    if (regular.t[tag]) tables[tag] = regular.t[tag]; else delete tables[tag];
  }
  tables['head'] = Buffer.from(old.t['head']);
  tables['head'].writeInt16BE(1, 50);
  return build(tables);
}

/** Returns the bytes it was given when there is nothing to put right. */
export async function fixFonts(bytes: Buffer, fontDir: string): Promise<Buffer> {
  const pairs = PAIRS.filter((p) => [p.regular, p.bold].every((f) => fs.existsSync(path.join(fontDir, f))));
  if (pairs.length === 0) return bytes;
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const cache = new Map<string, Font>();
  const font = (name: string): Font => {
    let f = cache.get(name);
    if (!f) cache.set(name, f = parse(fs.readFileSync(path.join(fontDir, name))));
    return f;
  };
  let fixed = 0;
  const done = new Set<string>();
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFDict)) continue;
    const ref = obj.get(PDFName.of('FontFile2'));
    const name = String(obj.get(PDFName.of('FontName')) ?? '');
    const pair = pairs.find((p) => p.re.test(name));
    if (!(ref instanceof PDFRef) || !pair || done.has(String(ref))) continue;
    done.add(String(ref));
    const raw = Buffer.from(decodePDFRawStream(doc.context.lookup(ref) as PDFRawStream).decode());
    const out = toRegular(raw, font(pair.regular), font(pair.bold));
    if (!out) continue;
    doc.context.assign(ref, doc.context.flateStream(out, { Length1: out.length }));
    fixed++;
  }
  return fixed ? Buffer.from(await doc.save({ updateFieldAppearances: false })) : bytes;
}

/** For each glyph, a name that depends on its outline and not on how glyphs are numbered. */
function shapes(f: Font): (i: number) => string {
  const seen = new Map<number, string>();
  const shape = (i: number, depth = 0): string => {
    const known = seen.get(i);
    if (known !== undefined) return known;
    let g = i < f.n ? f.glyph(i) : Buffer.alloc(0);
    let end = g.length;
    while (end > 0 && g[end - 1] === 0) end--;
    g = g.subarray(0, end);
    let name = '';
    if (g.length) {
      const h = crypto.createHash('sha1');
      if (g.length >= 10 && g.readInt16BE(0) < 0 && depth < 8) {
        const own = Buffer.from(g);
        for (let p = 10, flags = 0x20; flags & 0x20 && p + 4 <= own.length;) {
          flags = own.readUInt16BE(p);
          h.update(shape(own.readUInt16BE(p + 2), depth + 1));
          own.writeUInt16BE(0, p + 2);
          p += 4 + (flags & 1 ? 4 : 2) + (flags & 8 ? 2 : flags & 0x40 ? 4 : flags & 0x80 ? 8 : 0);
        }
        h.update(own);
      } else h.update(g);
      name = h.digest('hex');
    }
    seen.set(i, name);
    return name;
  };
  return (i) => shape(i);
}

/** The regular face cut down to the glyphs that stand for those of `data`, and the map to them. */
function regularFor(data: Buffer, regular: Font, bold: Font): { file: Buffer; map: Buffer } | null {
  const old = parse(data);
  if (regular.n !== bold.n) return null;
  const of = shapes(bold);
  const at = new Map<string, number>();
  for (let i = bold.n - 1; i >= 0; i--) at.set(of(i), i);
  const mine = shapes(old);
  const map = Buffer.alloc(old.n * 2);
  const stack: number[] = [0];
  for (let i = 0; i < old.n; i++) {
    const to = at.get(mine(i));
    if (to === undefined) return null;
    map.writeUInt16BE(to, i * 2);
    stack.push(to);
  }
  const need = new Set<number>();
  while (stack.length) {
    const i = stack.pop() as number;
    if (need.has(i)) continue;
    need.add(i);
    stack.push(...components(regular.glyph(i)));
  }
  const loca = Buffer.alloc((regular.n + 1) * 4);
  const glyphs: Buffer[] = [];
  let off = 0;
  for (let i = 0; i < regular.n; i++) {
    loca.writeUInt32BE(off, i * 4);
    if (!need.has(i)) continue;
    const g = regular.glyph(i);
    const pad = Buffer.alloc((4 - (g.length % 4)) % 4);
    glyphs.push(g, pad);
    off += g.length + pad.length;
  }
  loca.writeUInt32BE(off, regular.n * 4);
  const tables: Tables = { glyf: Buffer.concat(glyphs), loca, head: Buffer.from(regular.t['head']) };
  tables['head'].writeInt16BE(1, 50);
  for (const tag of ['maxp', 'hhea', 'hmtx', 'fpgm', 'prep', 'cvt ']) if (regular.t[tag]) tables[tag] = regular.t[tag];
  return { file: build(tables), map };
}

/**
 * On those same PCs Hwp writes regular and bold text with one and the same bold font. The copy
 * it was given has an odd blue value on bold text and an even one on the rest (convert-hwp.ps1):
 * the rest gets the regular face. Returns the bytes it was given when nothing has to change.
 */
export async function splitBold(bytes: Buffer, fontDir: string): Promise<Buffer> {
  const pairs = PAIRS.map((p) => ({ ...p, re: new RegExp(p.re.source.replace('$', '-Bold$')), own: p.re }))
    .filter((p) => [p.regular, p.bold].every((f) => fs.existsSync(path.join(fontDir, f))));
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const ctx = doc.context;
  const name = (v: unknown): string => String(v ?? '');
  const made = new Map<string, PDFRef | null>();
  const all = ctx.enumerateIndirectObjects().map(([, o]) => (o instanceof PDFDict ? name(o.get(PDFName.of('BaseFont'))) : ''));
  const regularOf = (ref: PDFRef): PDFRef | null => {
    const had = made.get(String(ref));
    if (had !== undefined) return had;
    let out: PDFRef | null = null;
    const font = ctx.lookup(ref, PDFDict);
    const pair = pairs.find((p) => p.re.test(name(font.get(PDFName.of('BaseFont')))));
    const kids = font.lookup(PDFName.of('DescendantFonts'));
    // A PDF that also has the regular face was written properly.
    if (pair && kids instanceof PDFArray && !all.some((n) => pair.own.test(n))) {
      const cid = kids.lookup(0, PDFDict);
      const desc = cid.lookup(PDFName.of('FontDescriptor'), PDFDict);
      const raw = Buffer.from(decodePDFRawStream(desc.lookup(PDFName.of('FontFile2')) as PDFRawStream).decode());
      const read = (f: string): Font => parse(fs.readFileSync(path.join(fontDir, f)));
      const cut = regularFor(raw, read(pair.regular), read(pair.bold));
      if (cut) {
        const base = PDFName.of(name(font.get(PDFName.of('BaseFont'))).slice(1).replace(/-Bold$/, ''));
        const d = desc.clone(ctx);
        d.set(PDFName.of('FontName'), base);
        d.delete(PDFName.of('CIDSet'));
        d.set(PDFName.of('FontFile2'), ctx.register(ctx.flateStream(cut.file, { Length1: cut.file.length })));
        const c = cid.clone(ctx);
        c.set(PDFName.of('BaseFont'), base);
        c.set(PDFName.of('FontDescriptor'), ctx.register(d));
        c.set(PDFName.of('CIDToGIDMap'), ctx.register(ctx.flateStream(cut.map)));
        const f = font.clone(ctx);
        f.set(PDFName.of('BaseFont'), base);
        f.set(PDFName.of('DescendantFonts'), ctx.obj([ctx.register(c)]));
        out = ctx.register(f);
      }
    }
    made.set(String(ref), out);
    return out;
  };

  let changed = false;
  for (const page of doc.getPages()) {
    const fonts = page.node.Resources()?.lookup(PDFName.of('Font'));
    const body = page.node.Contents();
    if (!(fonts instanceof PDFDict) || !body) continue;
    const twin = new Map<string, string>();
    for (const [key, ref] of fonts.entries()) {
      const to = ref instanceof PDFRef ? regularOf(ref) : null;
      if (to) { twin.set(name(key), `${name(key)}Regular`); fonts.set(PDFName.of(`${name(key).slice(1)}Regular`), to); }
    }
    if (twin.size === 0) continue;
    const streams = body instanceof PDFArray ? body.asArray().map((r) => ctx.lookup(r)) : [body];
    const text = streams.map((s) => Buffer.from(decodePDFRawStream(s as PDFRawStream).decode()).toString('latin1')).join('\n');
    let bold = false;
    const next = text.replace(/[\d.]+\s+[\d.]+\s+([\d.]+)\s+rg\b|([\d.]+)\s+g\b|(\/[^\s/<>[\]()]+)(\s+[\d.]+\s+Tf\b)/g, (whole, rgb: string | undefined, gray: string | undefined, key: string, rest: string) => {
      const blue = rgb ?? gray;
      if (blue !== undefined) { bold = Math.round(Number(blue) * 255) % 2 === 1; return whole; }
      const to = twin.get(key);
      return to && !bold ? to + rest : whole;
    });
    if (next === text) continue;
    page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(Buffer.from(next, 'latin1'))));
    changed = true;
  }
  return changed ? Buffer.from(await doc.save({ updateFieldAppearances: false })) : bytes;
}
