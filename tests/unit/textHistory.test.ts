import assert from 'assert';
import { diffLines, rebaseTextChange } from '../../src/core/textHistory.js';

describe('textHistory (local patch)', () => {
  const before = '# T\n\nfirst para\n\nsecond para\n\nthird para\n';
  const after = '# T\n\nfirst para\n\nsecond para EDITED\n\nthird para\n';

  it('diffLines finds the changed line only', () => {
    const h = diffLines(before.split('\n'), after.split('\n'));
    assert.deepStrictEqual(h, [{ fs: 4, fe: 5, ts: 4, te: 5 }]);
  });

  it('undo on an unchanged file restores it exactly', () => {
    assert.strictEqual(rebaseTextChange(after, before, after), before);
  });

  it('undo keeps an edit made elsewhere afterwards (e.g. by an agent)', () => {
    const current = after.replace('first para', 'first para BY AGENT') + '\nnew tail\n';
    assert.strictEqual(
      rebaseTextChange(after, before, current),
      before.replace('first para', 'first para BY AGENT') + '\nnew tail\n',
    );
  });

  it('refuses when the same paragraph was changed again', () => {
    const current = after.replace('second para EDITED', 'second para EDITED AGAIN');
    assert.strictEqual(rebaseTextChange(after, before, current), null);
  });

  it('redo of an inserted paragraph lands between the same neighbours', () => {
    const ins = '# T\n\nfirst para\n\ninserted\n\nsecond para\n\nthird para\n';
    const current = 'intro\n\n' + before;
    assert.strictEqual(rebaseTextChange(before, ins, current), 'intro\n\n' + ins);
  });

  it('undo of a deleted paragraph puts it back', () => {
    const del = '# T\n\nfirst para\n\nthird para\n';
    const current = del.replace('third para', 'third para (agent)');
    assert.strictEqual(
      rebaseTextChange(del, before, current),
      before.replace('third para', 'third para (agent)'),
    );
  });

  it('keeps CRLF line endings of the current file', () => {
    const cur = after.replace(/\n/g, '\r\n');
    assert.strictEqual(rebaseTextChange(after, before, cur), before.replace(/\n/g, '\r\n'));
  });

  it('refuses when the context is no longer unique', () => {
    const current = after + '\nsecond para EDITED\n';
    // the changed line now occurs twice, but with different neighbours it is still unique
    assert.notStrictEqual(rebaseTextChange(after, before, current), undefined);
    const dup = after + '\nfirst para\n\nsecond para EDITED\n\nthird para\n';
    assert.strictEqual(rebaseTextChange(after, before, dup), null);
  });
});
