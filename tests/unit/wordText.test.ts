import * as assert from 'assert';
import { WordText, type TextRun } from '../../src/core/wordText.js';

const run = (str: string, eol = false, artifact = false): TextRun => ({ str, eol, artifact });
const A = new WordText([
  [run('머리글', true, true), run('교육은 사회의 구조를 반영', true), run('한다. 학교는 선발', true), run('- 1 -', true, true)],
  [run('머리글', true, true), run('기능을 맡는다. The school', true), run('selects students.', true)],
]);

describe('WordText', () => {
  it('leaves out headers and joins text over lines and pages', () => {
    const from = A.key.indexOf('선발기능');
    assert.ok(from >= 0);
    assert.strictEqual(A.text(from, from + 4), '선발기능');
    const en = A.key.indexOf('Theschool');
    assert.strictEqual(A.text(en, en + 'Theschoolselects'.length), 'The school selects');
    assert.strictEqual(A.at(0, 0, 0), -1);
  });
  it('follows a passage when lines and pages break elsewhere', () => {
    const from = A.key.indexOf('학교는선발');
    const anchor = A.anchor(from, from + 5);
    const b = new WordText([[run('새 문단이 들어갔다.', true), run('교육은 사회의', true), run('구조를 반영한다. 학교는', true)], [run('선발 기능을 맡는다.', true)]]);
    const f = b.find(anchor);
    assert.ok(f?.exact);
    assert.strictEqual(b.key.slice(f.from, f.to), '학교는선발');
    assert.deepStrictEqual(b.runs(f.from, f.to).map((r) => r.page), [0, 1]);
  });
  it('says so when the passage was rewritten or is gone', () => {
    const from = A.key.indexOf('학교는선발');
    const anchor = A.anchor(from, from + 5);
    const near = new WordText([[run('교육은 사회의 구조를 반영한다. 배움터가 고르는 기능을 맡는다.', true)]]).find(anchor);
    assert.ok(near && !near.exact);
    assert.strictEqual(new WordText([[run('전혀 다른 글이다.', true)]]).find(anchor), null);
  });
});
