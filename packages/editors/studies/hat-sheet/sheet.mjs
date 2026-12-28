// Pictures of made hats on dressed figures, a row of four for each. No server needed. See docs/parahuman/hats.md.
//   node packages/editors/studies/hat-sheet/sheet.mjs --hats bowler,slouch --basis gnm --hair short --paint
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '../../../..');
const { values: opt } = parseArgs({
  options: {
    hats: { type: 'string', default: '' }, // all of them
    basis: { type: 'string', default: 'gnm' },
    hair: { type: 'string', default: 'short' },
    gender: { type: 'string', default: '1' },
    quality: { type: 'string', default: 'medium' },
    paint: { type: 'boolean', default: false },
    // Any other setting, as JSON: --params '{"outfit.hatCrown":0.5}'
    params: { type: 'string', default: '{}' },
    // Turn, distance, how far down the camera looks and height over the eyes, for each picture.
    views: { type: 'string', default: '[[30,1.25,0.08,0.05],[90,1.25,0.08,0.05],[180,1.25,0.2,0.05],[-35,1.25,0.55,0.05]]' },
    out: { type: 'string', default: path.join(root, 'workspace/hat-sheet/sheet.png') },
  },
});
const packs = process.env.PARAHUMAN_PACK_DIR || path.join(root, 'packages/parahuman-data/packs');
const list = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
const rowsFor = (names) => list(opt.basis).flatMap((basis) => list(opt.hair).flatMap((hair) => names.map((hat) => ({
  label: `${hat}, ${hair}, ${basis}, ${opt.quality}`, quality: opt.quality, paint: opt.paint,
  params: { 'frame.basis': basis, 'body.gender': Number(opt.gender), 'style.hairStyle': hair, 'outfit.hat': hat, ...JSON.parse(opt.params) },
}))));

const { outputFiles } = await build({
  entryPoints: [path.join(import.meta.dirname, 'sheet.ts')], bundle: true, write: false, format: 'iife', globalName: 'hats', external: ['node:*'], logLevel: 'error',
  // The sources, so that a change shows without a build.
  alias: Object.fromEntries(['', '/paint', '/cloth', '/relief', '/orbit', '/skin'].reverse().map((part) => [`@asset-studio/parahuman${part}`, path.join(root, `packages/parahuman/src${part}/index.ts`)])),
});
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=vulkan', '--enable-features=Vulkan', '--disable-vulkan-surface', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(120_000);
  page.on('pageerror', (e) => console.error(String(e)));
  await page.route('http://localhost/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (!pathname.startsWith('/packs/')) return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
    const body = await readFile(path.join(packs, path.normalize(pathname.slice('/packs/'.length)))).catch(() => null);
    return route.fulfill(body ? { body, contentType: 'application/octet-stream' } : { status: 404 });
  });
  await page.goto('http://localhost/');
  await page.addScriptTag({ content: outputFiles[0].text });
  for (const basis of list(opt.basis)) await page.evaluate((b) => hats.load(b), basis);
  const made = [];
  for (const row of rowsFor(opt.hats ? list(opt.hats) : await page.evaluate(() => [...hats.HATS]))) {
    const { png, tris } = await page.evaluate(([r, v]) => hats.draw(r, v), [row, JSON.parse(opt.views)]);
    made.push(png);
    console.log(`${row.label}: ${tris.reduce((a, b) => a + b, 0)} triangles (felt, ribbon, lining: ${tris.join(', ')})`);
  }
  await mkdir(path.dirname(path.resolve(opt.out)), { recursive: true });
  await writeFile(opt.out, Buffer.from(await page.evaluate((p) => hats.stack(p), made), 'base64'));
  console.log(path.resolve(opt.out));
} finally {
  await browser.close();
}
