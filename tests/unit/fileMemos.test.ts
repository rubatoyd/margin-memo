// tests/unit/fileMemos.test.ts — memos inside Word, Hangul and PDF files.
import assert from 'assert';
import * as fs from 'fs';
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { docxMemos, editDocx } from '../../src/core/docxMemos.js';
import { editHwpx, hwpxMemos, withoutHwpxMemos } from '../../src/core/hwpxMemos.js';
import { editPdf, pdfMemos } from '../../src/core/pdfMemos.js';
import { PREAMBLE, assembleReviewPrompt } from '../../src/core/prompt.js';
import type { MemoEdit } from '../../src/core/types.js';
import { Zip } from '../../src/core/zip.js';

const EMPTY = Buffer.from('504b0506000000000000000000000000000000000000', 'hex');
const anchor = (text: string, contextBefore = '', contextAfter = '') => ({ text, sourceOffset: -1, contextBefore, contextAfter });
const memo = (text: string, body: string, ...c: string[]) => ({ anchor: anchor(text, ...c), body, createdAt: '2026-12-26T12:00:00.000Z', author: 'A & B' });
const add = (...m: Array<ReturnType<typeof memo>>): MemoEdit => ({ add: m });

function docx(body: string): Buffer {
  const z = new Zip(EMPTY);
  z.write('[Content_Types].xml', '<Types xmlns="t"><Default Extension="xml" ContentType="application/xml"/></Types>');
  z.write('_rels/.rels', '<Relationships><Relationship Id="r1" Type="http://x/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  z.write('word/_rels/document.xml.rels', '<Relationships><Relationship Id="r1" Type="http://x/styles" Target="styles.xml"/></Relationships>');
  z.write('word/document.xml', `<w:document xmlns:w="W"><w:body>${body}</w:body></w:document>`);
  return z.toBuffer();
}
const BOLD = '<w:r w:rsidR="1"><w:rPr><w:b/><w:rPrChange w:id="9"><w:rPr><w:i/></w:rPr></w:rPrChange></w:rPr><w:t>the brown &amp; quick</w:t></w:r>';
const DOC = docx(`<w:p><w:r><w:t xml:space="preserve">One </w:t></w:r>${BOLD}<w:r><w:tab/><w:t>fox</w:t></w:r></w:p><w:p><w:r><w:t>Second paragraph here.</w:t></w:r></w:p>`);
const main = (b: Buffer): string => new Zip(b).read('word/document.xml') as string;
const words = (x: string): string => x.replace(/<[^>]+>/g, '');

describe('memos in a Word document', () => {
  it('writes a comment around part of a run and reads it back', () => {
    const b = editDocx(DOC, add(memo('brown & quick fo', 'two\nlines <x>')));
    const [m] = docxMemos(b);
    assert.deepStrictEqual([m.id, m.body, m.author, m.anchor.text], ['w0', 'two\nlines <x>', 'A & B', 'brown & quick fo']);
    assert.strictEqual(words(main(b)), words(main(DOC)));
    // the second half of a cut run looks as the first
    assert.strictEqual(main(b).split('<w:rPrChange').length, 3);
    assert.ok((new Zip(b).read('[Content_Types].xml') as string).includes('/word/comments.xml'));
  });
  it('keeps several memos, changes one and deletes one', () => {
    let b = editDocx(DOC, add(memo('brown', 'a'), memo('brown & quick', 'b'), memo('Second', 'c')));
    assert.deepStrictEqual(docxMemos(b).map((m) => m.anchor.text), ['brown', 'brown & quick', 'Second']);
    b = editDocx(b, { update: 'w1', body: 'B2' });
    b = editDocx(b, { remove: 'w0' });
    assert.deepStrictEqual(docxMemos(b).map((m) => [m.id, m.body]), [['w1', 'B2'], ['w2', 'c']]);
    assert.ok(!main(b).includes('w:id="0"'));
    b = editDocx(editDocx(b, { remove: 'w1' }), { remove: 'w2' });
    assert.ok(!main(b).includes('w:comment'));
    assert.strictEqual(words(main(b)), words(main(DOC)));
  });
  it('finds a selection with a list number the file does not hold', () => {
    const b = editDocx(DOC, add(memo('One the brown & quick fox 1. Second paragraph here.', 'x')));
    assert.strictEqual(docxMemos(b)[0].anchor.text, 'One the brown & quick fox Second paragraph here.');
  });
  it('deletes what newer Word versions keep about a comment, and keeps its answers', () => {
    const z = new Zip(editDocx(DOC, add(memo('brown', 'q'), memo('brown', 'answer'))));
    z.write('word/comments.xml', (z.read('word/comments.xml') as string).replace('<w:p>', '<w:p w14:paraId="AA">').replace('w:id="1"', 'w:id="1" x="1"').replace(/(x="1".*?)<w:p>/, '$1<w:p w14:paraId="BB">'));
    z.write('word/ex.xml', '<w15:commentsEx><w15:commentEx w15:paraId="AA" w15:done="0"/><w15:commentEx w15:paraId="BB" w15:paraIdParent="AA" w15:done="0"/></w15:commentsEx>');
    z.write('word/_rels/document.xml.rels', (z.read('word/_rels/document.xml.rels') as string).replace('</R', '<Relationship Id="e" Type="http://x/commentsExtended" Target="ex.xml"/></R'));
    const b = editDocx(z.toBuffer(), { remove: 'w0' });
    assert.strictEqual(new Zip(b).read('word/ex.xml'), '<w15:commentsEx><w15:commentEx w15:paraId="BB" w15:done="0"/></w15:commentsEx>');
    assert.strictEqual(docxMemos(b).length, 1);
  });
  it('refuses a signed document and a text that is not there', () => {
    const z = new Zip(DOC);
    z.write('_xmlsignatures/sig1.xml', '<x/>');
    assert.throws(() => editDocx(z.toBuffer(), add(memo('brown', 'a'))), /signed/);
    assert.throws(() => editDocx(DOC, add(memo('nothing of the kind', 'a'))), /not found/);
  });
});

const LINES = '<hp:linesegarray><hp:lineseg textpos="0"/></hp:linesegarray>';
function hwpx(): Buffer {
  const z = new Zip(EMPTY);
  z.write('mimetype', 'application/hwp+zip');
  z.write('Contents/header.xml', '<hh:head><hh:style id="0" type="PARA" paraPrIDRef="3" charPrIDRef="7"/></hh:head>');
  z.write('Contents/section0.xml', `<hs:sec><hp:p id="1"><hp:run charPrIDRef="0"><hp:ctrl><hp:header><hp:subList><hp:p><hp:run><hp:t>머리글</hp:t></hp:run></hp:p></hp:subList></hp:header></hp:ctrl><hp:t>교육과 사회는 서로 닿아 있다.</hp:t></hp:run>${LINES}</hp:p><hp:p id="2"><hp:run charPrIDRef="1"><hp:t>둘째 문단</hp:t></hp:run>${LINES}</hp:p></hs:sec>`);
  return z.toBuffer();
}
describe('memos in a Hangul document', () => {
  const sec = (b: Buffer): string => new Zip(b).read('Contents/section0.xml') as string;
  it('writes, reads, changes and deletes a memo', () => {
    let b = editHwpx(hwpx(), add(memo('사회는 서로', '첫 줄\n둘째 줄')));
    const [m] = hwpxMemos(b);
    assert.deepStrictEqual([m.body, m.author, m.anchor.text], ['첫 줄\n둘째 줄', 'A & B', '사회는 서로']);
    // the stored line breaks of the changed paragraph only
    assert.strictEqual(sec(b).split('linesegarray>').length, 3);
    b = editHwpx(b, { update: m.id, body: '고침' });
    assert.deepStrictEqual(hwpxMemos(b).map((x) => x.body), ['고침']);
    b = editHwpx(b, { remove: m.id });
    assert.strictEqual(sec(b).replace(/<\/hp:t><hp:t>/g, ''), sec(hwpx()).replace(LINES, ''));
  });
  it('goes from one paragraph into the next', () => {
    const b = editHwpx(hwpx(), add(memo('닿아 있다. 둘째', 'a')));
    assert.strictEqual(hwpxMemos(b)[0].anchor.text, '닿아 있다. 둘째');
    assert.ok(!sec(b).includes('linesegarray'));
  });
  it('takes the memos out for the layout', () => {
    const b = withoutHwpxMemos(editHwpx(hwpx(), add(memo('사회는', 'a'), memo('사회는 서로 닿아', 'b'), memo('둘째', 'c'))));
    assert.ok(!sec(b).includes('MEMO') && !sec(b).includes('fieldEnd'));
    assert.strictEqual(words(sec(b)), words(sec(hwpx())));
    const plain = hwpx();
    assert.strictEqual(withoutHwpxMemos(plain), plain);
  });
  it('keeps the first part first', () => { assert.strictEqual(new Zip(editHwpx(hwpx(), add(memo('둘째', 'c')))).names[0], 'mimetype'); });
});

async function pdf(useObjectStreams: boolean): Promise<Buffer> {
  const d = await PDFDocument.create();
  const font = await d.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < 3; i++) d.addPage([300, 400]).drawText(`Page ${i + 1}`, { x: 30, y: 300, font });
  return Buffer.from(await d.save({ useObjectStreams }));
}
const spot = (page: number) => ({ page, quads: [[30, 312, 80, 312, 30, 297, 80, 297]] });
describe('memos in a PDF file', () => {
  for (const streams of [true, false]) {
    it(`appends, changes and removes annotations (${streams ? 'stream' : 'table'})`, async () => {
      const b0 = await pdf(streams);
      const grow = (b: Buffer, e: MemoEdit): Buffer => Buffer.concat([b, editPdf(b, e)]);
      let b = grow(b0, { add: [{ ...memo('', '메모 하나'), spot: spot(2) }, { ...memo('', 'two'), spot: spot(2) }] });
      assert.ok(b.subarray(0, b0.length).equals(b0));
      const [m, n] = pdfMemos(b);
      assert.deepStrictEqual([m.body, m.author, m.spot, m.covered, m.createdAt], ['메모 하나', 'A & B', spot(2), true, '2026-12-26T12:00:00.000Z']);
      b = grow(b, { update: m.id, body: '고침 (괄호)' });
      b = grow(b, { remove: n.id });
      assert.deepStrictEqual(pdfMemos(b).map((x) => [x.id, x.body]), [[m.id, '고침 (괄호)']]);
      const other = await PDFDocument.load(b);
      assert.strictEqual(other.getPageCount(), 3);
      assert.strictEqual(other.getPage(1).node.Annots()?.size(), 1);
    });
  }
  it('refuses a signed file', async () => {
    const d = await PDFDocument.load(await pdf(false));
    d.catalog.set(PDFName.of('AcroForm'), d.context.obj({ SigFlags: 3, Fields: [] }));
    const b = Buffer.from(await d.save());
    assert.throws(() => editPdf(b, { add: [{ ...memo('', 'x'), spot: spot(1) }] }), /signed/);
  });
});

describe('the request before copied memos', () => {
  const files = [{ filename: 'a.md', comments: [{ id: '1', anchor: anchor('x'), body: 'b', createdAt: 'c' }] }];
  it('is the one the settings show', () => {
    assert.strictEqual(JSON.parse(fs.readFileSync('package.json', 'utf8')).contributes.configuration.properties['marginMemo.copyPrompt'].default, PREAMBLE);
  });
  it('can be changed or left out', () => {
    assert.ok(assembleReviewPrompt(files, '고쳐 주세요').startsWith('고쳐 주세요\n\n---\n\n# File: a.md'));
    assert.ok(assembleReviewPrompt(files, ' ').startsWith('# File: a.md'));
  });
});
