import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

const [models, packs, destination, ids = 'man,keeper,maid,woman', earlier] = process.argv.slice(2);
const actors = {};
const data = (file) => gzipSync(readFileSync(file), { level: 2 }).toString('base64');
// A complete scene sequence already contains its actor, furniture,
// facial channels and cup tracks. Keep those intact in the comparison.
if (models === '--greeting') {
  const times = {
    approach: 0,
    turn: 1,
    lower: 2.17,
    seated: 3.8,
    reach: 4.06,
    grasp: 5.31,
    lift: 5.46,
    notice: 6.3,
    wave: 7.6,
    settle: 8.8,
    resume: 9.5,
    drink: 10.3,
    lowerCup: 11.58,
    place: 12.84,
    release: 13.22,
    lean: 14.4,
    rise: 15.03,
    stand: 16.03,
    end: 17.1,
  };
  actors.man = {
    sceneClip: true,
    body: data(packs),
    earlier: process.argv[5] ? data(process.argv[5]) : undefined,
    clips: [
      {
        stationAnchors: { seatHeightM: 0.45 },
        events: Object.entries(times).map(([name, time]) => ({ name, time })),
      },
    ],
  };
} else
  for (const id of ids.split(',')) {
    if (!existsSync(resolve(packs, id + '.motions.glb'))) continue;
    const drink = resolve(packs, id + '.drink.json');
    const props = existsSync(drink) ? JSON.parse(readFileSync(drink, 'utf8')) : undefined;
    const previous = earlier && resolve(earlier, id + '.drink.json');
    actors[id] = {
      drink: props?.clips,
      earlierDrink:
        previous && existsSync(previous) ? JSON.parse(readFileSync(previous, 'utf8')).clips : undefined,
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
