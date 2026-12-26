// src/core/docxMemos.ts
// Memos as the comments of a Word document (.docx, .docm). Only the parts that hold comments and the
// marks in the text are changed. Zero vscode imports.

import type { Comment, MemoEdit } from './types.js';
import { findPlace } from './wordText.js';
import { attr, BodyText, edited, escape, localTime, tags, type Edit } from './xmlText.js';
import { Zip } from './zip.js';

interface Run { at: number; open: string; props: string; /** its first child after the properties */ first: number; close: number; end: number }
interface Bit { at: number; open: number; tag: string; close: number; end: number; run: Run }
interface Mark { from?: number; to?: number; at?: number; tags: Edit[] }
interface Body { text: BodyText<{ para: number; bit: Bit }>; marks: Map<string, Mark> }
interface Note { id: string; at: number; end: number; open: number; paraId?: string; comment: Pick<Comment, 'body' | 'author' | 'createdAt'> }

/** Not laid out where they stand in the file, or not at all. */
const ELSEWHERE = new Set(['mc:Fallback', 'w:txbxContent', 'w:moveFrom']);
const TYPES = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function readBody(xml: string): Body {
  const text = new BodyText<{ para: number; bit: Bit }>();
  const marks = new Map<string, Mark>();
  const mark = (id: string): Mark => { const m = marks.get(id) ?? { tags: [] }; marks.set(id, m); return m; };
  const runs: Run[] = [];
  let bit: Bit | null = null;
  let para = 0;
  let away = 0;
  let props = -1;
  let deep = 0;   // the properties hold their earlier state, with properties of its own
  let notes: Mark[] = [];
  for (const t of tags(xml)) {
    if (t.kind === 'text') { if (bit && !away) text.add(xml, t.at, t.end, { para, bit }); continue; }
    if (ELSEWHERE.has(t.name) && t.kind !== 'empty') away += t.kind === 'open' ? 1 : -1;
    const run = runs[runs.length - 1];
    if (t.name.startsWith('w:comment')) {
      const m = mark(attr(xml.slice(t.at, t.end), 'w:id') ?? '');
      if (t.kind !== 'close') {
        if (t.name === 'w:commentRangeStart') m.from = text.key.length;
        else if (t.name === 'w:commentRangeEnd') m.to = text.key.length;
        else { m.at = text.key.length; notes.push(m); }
        m.tags.push({ at: t.at, end: t.end, text: '' });
      }
    }
    if (run && run.first < 0 && props < 0 && t.at > run.at) {
      if (t.name === 'w:rPr' && t.kind === 'open') { props = t.at; deep = 1; }
      else if (t.name === 'w:rPr') { run.props = xml.slice(t.at, t.end); run.first = t.end; }
      else run.first = t.at;
    } else if (run && props >= 0 && t.name === 'w:rPr' && t.kind !== 'empty') {
      deep += t.kind === 'open' ? 1 : -1;
      if (deep === 0) {
        run.props = xml.slice(props, t.end);
        run.first = t.end;
        props = -1;
      }
    }
    switch (t.name) {
      case 'w:p': text.space(); if (!away) para++; break;
      case 'w:tab': case 'w:br': case 'w:cr': if (!away) text.space(); break;
      case 'w:r':
        if (t.kind === 'open') { runs.push({ at: t.at, open: xml.slice(t.at, t.end), props: '', first: -1, close: 0, end: 0 }); notes = []; }
        else if (t.kind === 'close' && run) {
          run.close = t.at; run.end = t.end; runs.pop();
          // The run of a comment reference goes with it, unless it holds something else.
          for (const m of notes) {
            const ref = m.tags[m.tags.length - 1];
            if (!xml.slice(run.first, ref.at).trim() && !xml.slice(ref.end, run.close).trim()) Object.assign(ref, { at: run.at, end: run.end });
          }
          notes = [];
        }
        break;
      case 'w:t':
        if (t.kind === 'open' && run) bit = { at: t.at, open: t.end, tag: xml.slice(t.at, t.end), close: 0, end: 0, run };
        else if (t.kind === 'close' && bit) { bit.close = t.at; bit.end = t.end; bit = null; }
        break;
    }
  }
  return { text, marks };
}

function readNotes(xml: string): Note[] {
  const out: Note[] = [];
  let cur: Note | null = null;
  let inText = false;
  let body = '';
  for (const t of tags(xml)) {
    const tag = (): string => xml.slice(t.at, t.end);
    if (t.name === 'w:comment' && t.kind === 'open') {
      body = '';
      cur = { id: attr(tag(), 'w:id') ?? '', at: t.at, end: 0, open: t.end, comment: { body: '', author: attr(tag(), 'w:author'), createdAt: attr(tag(), 'w:date') ?? '' } };
    } else if (t.name === 'w:comment' && t.kind === 'close' && cur) {
      cur.end = t.end;
      cur.comment.body = body.trim();
      out.push(cur);
      cur = null;
    } else if (!cur) continue;
    else if (t.name === 'w:p' && t.kind !== 'close') { cur.paraId = attr(tag(), 'w14:paraId'); if (body) body += '\n'; }
    else if (t.name === 'w:t') inText = t.kind === 'open';
    else if (t.name === 'w:br' || t.name === 'w:cr') body += '\n';
    else if (t.name === 'w:tab') body += '\t';
    else if (t.kind === 'text' && inText) body += plain(tag());
  }
  return out;
}
const plain = (s: string): string => attr(` x="${s.replace(/"/g, '&quot;')}"`, 'x') ?? '';

class Docx {
  readonly zip: Zip;
  readonly main: string;
  readonly rels: string;
  readonly links: string;
  constructor(b: Buffer) {
    this.zip = new Zip(b);
    const top = this.zip.read('_rels/.rels') ?? '';
    const doc = [...tags(top)].map((t) => top.slice(t.at, t.end)).find((t) => /\/officeDocument$/.test(attr(t, 'Type') ?? ''));
    this.main = (doc && attr(doc, 'Target') || 'word/document.xml').replace(/^\//, '');
    this.rels = this.main.replace(/[^/]*$/, '_rels/$&.rels');
    this.links = this.zip.read(this.rels) ?? '';
  }
  body(): string {
    const xml = this.zip.read(this.main);
    if (!xml || !/<w:document\b/.test(xml)) throw new Error('unknown kind of Word document');
    return xml;
  }
  /** A part the text refers to, by the last word of its type. */
  part(kind: string): string | undefined {
    for (const t of tags(this.links)) {
      const tag = this.links.slice(t.at, t.end);
      if (t.name.endsWith('Relationship') && (attr(tag, 'Type') ?? '').endsWith(`/${kind}`)) {
        const to = attr(tag, 'Target') ?? '';
        return to.startsWith('/') ? to.slice(1) : this.main.replace(/[^/]*$/, '') + to;
      }
    }
    return undefined;
  }
  notes(): Note[] { const p = this.part('comments'); return readNotes((p && this.zip.read(p)) || ''); }
}

export function docxMemos(b: Buffer): Comment[] {
  const d = new Docx(b);
  const notes = d.notes();
  if (notes.length === 0) return [];
  const { text, marks } = readBody(d.body());
  return notes.flatMap((n) => {
    const m = marks.get(n.id);
    if (!m || !n.comment.body) return [];
    const to = m.to ?? m.at ?? 0;
    return [{ ...n.comment, id: `w${n.id}`, native: true as const, anchor: text.anchor(Math.min(m.from ?? to, to), to) }];
  });
}

const paragraphs = (body: string, paraId?: string): string => body.split(/\r?\n/).map((line, i, all) => `<w:p${i === all.length - 1 && paraId ? ` w14:paraId="${paraId}"` : ''}>`
  + `${i === 0 ? '<w:r><w:annotationRef/></w:r>' : ''}<w:r><w:t xml:space="preserve">${escape(line)}</w:t></w:r></w:p>`).join('');

/** The document with the change; throws when a memo has no place in it. */
export function editDocx(b: Buffer, edit: MemoEdit): Buffer {
  const d = new Docx(b);
  if (d.zip.names.some((n) => n.startsWith('_xmlsignatures/'))) throw new Error('signed');
  const xml = d.body();
  const { text, marks } = readBody(xml);
  let part = d.part('comments');
  if ('add' in edit) {
    const notes = d.notes();
    let id = Math.max(-1, ...notes.map((n) => Number(n.id) || 0), ...[...marks.keys()].map((n) => Number(n) || 0));
    let all = part && d.zip.read(part);
    if (!part || !all) {
      const w = attr(/<w:document\b[^>]*>/.exec(xml)?.[0] ?? '', 'xmlns:w');
      all = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:comments xmlns:w="${w}"></w:comments>`;
      part = addPart(d);
    }
    let added = '';
    // One at a time: a run may be cut more than once.
    let cur = xml;
    for (const a of edit.add) {
      id++;
      const body = readBody(cur).text;
      const f = findPlace(body.key, a.anchor);
      if (!f) throw new Error('the place was not found');
      const [from, to] = f.exact || f.whole ? [f.from, f.to] : body.paragraph(f.from);
      cur = edited(cur, [
        ...cut(body.chars[from], true, `<w:commentRangeStart w:id="${id}"/>`),
        ...cut(body.chars[to - 1], false, `<w:commentRangeEnd w:id="${id}"/><w:r><w:commentReference w:id="${id}"/></w:r>`),
      ].filter((e, i, l) => l.findIndex((o) => o.at === e.at && o.end === e.end && o.text === e.text) === i));
      added += `<w:comment w:id="${id}" w:author="${escape(a.author)}" w:date="${localTime(a.createdAt)}" w:initials="${escape(a.author.slice(0, 2))}">${paragraphs(a.body)}</w:comment>`;
    }
    d.zip.write(d.main, cur);
    all = all.replace(/(<w:comments\b(?:[^>"']|"[^"]*"|'[^']*')*?)\s*\/>\s*$/, '$1></w:comments>');
    const end = all.lastIndexOf('</w:comments>');
    if (end < 0) throw new Error('unknown kind of comments');
    d.zip.write(part, all.slice(0, end) + added + all.slice(end));
    return d.zip.toBuffer();
  }
  const id = 'update' in edit ? edit.update : edit.remove;
  const notes = d.notes();
  const note = notes.find((n) => `w${n.id}` === id);
  if (!part || !note) throw new Error('the memo is no longer in the file');
  const all = d.zip.read(part) as string;
  if ('update' in edit) {
    d.zip.write(part, edited(all, [{ at: note.open, end: note.end - '</w:comment>'.length, text: paragraphs(edit.body, note.paraId) }]));
    return d.zip.toBuffer();
  }
  d.zip.write(part, edited(all, [{ at: note.at, end: note.end, text: '' }]));
  d.zip.write(d.main, edited(xml, marks.get(note.id)?.tags ?? []));
  if (note.paraId) forget(d, note.paraId);
  return d.zip.toBuffer();
}

/** Put `mark` before or after a character, cutting its run where needed. */
function cut(c: { at: number; end: number; bit: Bit }, before: boolean, mark: string): Edit[] {
  const { bit } = c;
  const { run } = bit;
  const ins = (at: number, text: string): Edit => ({ at, end: at, text });
  const again = `</w:r>${mark}${run.open}${run.props}`;
  if (before && c.at === bit.open) return [bit.at === run.first ? ins(run.at, mark) : ins(bit.at, again)];
  if (!before && c.end === bit.close) return [bit.end === run.close ? ins(run.end, mark) : ins(bit.end, again)];
  const keep: Edit[] = /xml:space\s*=\s*["']preserve/.test(bit.tag) ? [] : [{ at: bit.at, end: bit.open, text: '<w:t xml:space="preserve">' }];
  return [...keep, ins(before ? c.at : c.end, `</w:t>${again}<w:t xml:space="preserve">`)];
}

/** Add an empty comments part to the lists of the file. */
function addPart(d: Docx): string {
  const part = d.main.replace(/[^/]*$/, 'comments.xml');
  if (d.zip.names.includes(part) || !d.links.includes('</Relationships>')) throw new Error('unknown kind of Word document');
  let n = 1;
  while (d.links.includes(`"rIdMemo${n}"`)) n++;
  d.zip.write(d.rels, d.links.replace('</Relationships>', `<Relationship Id="rIdMemo${n}" Type="${TYPES}/comments" Target="comments.xml"/></Relationships>`));
  const types = d.zip.read('[Content_Types].xml') ?? '';
  if (!types.includes('</Types>')) throw new Error('unknown kind of Word document');
  d.zip.write('[Content_Types].xml', types.replace('</Types>', `<Override PartName="/${part}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/></Types>`));
  return part;
}

/** Remove what newer versions of Word keep about a comment elsewhere; its answers stay as comments. */
function forget(d: Docx, paraId: string): void {
  const drop = (kind: string, name: string, key: string, value: string): string | undefined => {
    const part = d.part(kind);
    const xml = part && d.zip.read(part);
    if (!part || !xml) return undefined;
    let gone: string | undefined;
    const edits: Edit[] = [];
    let open: Edit | null = null;
    for (const t of tags(xml)) {
      if (!t.name.endsWith(`:${name}`)) continue;
      const tag = xml.slice(t.at, t.end);
      if (t.kind === 'close') { if (open) { open.end = t.end; open = null; } }
      else if (attr(tag, `[\\w]+:${key}`) === value) {
        gone = tag;
        edits.push({ at: t.at, end: t.end, text: '' });
        if (t.kind === 'open') open = edits[edits.length - 1];
      } else if (attr(tag, '[\\w]+:paraIdParent') === value) edits.push({ at: t.at, end: t.end, text: tag.replace(/\s\w+:paraIdParent="[^"]*"/, '') });
    }
    if (edits.length) d.zip.write(part, edited(xml, edits));
    return gone;
  };
  drop('commentsExtended', 'commentEx', 'paraId', paraId);
  const ids = drop('commentsIds', 'commentId', 'paraId', paraId);
  const durable = ids && attr(ids, '[\\w]+:durableId');
  if (durable) drop('commentsExtensible', 'commentExtensible', 'durableId', durable);
}
