// @ts-check
const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const watch = process.argv.includes('--watch');
const production = process.argv.includes('--production');

/** @type {import('esbuild').BuildOptions} */
const extensionConfig = {
  entryPoints: ['src/host/extension.ts'],
  outfile: 'out/extension.js',
  bundle: true,
  sourcemap: !production,
  minify: production,
  metafile: true,
  external: ['vscode'],
  format: 'cjs',
  platform: 'node',
};

/** @type {import('esbuild').BuildOptions} */
const webviewConfig = {
  entryPoints: ['src/webview/main.ts'],
  outfile: 'out/webview/main.js',
  bundle: true,
  sourcemap: !production,
  minify: production,
  metafile: true,
  format: 'iife',
  platform: 'browser',
};

/** Word documents: PDF.js and the memo margin. @type {import('esbuild').BuildOptions} */
const wordConfig = {
  ...webviewConfig,
  entryPoints: ['src/webview/word.mts'],
  outfile: 'out/webview/word.js',
  format: 'esm',
  target: 'es2022',
};

/** HTML slides: the page around them, and the script put into them. @type {import('esbuild').BuildOptions} */
const deckConfig = {
  ...webviewConfig,
  entryPoints: ['src/webview/deck.ts', 'src/webview/deckFrame.ts'],
  outfile: undefined,
  outdir: 'out/webview',
  sourcemap: false,
};

/**
 * The bundle contains other people's code: list every package that went in, with
 * its license text. Fails when a license is missing.
 * @param {string[]} inputs
 */
function writeNotices(inputs) {
  const dirs = new Set();
  for (const f of inputs) {
    const m = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(f.replace(/\\/g, '/'));
    if (m) dirs.add(m[1]);
  }
  const seen = new Map();
  for (const dir of dirs) {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const files = fs.readdirSync(dir).filter((n) => /^(licen[sc]e|notice|copying)/i.test(n));
    if (files.length === 0) throw new Error(`No license file in ${dir}`);
    const text = files.map((n) => fs.readFileSync(path.join(dir, n), 'utf8').replace(/\r\n/g, '\n').trim()).join('\n\n');
    seen.set(`${pkg.name}@${pkg.version}`, `${pkg.name} ${pkg.version} (${pkg.license})\n\n${text}`);
  }
  const body = [...seen.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => v);
  fs.writeFileSync('ThirdPartyNotices.txt',
    `Margin Memo includes the following third-party software.\n\n${['', ...body].join(`\n\n${'='.repeat(78)}\n\n`).trimStart()}\n`);
  console.log(`[esbuild] ThirdPartyNotices.txt: ${seen.size} packages`);
}

async function main() {
  // Always copy CSS to out/webview/
  fs.mkdirSync('out/webview', { recursive: true });
  for (const css of ['styles.css', 'vscode-preview.css', 'word.css', 'deck.css']) {
    if (fs.existsSync(`src/webview/${css}`)) {
      fs.copyFileSync(`src/webview/${css}`, `out/webview/${css}`);
    }
  }

  fs.copyFileSync('node_modules/pdfjs-dist/legacy/web/pdf_viewer.css', 'out/webview/pdf_viewer.css');
  fs.copyFileSync('node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs', 'out/webview/pdf.worker.js');
  fs.mkdirSync('out/webview/images', { recursive: true });
  fs.copyFileSync('node_modules/pdfjs-dist/legacy/web/images/loading-icon.gif', 'out/webview/images/loading-icon.gif');
  // Character maps and substitutes for fonts a PDF does not carry.
  for (const d of ['cmaps', 'standard_fonts']) fs.cpSync(`node_modules/pdfjs-dist/${d}`, `out/webview/${d}`, { recursive: true });

  if (watch) {
    const [ctx1, ctx2, ctx3, ctx4] = await Promise.all([
      esbuild.context(extensionConfig),
      esbuild.context(webviewConfig),
      esbuild.context(wordConfig),
      esbuild.context(deckConfig),
    ]);
    await Promise.all([ctx1.watch(), ctx2.watch(), ctx3.watch(), ctx4.watch()]);
    console.log('[esbuild] Watching for changes...');
  } else {
    const built = await Promise.all([
      esbuild.build(extensionConfig),
      esbuild.build(webviewConfig),
      esbuild.build(wordConfig),
      esbuild.build(deckConfig),
    ]);
    if (production) writeNotices(built.flatMap((r) => Object.keys(r.metafile?.inputs ?? {})));
    console.log('[esbuild] Build complete');
  }
}

main().catch(err => {
  console.error('[esbuild] Build failed:', err);
  process.exit(1);
});
