// src/core/htmlPage.ts
// Makes an HTML file ready to be shown in a frame without network. Zero vscode imports.

import * as fs from 'fs';
import * as path from 'path';

/** The text of an HTML file, in the encoding it says it is in. */
export function decodeHtml(data: Buffer): string {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data);
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data);
  const said = /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(data.toString('latin1', 0, 4096))?.[1] ?? 'utf-8';
  // A page that says UTF-16 in a tag that can be read byte by byte is not in it.
  try { return new TextDecoder(/^utf-?16/i.test(said) ? 'utf-8' : said).decode(data); } catch { return data.toString('utf8'); }
}

export const isMarpHtml = (page: string): boolean => /<svg[^>]*\sdata-marpit-svg/i.test(page);

const TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon', svg: 'image/svg+xml',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
};
const LIMIT = 60_000_000;

/** Puts the pictures, styles and scripts that lie beside the file into the page. The frame cannot read files. */
export async function inlineLocal(page: string, dir: string): Promise<string> {
  let room = LIMIT;
  const kept = new Map<string, Promise<Buffer | null>>();
  const read = (from: string, ref: string, ok: RegExp): { file: string; data: Promise<Buffer | null> } | null => {
    const clean = ref.trim().replace(/&amp;/g, '&').replace(/[?#].*$/s, '');
    if (!clean || /^([a-z][\w+.-]*:|\/\/|\/)/i.test(clean) || !ok.test(clean)) return null;
    let file: string;
    try { file = path.resolve(from, decodeURIComponent(clean)); } catch { file = path.resolve(from, clean); }
    let data = kept.get(file);
    if (!data) {
      data = fs.promises.stat(file).then((s) => {
        if (!s.isFile() || s.size > room) return null;
        room -= s.size;
        return fs.promises.readFile(file);
      }).catch(() => null);
      kept.set(file, data);
    }
    return { file, data };
  };
  const swap = async (s: string, re: RegExp, make: (m: RegExpMatchArray) => Promise<string | null>): Promise<string> => {
    const out: string[] = [];
    let at = 0;
    for (const m of Array.from(s.matchAll(re))) {
      const now = await make(m);
      if (now === null) continue;
      out.push(s.slice(at, m.index), now);
      at = (m.index as number) + m[0].length;
    }
    return out.length ? out.join('') + s.slice(at) : s;
  };
  const media = /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg|woff2?|ttf|otf)$/i;
  const uri = async (from: string, ref: string): Promise<string | null> => {
    const r = read(from, ref, media);
    const data = await r?.data;
    return r && data ? `data:${TYPES[path.extname(r.file).slice(1).toLowerCase()]};base64,${data.toString('base64')}` : null;
  };
  const css = (s: string, from: string): Promise<string> => swap(s, /url\(\s*(["']?)([^"')]+)\1\s*\)/gi, async (m) => {
    const u = await uri(from, m[2]);
    return u && `url("${u}")`;
  });
  const attr = (tag: string, name: string): string | undefined => { const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag); return m?.[1] ?? m?.[2] ?? m?.[3]; };

  let s = await swap(page, /<link\b[^>]*>/gi, async (m) => {
    if (!/\bstylesheet\b/i.test(attr(m[0], 'rel') ?? '')) return null;
    const r = read(dir, attr(m[0], 'href') ?? '', /\.css$/i);
    const data = await r?.data;
    if (!r || !data) return null;
    const media_ = attr(m[0], 'media');
    return `<style${media_ ? ` media="${media_}"` : ''}>${(await css(data.toString('utf8'), path.dirname(r.file))).replace(/<\/style/gi, '<\\/style')}</style>`;
  });
  s = await swap(s, /(<script\b[^>]*?)\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))([^>]*>)\s*<\/script>/gi, async (m) => {
    const data = await read(dir, m[2] ?? m[3] ?? m[4], /\.m?js$/i)?.data;
    return data ? `${m[1]}${m[5]}${data.toString('utf8').replace(/<\/script/gi, '<\\/script')}</script>` : null;
  });
  s = await swap(s, /(<(?:img|image|source|input|video)\b[^>]*?\s(?:src|poster|href|xlink:href)\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi, async (m) => {
    const u = await uri(dir, m[2] ?? m[3]);
    return u && `${m[1]}"${u}"`;
  });
  s = await swap(s, /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, async (m) => m[1] + await css(m[2], dir) + m[3]);
  return swap(s, /(\sstyle\s*=\s*)"([^"]*url\([^"]*)"/gi, async (m) => `${m[1]}"${(await css(m[2].replace(/&quot;/g, "'"), dir)).replace(/"/g, "'")}"`);
}

/** The page with `first` before its own scripts and `last` at its end; undefined while Marp is still writing it. */
export function framePage(page: string, first: string, last: string): string | undefined {
  // The page may bring a policy that stops our script, or an order to go to another page.
  const s = page.replace(/<meta[^>]+http-equiv\s*=\s*["']?(?:content-security-policy|refresh)\b[^>]*>/gi, '');
  const end = s.toLowerCase().lastIndexOf('</body>');
  if (end < 0 && isMarpHtml(s)) return undefined;
  const at = end < 0 ? s.length : end;
  const head = /<head(?:\s[^>]*)?>/i.exec(s) ?? /<html(?:\s[^>]*)?>/i.exec(s) ?? /<!doctype[^>]*>/i.exec(s);
  const cut = head && head.index < at ? head.index + head[0].length : 0;
  return s.slice(0, cut) + first + s.slice(cut, at) + last + s.slice(at);
}

/** Whether the page gets something from the internet, which is not shown. */
export const usesNetwork = (page: string): boolean =>
  /<(?:img|script|source|iframe|video)\b[^>]*\ssrc\s*=\s*["']?(?:https?:)?\/\//i.test(page) || /<link\b(?=[^>]*stylesheet)[^>]*\shref\s*=\s*["']?(?:https?:)?\/\//i.test(page) || /url\(\s*["']?(?:https?:)?\/\//i.test(page);
