import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

const [models, packs, destination, ids = 'man,keeper,maid,woman', earlier] = process.argv.slice(2);
const actors = {};
const data = (file) => gzipSync(readFileSync(file), { level: 2 }).toString('base64');
for (const id of ids.split(',')) {
  if (!existsSync(resolve(packs, id + '.motions.glb'))) continue;
  const drink = resolve(packs, id + '.drink.json');
  const props = existsSync(drink) ? JSON.parse(readFileSync(drink, 'utf8')) : undefined;
  const previous = earlier && resolve(earlier, id + '.drink.json');
  actors[id] = {
    drink: props?.clips,
    earlierDrink: previous && existsSync(previous) ? JSON.parse(readFileSync(previous, 'utf8')).clips : undefined,
    station: props?.station,
    body: data(resolve(models, id + '.glb')),
    pack: data(resolve(packs, id + '.motions.glb')),
    earlier: earlier ? data(resolve(earlier, id + '.motions.glb')) : undefined,
    clips: JSON.parse(readFileSync(resolve(packs, id + '.motions.marks.json'))).clips,
  };
}
const { outputFiles } = await build({
  entryPoints: ['player.ts'],
  bundle: true,
  write: false,
  minify: true,
  platform: 'browser',
});
const script = 'const actors=' + JSON.stringify(actors) + ';' + outputFiles[0].text;
writeFileSync(
  destination,
  readFileSync('player.html', 'utf8').replace('/*STUDY*/', () => script),
);
