import assert from 'assert';
import {
  wordChunks, reviewHunks, acceptChunk, declineChunk, carryUserChange, mdKey, chunkKey, findChunk,
} from '../../src/core/review.js';

describe('review (local patch)', () => {
  it('wordChunks reports only the changed words', () => {
    const c = wordChunks('설명은 사례를 이론에 포섭한다.', '설명은 사례를 이론과 접합한다.');
    assert.strictEqual(c.length, 1);
    assert.strictEqual(c[0].del, '이론에 포섭한다.');
    assert.strictEqual(c[0].ins, '이론과 접합한다.');
  });

  it('separate changes stay separate', () => {
    const c = wordChunks('가 나 다 라 마 바', '가 X 다 라 마 Y');
    assert.deepStrictEqual(c.map((x) => [x.del, x.ins]), [['나', 'X'], ['바', 'Y']]);
  });

  it('accepting every chunk turns base into the file', () => {
    const base = '# T\n\n하나 둘 셋.\n\n넷 다섯.\n';
    const cur = '# T\n\n하나 둘둘 셋.\n\n새 문단.\n\n넷 다섯.\n';
    let b = base;
    for (;;) {
      const hs = reviewHunks(b, cur);
      if (hs.length === 0) break;
      b = acceptChunk(b, hs[0], hs[0].chunks[0]);
    }
    assert.strictEqual(b, cur);
  });

  it('declining every chunk turns the file into base', () => {
    const base = '# T\n\n하나 둘 셋.\n\n넷 다섯.\n';
    const cur = '# T\n\n하나 셋 그리고.\n\n넷.\n';
    let f = cur;
    for (;;) {
      const hs = reviewHunks(base, f);
      if (hs.length === 0) break;
      const h = hs[hs.length - 1];
      f = declineChunk(f, h, h.chunks[h.chunks.length - 1]);
    }
    assert.strictEqual(f, base);
  });

  it('a deleted paragraph can be declined back', () => {
    const base = 'a\n\nb 문단\n\nc\n';
    const cur = 'a\n\nc\n';
    const hs = reviewHunks(base, cur);
    assert.strictEqual(hs.length, 1);
    assert.strictEqual(declineChunk(cur, hs[0], hs[0].chunks[0]), base);
  });

  it('findChunk matches by key', () => {
    const hs = reviewHunks('x 가 y\n', 'x 나 y\n');
    const k = chunkKey(hs[0], hs[0].chunks[0]);
    assert.ok(findChunk(reviewHunks('x 가 y\n', 'x 나 y\n'), k));
  });

  it('carryUserChange keeps the user edit out of the review', () => {
    const base = 'p1\n\np2\n\np3\n';
    const before = 'p1 agent\n\np2\n\np3\n';
    const after = 'p1 agent\n\np2\n\np3 user\n';
    const nb = carryUserChange(base, before, after);
    assert.strictEqual(nb, 'p1\n\np2\n\np3 user\n');
    assert.deepStrictEqual(reviewHunks(nb, after).map((h) => h.chunks[0].ins.trim()), ['agent']);
  });

  it('editing over an agent change accepts it', () => {
    const base = 'p1\n\np2\n';
    const before = 'p1 agent\n\np2\n';
    const after = 'p1 agent user\n\np2\n';
    assert.strictEqual(carryUserChange(base, before, after), after);
  });

  it('mdKey drops markup and spaces', () => {
    assert.strictEqual(mdKey('## 가. **이론** [링크](http://x) `코드`'), '가.이론링크코드');
  });
});
