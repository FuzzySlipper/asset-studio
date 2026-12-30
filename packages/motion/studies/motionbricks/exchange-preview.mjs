import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

const [models, bank, destination, filter = ''] = process.argv.slice(2);
const pack = (data) => gzipSync(data, { level: 3 }).toString('base64');
const bodies = {},
  takes = {};
for (const f of readdirSync(bank).filter((f) => f.endsWith('.exchange.json') && f.includes(filter))) {
  const spec = JSON.parse(readFileSync(resolve(bank, f)));
  for (const { id } of spec.actors) bodies[id] ??= pack(readFileSync(resolve(models, id + '.glb')));
  // All tracks use the same clock. Preserve the exact floats, without
  // shipping hundreds of copies of the time array or decimal spellings.
  const clips = ['giver', 'receiver'].map((role) => {
    const { tracks } = JSON.parse(readFileSync(resolve(bank, spec.name + '.' + role + '.json')));
    return tracks.map(({ name, values }) => ({ name, data: pack(Buffer.from(Float32Array.from(values).buffer)) }));
  });
  takes[spec.name] = { spec, clips };
}
const { outputFiles } = await build({
  entryPoints: ['exchange-player.ts'],
  platform: 'browser',
  bundle: true,
  minify: true,
  write: false,
});
const source = 'const exchangeBank=' + JSON.stringify({ bodies, takes }) + ';' + outputFiles[0].text;
writeFileSync(
  destination,
  readFileSync('exchange.html', 'utf8').replace('/*STUDY*/', () => source),
);
