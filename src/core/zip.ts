// src/core/zip.ts
// Reads a zip file and writes it again with some parts changed. Every other part keeps its bytes
// and its place, which .hwpx needs (its `mimetype` comes first and is not compressed).
// Zero vscode imports.

import { deflateRawSync, inflateRawSync } from 'zlib';

interface Part { name: string; raw: Buffer; flags: number; method: number; stamp: Buffer; crc: number; size: number; data: Buffer; extra: Buffer; attrs: Buffer }

const TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(b: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = TABLE[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export class Zip {
  private readonly _parts: Part[] = [];

  constructor(b: Buffer) {
    let end = b.length - 22;
    while (end >= 0 && end > b.length - 66000 && b.readUInt32LE(end) !== 0x06054b50) end--;
    if (end < 0 || b.readUInt32LE(end) !== 0x06054b50) throw new Error('not a zip file');
    const count = b.readUInt16LE(end + 10);
    let at = b.readUInt32LE(end + 16);
    if (count === 0xffff || at === 0xffffffff) throw new Error('zip64');
    for (let i = 0; i < count; i++) {
      if (b.readUInt32LE(at) !== 0x02014b50) throw new Error('damaged zip file');
      const [n, x, c] = [b.readUInt16LE(at + 28), b.readUInt16LE(at + 30), b.readUInt16LE(at + 32)];
      const flags = b.readUInt16LE(at + 8);
      const packed = b.readUInt32LE(at + 20);
      const local = b.readUInt32LE(at + 42);
      if (flags & 1) throw new Error('encrypted zip file');
      if (packed === 0xffffffff || local === 0xffffffff) throw new Error('zip64');
      const from = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
      const raw = b.subarray(at + 46, at + 46 + n);
      this._parts.push({
        name: raw.toString('utf8'), raw, flags: flags & ~8, method: b.readUInt16LE(at + 10), stamp: b.subarray(at + 12, at + 16),
        crc: b.readUInt32LE(at + 16), size: b.readUInt32LE(at + 24), data: b.subarray(from, from + packed),
        extra: b.subarray(at + 46 + n, at + 46 + n + x), attrs: b.subarray(at + 36, at + 42),
      });
      at += 46 + n + x + c;
    }
  }

  get names(): string[] { return this._parts.map((p) => p.name); }

  read(name: string): string | undefined {
    const p = this._parts.find((q) => q.name === name);
    if (!p) return undefined;
    if (p.method !== 0 && p.method !== 8) throw new Error('unknown compression');
    return (p.method ? inflateRawSync(p.data) : p.data).toString('utf8');
  }

  write(name: string, text: string): void {
    const plain = Buffer.from(text, 'utf8');
    const old = this._parts.find((q) => q.name === name);
    const now = { method: 8, crc: crc32(plain), size: plain.length, data: deflateRawSync(plain) };
    if (old) Object.assign(old, now);
    else this._parts.push({ name, raw: Buffer.from(name), flags: 0x800, stamp: this._parts[0]?.stamp ?? Buffer.from([0, 0, 0x21, 0]), extra: Buffer.alloc(0), attrs: Buffer.alloc(6), ...now });
  }

  toBuffer(): Buffer {
    const out: Buffer[] = [];
    const list: Buffer[] = [];
    let at = 0;
    for (const p of this._parts) {
      const h = Buffer.alloc(30);
      h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(p.flags, 6); h.writeUInt16LE(p.method, 8); p.stamp.copy(h, 10);
      h.writeUInt32LE(p.crc, 14); h.writeUInt32LE(p.data.length, 18); h.writeUInt32LE(p.size, 22); h.writeUInt16LE(p.raw.length, 26);
      const c = Buffer.alloc(46);
      c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); h.copy(c, 8, 6, 28);
      c.writeUInt16LE(p.extra.length, 30); p.attrs.copy(c, 36); c.writeUInt32LE(at, 42);
      out.push(h, p.raw, p.data);
      list.push(c, p.raw, p.extra);
      at += 30 + p.raw.length + p.data.length;
    }
    const size = list.reduce((n, b) => n + b.length, 0);
    const e = Buffer.alloc(22);
    e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(this._parts.length, 8); e.writeUInt16LE(this._parts.length, 10); e.writeUInt32LE(size, 12); e.writeUInt32LE(at, 16);
    return Buffer.concat([...out, ...list, e]);
  }
}
