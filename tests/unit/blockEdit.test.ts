// tests/unit/blockEdit.test.ts
import assert from 'assert';
import { applyBlockEdits } from '../../src/core/blockEdit.js';

describe('applyBlockEdits (local patch)', () => {
  const source = '# T\n\npara one\nstill one\n\n- a\n- b\n\npara two\n';

  it('replaces only the given lines', () => {
    const out = applyBlockEdits(source, [{ start: 2, end: 4, text: 'changed' }]);
    assert.strictEqual(out, '# T\n\nchanged\n\n- a\n- b\n\npara two\n');
  });

  it('applies several edits and keeps CRLF', () => {
    const crlf = source.replace(/\n/g, '\r\n');
    const out = applyBlockEdits(crlf, [
      { start: 2, end: 4, text: 'one' },
      { start: 8, end: 9, text: 'two\nlines' },
    ]);
    assert.strictEqual(out, '# T\r\n\r\none\r\n\r\n- a\r\n- b\r\n\r\ntwo\r\nlines\r\n');
  });

  it('keeps the blank line when a range includes trailing blanks', () => {
    const out = applyBlockEdits(source, [{ start: 5, end: 8, text: '- x' }]);
    assert.strictEqual(out, '# T\n\npara one\nstill one\n\n- x\n\npara two\n');
  });

  it('inserts with blank lines around, and deletes', () => {
    const ins = applyBlockEdits(source, [{ start: 5, end: 5, text: 'new para' }]);
    assert.strictEqual(ins, '# T\n\npara one\nstill one\n\nnew para\n\n- a\n- b\n\npara two\n');
    const del = applyBlockEdits(source, [{ start: 2, end: 4, text: '' }]);
    assert.strictEqual(del, '# T\n\n\n- a\n- b\n\npara two\n');
  });

  it('rejects overlapping or out-of-range edits', () => {
    assert.throws(() => applyBlockEdits(source, [
      { start: 2, end: 6, text: 'x' }, { start: 5, end: 7, text: 'y' },
    ]));
    assert.throws(() => applyBlockEdits(source, [{ start: 2, end: 99, text: 'x' }]));
  });
});

import { rebaseBlockEdits } from '../../src/core/blockEdit.js';

describe('rebaseBlockEdits (local patch)', () => {
  const base = '# T\n\nfirst para\n\nsecond para\n\nthird para\n';

  it('moves an edit when another paragraph changed and lines shifted', () => {
    const current = '# T\n\nfirst para CHANGED\n\nnew para\n\nsecond para\n\nthird para\n';
    const moved = rebaseBlockEdits(base, current, [{ start: 6, end: 7, text: 'third EDITED' }]);
    assert.ok(moved);
    assert.strictEqual(
      applyBlockEdits(current, moved!),
      '# T\n\nfirst para CHANGED\n\nnew para\n\nsecond para\n\nthird EDITED\n',
    );
  });

  it('refuses when the edited paragraph itself changed in the file', () => {
    const current = base.replace('third para', 'third para touched');
    assert.strictEqual(rebaseBlockEdits(base, current, [{ start: 6, end: 7, text: 'x' }]), null);
  });

  it('refuses when the block is no longer unique', () => {
    const current = base + '\nthird para\n';
    assert.strictEqual(rebaseBlockEdits(base, current, [{ start: 6, end: 7, text: 'x' }]), null);
  });

  it('places an insertion by its neighbour', () => {
    const current = 'intro\n\n' + base;
    const moved = rebaseBlockEdits(base, current, [{ start: 4, end: 4, text: 'inserted' }]);
    assert.ok(moved);
    assert.ok(applyBlockEdits(current, moved!).includes('first para\n\ninserted\n\nsecond para'));
  });
});
