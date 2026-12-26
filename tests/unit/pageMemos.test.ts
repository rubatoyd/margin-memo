import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { decodeHtml, framePage, inlineLocal, isMarpHtml, usesNetwork } from '../../src/core/htmlPage.js';
import { pageAnchor, pagePlace } from '../../src/core/pageMemos.js';

const s = (text: string): { title: string; text: string } => ({ title: '', text });

describe('pageMemos', () => {
  const page = [s('가나학생다라'), s('마바학생사아학생자차')];
  it('keeps the chosen one of repeated words', () => {
    const a = pageAnchor(page, 1, '학 생', 7);
    assert.ok(a);
    assert.deepStrictEqual(pagePlace(page, a), { slide: 1, at: 6 });
    assert.strictEqual(pageAnchor(page, 0, '마바', 0), null);
  });
  it('follows its surroundings when the page changes', () => {
    const a = pageAnchor(page, 1, '학생', 6)!;
    assert.deepStrictEqual(pagePlace([s('새화면학생'), ...page], a), { slide: 2, at: 6 });
    assert.strictEqual(pagePlace([s('없음')], a), null);
  });
  it('does not join the end of a slide to the next', () => {
    const a = pageAnchor([s('라마')], 0, '라마', 0)!;
    assert.strictEqual(pagePlace([s('가라'), s('마바')], a), null);
  });
});

describe('htmlPage', () => {
  it('reads the encoding the page names', () => {
    const korean = Buffer.concat([Buffer.from('<meta charset="euc-kr"><p>'), Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]), Buffer.from('</p>')]);
    assert.ok(decodeHtml(korean).includes('<p>한글</p>'));
    assert.ok(decodeHtml(Buffer.from('<p>한글</p>')).includes('한글'));
  });
  it('puts the scripts in and takes policies out', () => {
    const out = framePage('<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"><title>t</title></head><body>x</body></html>', 'A', 'B');
    assert.strictEqual(out, '<!doctype html><html><head>A<title>t</title></head><body>xB</body></html>');
    assert.strictEqual(framePage('<p>x', 'A', 'B'), 'A<p>xB');
    assert.strictEqual(framePage('<!doctype html><header>x</header>', 'A', 'B'), '<!doctype html>A<header>x</header>B');
    assert.strictEqual(framePage('<svg data-marpit-svg="">', 'A', 'B'), undefined);
    assert.ok(!isMarpHtml('<p>data-marpit-svg</p>'));
  });
  it('brings in the files beside the page and nothing else', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-html-'));
    fs.mkdirSync(path.join(dir, 'a b'));
    fs.writeFileSync(path.join(dir, 'a b', 'p.png'), 'PNG');
    fs.writeFileSync(path.join(dir, 'a b', 's.css'), 'b{background:url(p.png)}');
    fs.writeFileSync(path.join(dir, 'x.js'), 'let a="</script>"');
    fs.writeFileSync(path.join(dir, 'secret.txt'), 'no');
    const out = await inlineLocal('<link rel="stylesheet" href="a%20b/s.css"><img alt="q" src="a b/p.png?v=1"><script src="x.js"></script><img src="secret.txt"><img src="https://e.com/p.png"><div style="background:url(\'a b/p.png\')">', dir);
    const png = `data:image/png;base64,${Buffer.from('PNG').toString('base64')}`;
    assert.strictEqual(out, `<style>b{background:url("${png}")}</style><img alt="q" src="${png}"><script>let a="<\\/script>"</script><img src="secret.txt"><img src="https://e.com/p.png"><div style="background:url('${png}')">`);
    assert.ok(usesNetwork(out));
    assert.ok(!usesNetwork('<a href="https://e.com">x</a>'));
    fs.rmSync(dir, { recursive: true });
  });
});
