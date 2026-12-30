import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

const [bank, out, id = 'standing_man_woman_accept'] = process.argv.slice(2);
const path = resolve(bank, id);
const take = JSON.parse(readFileSync(path + '.exchange.json', 'utf8'));
const glb = gzipSync(readFileSync(path + '.glb'), { level: 4 }).toString('base64');
const { outputFiles } = await build({
  entryPoints: ['live-player.ts'],
  platform: 'browser',
  bundle: true,
  write: false,
  minify: true,
});
const contents = 'const sourceRig=' + JSON.stringify({ glb, take }) + ';' + outputFiles[0].text;
writeFileSync(
  out,
  readFileSync('live.html', 'utf8').replace('/*STUDY*/', () => contents),
);
