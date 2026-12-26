// src/core/hwpxMemos.ts
// Memos as the memos of a Hangul document (.hwpx). Zero vscode imports.

import type { Comment, MemoEdit } from './types.js';
import { findPlace } from './wordText.js';
import { attr, BodyText, edited, escape, localTime, tags, type Edit } from './xmlText.js';
import { Zip } from './zip.js';

interface Para { lines: Edit[]; /** the section, cell or box it is in */ list: number }
interface Bit { section: number; at: number; open: number; tag: string; close: number; end: number; p: Para }
interface Memo { section: number; id: string; from: number; to: number; body: string; author?: string; createdAt: string; /** the paragraphs of the memo */ text: Edit; tags: Edit[]; paras: Para[] }
interface Body { files: string[]; xml: string[]; text: BodyText<{ para: number; bit: Bit }>; memos: Memo[] }

/** Laid out elsewhere than where they stand in the file. */
const ELSEWHERE = new Set(['hp:header', 'hp:footer', 'hp:footNote', 'hp:endNote', 'hp:hiddenComment', 'hp:fieldBegin']);
/** "%%me", the number Hwp gives memo fields. */
const FIELD = 623209829;

function readBody(zip: Zip): Body {
  const files = zip.names.filter((n) => /^Contents\/section\d+\.xml$/.test(n)).sort((a, b) => Number(/\d+/.exec(a)) - Number(/\d+/.exec(b)));
  const xmls = files.map((f) => zip.read(f) as string);
  const text = new BodyText<{ para: number; bit: Bit }>();
  const memos: Memo[] = [];
  let count = 0;
  xmls.forEach((xml, section) => {
    const paras: Array<Para & { n: number }> = [];
    const ctrls: Array<{ at: number; mine: Edit[]; other: boolean }> = [];
    const lists = [-section];
    let bit: Bit | null = null;
    let away = 0;
    let lines = -1;
    let memo: Memo | null = null;
    let deep = 0;
    let param = '';
    for (const t of tags(xml)) {
      const tag = (): string => xml.slice(t.at, t.end);
      const p = paras[paras.length - 1];
      if (t.kind === 'text') {
        if (memo) { if (bit) memo.body += plain(tag()); else if (param) { if (param === 'Author') memo.author = plain(tag()); else if (param === 'CreateDateTime') memo.createdAt = plain(tag()); } }
        else if (bit && !away && p) text.add(xml, t.at, t.end, { para: p.n, bit });
        continue;
      }
      const ctrl = ctrls[ctrls.length - 1];
      if (t.name === 'hp:fieldBegin' && t.kind === 'open') {
        if (attr(tag(), 'type') === 'MEMO' && !memo) {
          memo = { section, id: attr(tag(), 'id') ?? '', from: text.key.length, to: -1, body: '', createdAt: '', text: { at: 0, end: 0, text: '' }, tags: [{ at: t.at, end: 0, text: '' }], paras: p ? [p] : [] };
          deep = away;
        }
      }
      if (t.name === 'hp:fieldEnd' && t.kind !== 'close') {
        const m = memos.find((x) => x.section === section && x.id === attr(tag(), 'beginIDRef') && x.to < 0);
        if (m) {
          m.to = text.key.length;
          const e: Edit = { at: t.at, end: t.end, text: '' };
          m.tags.push(e);
          if (p) m.paras.push(p);
          ctrl?.mine.push(e);
        } else if (ctrl) ctrl.other = true;
      } else if (ctrl && t.name !== 'hp:ctrl' && !memo) ctrl.other = true;
      if (ELSEWHERE.has(t.name) && t.kind !== 'empty') away += t.kind === 'open' ? 1 : -1;
      if (memo && t.name === 'hp:fieldBegin' && t.kind === 'close' && away === deep) {
        memo.tags[0].end = t.end;
        memo.body = memo.body.replace(/^\n/, '').trim();
        ctrl?.mine.push(memo.tags[0]);
        memos.push(memo);
        memo = null;
        continue;
      }
      switch (t.name) {
        case 'hp:p':
          if (memo) { if (t.kind === 'open') { memo.body += '\n'; memo.text.at ||= t.at; } else memo.text.end = t.end; }
          text.space();
          if (t.kind === 'open') paras.push({ lines: [], n: ++count, list: lists[lists.length - 1] }); else if (t.kind === 'close') paras.pop();
          break;
        case 'hp:subList': if (t.kind === 'open') lists.push(++count); else if (t.kind === 'close') lists.pop(); break;
        case 'hp:ctrl':
          if (t.kind === 'open') ctrls.push({ at: t.at, mine: [], other: false });
          else if (t.kind === 'close') {
            const c = ctrls.pop();
            // A control that holds nothing but the mark goes with it.
            if (c && c.mine.length === 1 && !c.other) Object.assign(c.mine[0], { at: c.at, end: t.end });
          }
          break;
        case 'hp:linesegarray':
          if (t.kind === 'open') lines = t.at;
          else p?.lines.push({ at: t.kind === 'empty' ? t.at : lines, end: t.end, text: '' });
          break;
        case 'hp:t':
          if (t.kind === 'open' && p) bit = { section, at: t.at, open: t.end, tag: tag(), close: 0, end: 0, p };
          else if (t.kind === 'close' && bit) { bit.close = t.at; bit.end = t.end; bit = null; }
          break;
        case 'hp:lineBreak': if (memo) memo.body += '\n'; else text.space(); break;
        case 'hp:tab': case 'hp:nbSpace': case 'hp:fwSpace': if (memo) memo.body += ' '; else if (!away) text.space(); break;
        case 'hp:stringParam': param = t.kind === 'open' ? attr(tag(), 'name') ?? '' : ''; break;
      }
    }
  });
  return { files, xml: xmls, text, memos: memos.filter((m) => m.to >= 0) };
}
const plain = (s: string): string => attr(` x="${s.replace(/"/g, '&quot;')}"`, 'x') ?? '';

const name = (m: Memo): string => `h${m.section}:${m.id}`;

export function hwpxMemos(b: Buffer): Comment[] {
  const { text, memos } = readBody(new Zip(b));
  return memos.filter((m) => m.body).map((m) => ({ id: name(m), native: true, body: m.body, author: m.author, createdAt: m.createdAt, anchor: text.anchor(m.from, m.to) }));
}

/** Write the sections again. The stored line breaks of changed paragraphs go: they count characters. */
function save(zip: Zip, body: Body, changes: Map<number, Edit[]>, paras: Para[]): void {
  body.files.forEach((f, i) => {
    const edits = changes.get(i);
    if (edits) zip.write(f, edited(body.xml[i], [...edits, ...new Set(paras.flatMap((p) => p.lines))]));
  });
}

function removal(memos: Memo[]): Map<number, Edit[]> {
  const out = new Map<number, Edit[]>();
  for (const m of memos) out.set(m.section, [...(out.get(m.section) ?? []), ...m.tags]);
  return out;
}

/** The document without its memos: Hwp prints them beside a smaller page. */
export function withoutHwpxMemos(b: Buffer): Buffer {
  const zip = new Zip(b);
  const body = readBody(zip);
  if (body.memos.length === 0) return b;
  for (const [section, edits] of removal(body.memos)) {
    save(zip, body, new Map([[section, edits]]), body.memos.filter((m) => m.section === section).flatMap((m) => m.paras));
  }
  return zip.toBuffer();
}

export function editHwpx(b: Buffer, edit: MemoEdit): Buffer {
  const zip = new Zip(b);
  if (/<\w+:encryption-data\b/.test(zip.read('META-INF/manifest.xml') ?? '')) throw new Error('encrypted');
  const body = readBody(zip);
  if (!('add' in edit)) {
    const id = 'update' in edit ? edit.update : edit.remove;
    const m = body.memos.find((x) => name(x) === id);
    if (!m) throw new Error('the memo is no longer in the file');
    if ('update' in edit) save(zip, body, new Map([[m.section, [{ ...m.text, text: paragraphs(zip, edit.body) }]]]), []);
    else save(zip, body, removal([m]), m.paras);
    return zip.toBuffer();
  }
  let used = new Set(body.xml.flatMap((x) => [...x.matchAll(/\bid="(\d+)"/g)].map((m) => m[1])));
  let cur = body;
  let last = body.memos.length;
  for (const a of edit.add) {
    const f = findPlace(cur.text.key, a.anchor);
    if (!f) throw new Error('the place was not found');
    const [from, end] = f.exact || f.whole ? [f.from, f.to] : cur.text.paragraph(f.from);
    let to = end;
    // Both ends of a memo are in the same cell or box, or in the text outside of any.
    const where = cur.text.chars[from].bit;
    const beside = (b: Bit): boolean => b.section === where.section && b.p.list === where.p.list;
    while (!beside(cur.text.chars[to - 1].bit)) to--;
    let id = 1283650000 + last;
    while (used.has(String(id))) id++;
    used = used.add(String(id));
    last++;
    const c = cur.text.chars[from];
    const e = cur.text.chars[to - 1];
    save(zip, cur, new Map([[c.bit.section, [cut(c, true, begin(zip, id, last, a)), cut(e, false, `<hp:ctrl><hp:fieldEnd beginIDRef="${id}" fieldid="${FIELD}"/></hp:ctrl>`)]]]), [c.bit.p, e.bit.p]);
    cur = readBody(zip);
  }
  return zip.toBuffer();
}

function cut(c: { at: number; end: number; bit: Bit }, before: boolean, mark: string): Edit {
  const { bit } = c;
  const [at, text] = before
    ? (c.at === bit.open ? [bit.at, mark] : [c.at, `</hp:t>${mark}${bit.tag}`])
    : (c.end === bit.close ? [bit.end, mark] : [c.end, `</hp:t>${mark}${bit.tag}`]);
  return { at, end: at, text };
}

function begin(zip: Zip, id: number, n: number, a: { body: string; author: string; createdAt: string }): string {
  const t = new Date(a.createdAt);
  // A Windows file time in two halves.
  const time = (BigInt(t.getTime()) + 11644473600000n) * 10000n;
  const author = escape(a.author.replace(/[/\\;]/g, ' '));
  return `<hp:ctrl><hp:fieldBegin id="${id}" type="MEMO" name="" editable="1" dirty="1" zorder="${n}" fieldid="${FIELD}"><hp:parameters cnt="7" name=""><hp:integerParam name="Prop">0</hp:integerParam>`
    + `<hp:stringParam name="Command">MEMO/65535/${n}/${time & 0xffffffffn}/${time >> 32n}/${author}/\\;;</hp:stringParam><hp:stringParam name="ID">memo${n}</hp:stringParam><hp:integerParam name="Number">${n}</hp:integerParam>`
    + `<hp:stringParam name="Author">${author}</hp:stringParam><hp:stringParam name="MemoShapeIDRef">65535</hp:stringParam><hp:stringParam name="CreateDateTime">${localTime(a.createdAt)}</hp:stringParam></hp:parameters>`
    + `<hp:subList id="" textDirection="HORIZONTAL" lineWrap="BREAK" vertAlign="TOP" linkListIDRef="0" linkListNextIDRef="0" textWidth="0" textHeight="0" hasTextRef="0" hasNumRef="0">${paragraphs(zip, a.body)}</hp:subList></hp:fieldBegin></hp:ctrl>`;
}

function paragraphs(zip: Zip, body: string): string {
  // The look of the first style, which is the plain text of the document.
  const style = /<hh:style\b[^>]*\bid="0"[^>]*>/.exec(zip.read('Contents/header.xml') ?? '')?.[0] ?? '';
  const [para, char] = [attr(style, 'paraPrIDRef') ?? '0', attr(style, 'charPrIDRef') ?? '0'];
  return body.split(/\r?\n/).map((line) => `<hp:p id="0" paraPrIDRef="${para}" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0"><hp:run charPrIDRef="${char}"><hp:t>${escape(line)}</hp:t></hp:run></hp:p>`).join('');
}
