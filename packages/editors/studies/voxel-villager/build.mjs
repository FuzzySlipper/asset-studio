import { gzipSync } from 'node:zlib';
import { existsSync } from 'node:fs';
import { build } from 'esbuild';
import { writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const src = import.meta.dirname;
const data = path.resolve(src, '../../../parahuman-data');
const args = process.argv.slice(2);
const calibrate = args.includes('--calibrate');
const styles = args.includes('--styles');
const faces = styles || calibrate || args.includes('--faces');
const chaos = args.includes('--chaos');
const prefix = chaos ? 'chaos/' : faces ? 'expressions/' : args.includes('--relief') ? 'relief/' : '';
const [destination, ...inputs] = args.filter(
  (arg) => !['--faces', '--relief', '--calibrate', '--styles', '--chaos'].includes(arg),
);
const backdrop = faces ? undefined : inputs[0];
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
  const source = await bundle(styles ? 'styles/bake.ts' : prefix + 'bake.ts', 'author');
  const browser = await chromium.launch({ timeout: 120000 });
  try {
    async function run(recipe) {
      const page = await browser.newPage();
      page.setDefaultTimeout(120000);
      page.on('console', (m) => console.log(m.text()));
      page.on('pageerror', console.error);
      await page.route('http://study.local/**', async (route) => {
        const pathname = new URL(route.request().url()).pathname;
        if (pathname === '/')
          await route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' });
        else if (pathname === '/walking-gentle.glb')
          await route.fulfill({
            path: path.resolve(src, '../../../motion-data/packs/mixamo/walking-gentle.glb'),
          });
        else if (existsSync(path.join(data, pathname)))
          await route.fulfill({ path: path.join(data, pathname) });
        else await route.fulfill({ status: 404 });
      });
      await page.goto('http://study.local/');
      await page.addScriptTag({ content: source });
      const result = await page.evaluate(async (recipe) => JSON.stringify(await author.bake(recipe)), recipe);
      await page.close();
      return result;
    }
    if (chaos) {
      // Load only the actors in view. Bake in pairs to bound browser memory.
      const cast = [];
      const count = 4 * 5;
      for (let i = 0; i < count; i += 2) {
        const pair = await Promise.all([i, i + 1].filter((n) => n < count).map(run));
        for (const model of pair) cast.push(gzipSync(model).toString('base64'));
      }
      return cast;
    }
    if (styles) {
      const models = [];
      for (const variant of ['rounded', 'angular', 'faceted']) models.push(await run(variant));
      const plates = [];
      for (const id of ['oil', 'ink', 'expression', 'wash']) {
        const bytes = await readFile(path.join(src, 'styles', 'plates', id + '.webp'));
        plates.push('data:image/webp;base64,' + bytes.toString('base64'));
      }
      return JSON.stringify({ models: models.map((m) => JSON.parse(m)), plates });
    }
    if (!faces) return await run();
    const paths = inputs.length
      ? inputs
      : [null, path.join(src, 'expressions/alchemist.json'), path.join(src, 'expressions/courier.json')];
    const models = await Promise.all(
      paths.map(async (filename) => {
        if (!filename) return run();
        const recipe = JSON.parse(await readFile(filename, 'utf8'));
        return run({ ...recipe, name: recipe.name || path.basename(filename, '.json') });
      }),
    );
    return '[' + models.join(',') + ']';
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
const packed = chaos ? models : gzipSync(models).toString('base64');
const script =
  viewer + '\nstudy.show(' + JSON.stringify(packed) + ',' + JSON.stringify(image) + ',' + calibrate + ');';
await writeFile(
  destination,
  html.replace('/* viewer */', () => script),
);
