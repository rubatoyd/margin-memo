import * as assert from 'assert';
import { matchSlides, toSlide, toSource } from '../../src/core/deckMap.js';

const blocks = [{ line: 2, end: 3, text: '세수준' }, { line: 4, end: 7, text: '학생교실학생제도' }];
const lines = ['---', '', '# 세 수준', '', '학생 **교실**', '학생', '제도'];

describe('deckMap', () => {
  it('finds the block and the occurrence of selected text', () => {
    assert.deepStrictEqual(toSource(blocks, '세 수준', 0), { line: 2, nth: 0 });
    assert.deepStrictEqual(toSource(blocks, '학생', 3), { line: 4, nth: 0 });
    assert.deepStrictEqual(toSource(blocks, '학생', 7), { line: 4, nth: 1 });
    assert.strictEqual(toSource(blocks, '없음', 0), null);
  });
  it('goes back to the place on the slide', () => {
    assert.deepStrictEqual(toSlide(blocks, lines, 2, 2, '세 수준'), 0);
    assert.deepStrictEqual(toSlide(blocks, lines, 4, 0, '학생'), 3);
    assert.deepStrictEqual(toSlide(blocks, lines, 5, 0, '학생'), 7);
    assert.strictEqual(toSlide(blocks, lines, 20, 0, '학생'), null);
  });
  it('pairs slides by text, then title, then number', () => {
    const s = (title: string, text = title): { title: string; text: string } => ({ title, text });
    assert.deepStrictEqual(matchSlides([s('a'), s('b'), s('c', 'c old')], [s('a'), s('new'), s('b'), s('c', 'c now')]), [0, 2, 3]);
    assert.deepStrictEqual(matchSlides([s('x'), s('y')], [s('z')]), [0, -1]);
  });
});
