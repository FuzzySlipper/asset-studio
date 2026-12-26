// Package actual GLBs in a single comparison that can open over file://.
// Inflate just the chosen pair, never all six levels of all four actors.
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

export const budgets = [60, 30, 15, 8, 4];

export async function comparison(dir, cast, profiles, outfits = false) {
  const here = import.meta.dirname;
  const viewer = await build({ entryPoints: [join(here, 'compare.ts')], bundle: true, write: false, minify: true });
  const assets = [];
  const detail = profiles ? [15, 30] : [0];
  const variants = outfits ? ['training'] : (profiles ?? budgets.map((k) => k + 'k'));
  for (const { id } of cast)
    for (const k of detail)
      for (const variant of ['', ...variants]) {
        const name = id + (k ? '_' + k + 'k' : '') + (variant ? '_' + variant : '') + '.glb';
        const bytes = readFileSync(join(dir, id, name));
        assets.push(
          '<script type="application/octet-stream" id="' +
            name +
            '">' +
            gzipSync(bytes, { level: 2 }).toString('base64') +
            '</script>',
        );
      }
  const roster = cast.map(({ id, face }) => ({ id, face }));
  const raw = readFileSync(join(here, 'compare.html'), 'utf8');
  const page = (blocks) =>
    raw
      .replace(
        '<!-- data -->',
        () =>
          '<script id="roster" type="application/json">' +
          JSON.stringify({ roster, variants, detail, outfits }) +
          '</script>' +
          blocks.join('\n'),
      )
      .replace('/* bundle */', () => viewer.outputFiles[0].text);
  const file = join(dir, 'index.html');
  writeFileSync(join(dir, 'hosted.html'), page([]));
  writeFileSync(file, page(assets));
  console.log(file);
}
