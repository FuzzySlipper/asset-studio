import { gzipSync } from 'node:zlib';
import { existsSync } from 'node:fs';
import { build } from 'esbuild';
import { writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const src = import.meta.dirname;
const data = path.resolve(src, '../../../parahuman-data');
const args = process.argv.slice(2);
const prefix = args.includes('--relief') ? 'relief/' : '';
const [destination, backdrop] = args.filter((arg) => arg !== '--relief');
async function bundle(entry, name) {
  const result = await build({
    entryPoints: [path.join(src, entry)],
    bundle: true,
    format: 'iife',
    globalName: name,
    write: false,
    minify: true,
  });
  return result.outputFiles[0].text;
}

// Route the editor's normal catalog requests to the checkout without running a server.
async function sample() {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
  const source = await bundle(prefix + 'bake.ts', 'author');
  const browser = await chromium.launch({ timeout: 120000 });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(120000);
    page.on('console', (m) => console.log(m.text()));
    page.on('pageerror', console.error);
    await page.route('http://study.local/**', async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/')
        await route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' });
      else if (pathname === '/walking-gentle.glb')
        await route.fulfill({ path: path.resolve(src, '../../../motion-data/packs/mixamo/walking-gentle.glb') });
      else if (existsSync(path.join(data, pathname))) await route.fulfill({ path: path.join(data, pathname) });
      else await route.fulfill({ status: 404 });
    });
    await page.goto('http://study.local/');
    await page.addScriptTag({ content: source });
    return await page.evaluate(async () => JSON.stringify(await author.bake()));
  } finally {
    await browser.close();
  }
}
const models = await sample();
const image = backdrop ? 'data:image/png;base64,' + (await readFile(backdrop, 'base64')) : '';
const css = await readFile(path.join(src, 'study.css'), 'utf8');
const html = (await readFile(path.join(src, prefix + 'viewer.html'), 'utf8')).replace(
  '/* study styles */',
  () => css,
);
const viewer = await bundle(prefix + 'viewer.ts', 'study');
const packed = gzipSync(models).toString('base64');
const script = viewer + '\nstudy.show(' + JSON.stringify(packed) + ',' + JSON.stringify(image) + ');';
await writeFile(
  destination,
  html.replace('/* viewer */', () => script),
);
