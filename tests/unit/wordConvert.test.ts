import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { noteLayout } from '../../src/host/wordConvert.js';

describe('stored layouts', () => {
  it('keeps the three latest of a file and leaves those of others', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-laid-'));
    const key = (n: number): string => String(n).repeat(40);
    const lay = (file: string, n: number): void => { fs.writeFileSync(path.join(dir, `${key(n)}.pdf`), ''); noteLayout(dir, file, key(n)); };
    lay('b.hwpx', 9);
    for (const n of [1, 2, 3, 4]) lay('a.docx', n);
    noteLayout(dir, 'a.docx', key(2));
    lay('a.docx', 5);
    assert.deepStrictEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.pdf')).map((f) => f[0]).sort(), ['2', '4', '5', '9']);
    fs.rmSync(dir, { recursive: true });
  });
});
