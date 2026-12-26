import * as assert from 'assert';
import { markMargins, paragraphs, wordsOf, type PlacedRun } from '../../src/core/paragraphs.js';

const line = (str: string, y: number, w = 400, x = 50, h = 10): PlacedRun => ({ str, eol: true, artifact: false, x, y, w, h });
const all = (pages: PlacedRun[][]) => paragraphs(pages, 0, pages.length - 1, (p, r) => pages[p][r].str);

describe('paragraphs', () => {
  it('joins the lines of a paragraph and keeps paragraphs apart', () => {
    assert.strictEqual(all([[line('학교는 사회의 구조를 반영', 700), line('한다.', 684, 30), line('둘째 문단이 시작되어 길게 이어지는', 668), line('문장이다.', 652, 60)]]),
      '학교는 사회의 구조를 반영한다.\n둘째 문단이 시작되어 길게 이어지는문장이다.');
  });
  it('sees headings, gaps, list items and first-line indents', () => {
    assert.strictEqual(all([[line('제목', 720, 400, 50, 15), line('본문 하나', 690), line('본문 둘 ', 674), line('떨어진 문단', 640), line('1. 항목', 624)]]), '제목\n본문 하나본문 둘\n떨어진 문단\n1. 항목');
    assert.strictEqual(all([[line('aaa', 700), line('bbb', 684), line('ccc', 668, 385, 65), line('ddd', 652)]]), 'aaa bbb\nccc ddd');
  });
  it('goes on over a page break and takes only what is selected', () => {
    const pages = [[line('앞 쪽의 마지막 ', 700), line('줄은 이어', 684), { ...line('- 1 -', 20), artifact: true }], [line('진다.', 700, 30), line('다음', 684)]];
    assert.strictEqual(all(pages), '앞 쪽의 마지막 줄은 이어진다.\n다음');
    assert.strictEqual(paragraphs(pages, 0, 1, (p, r) => (p === 0 && r === 0 ? '' : p === 1 && r === 1 ? '' : pages[p][r].str)), '줄은 이어진다.');
  });
  it('keeps list items whole and the spaces at line ends', () => {
    const p = [[line('· 내용: 자신의 관', 700, 400, 50), line('점을 쓴다. 가산점을', 684, 385, 65), line('받을 수 있다.', 668, 60, 65), line('· 분량', 652)]];
    assert.strictEqual(paragraphs(p, 0, 0, (a, r) => p[a][r].str, (_, r) => r === 1), '· 내용: 자신의 관점을 쓴다. 가산점을 받을 수 있다.\n· 분량');
  });
  it('finds headers and page numbers by their repetition', () => {
    const pages = [1, 2, 3].map((n) => [line('머리글', 800), line('본문', 700), line(`- ${n} -`, 38)]);
    markMargins(pages, [842, 842, 842]);
    assert.deepStrictEqual(pages.map((p) => p.map((r) => r.artifact)), [1, 2, 3].map(() => [true, false, true]));
  });
  it('decides by the words used elsewhere when the file does not tell', () => {
    const words = wordsOf([[line('가 상황에 따라 교실에서 구분하고 나', 700)]]);
    const two = (a: string, b: string) => paragraphs([[line(a, 700), line(b, 684)]], 0, 0, (_, r) => [a, b][r], undefined, words);
    assert.strictEqual(two('두 질문을 구분하고 상황에', '따라 옮긴다'), '두 질문을 구분하고 상황에 따라 옮긴다');
    assert.strictEqual(two('학생은 교실에', '서 배운다'), '학생은 교실에서 배운다');
    assert.strictEqual(two('요구하며,', '정하지 못한'), '요구하며, 정하지 못한');
  });
  it('does not take the end of a sentence for a list letter', () => {
    assert.strictEqual(all([[line('규칙은 조금씩 바뀐', 700), line('다. 밀스도 그렇게', 684)]]), '규칙은 조금씩 바뀐다. 밀스도 그렇게');
    assert.strictEqual(all([[line('앞 문장이다.', 700), line('다. 셋째 항목', 684)]]), '앞 문장이다.\n다. 셋째 항목');
  });
});
