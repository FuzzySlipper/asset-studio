// Package actual GLBs in a single comparison that can open over file://.
// Inflate just the chosen pair, never all six levels of all four actors.
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

export const budgets = [60, 30, 15, 8, 4];

export async function comparison(dir, cast) {
  const here = import.meta.dirname;
  const viewer = await build({ entryPoints: [join(here, 'compare.ts')], bundle: true, write: false, minify: true });
  const assets = [];
  for (const { id } of cast)
    for (const k of [0, ...budgets]) {
      const name = id + (k ? '_' + k + 'k' : '') + '.glb';
      const bytes = readFileSync(join(dir, id, name));
      assets.push(
        '<script type="application/octet-stream" id="' +
          id +
          '-' +
          k +
          '">' +
          gzipSync(bytes, { level: 2 }).toString('base64') +
          '</script>',
      );
    }
  const roster = cast.map(({ id, face }) => ({ id, face }));
  const raw = readFileSync(join(here, 'compare.html'), 'utf8');
  const html = raw
    .replace(
      '<!-- data -->',
      () =>
        '<script id="roster" type="application/json">' +
        JSON.stringify({ roster, budgets }) +
        '</script>' +
        assets.join('\n'),
    )
    .replace('/* bundle */', () => viewer.outputFiles[0].text);
  const file = join(dir, 'index.html');
  writeFileSync(file, html);
  console.log(file);
}
