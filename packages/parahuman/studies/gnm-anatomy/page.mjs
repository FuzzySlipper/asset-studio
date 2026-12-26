import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// One editor shell, bundled either into studio-web or as a fully offline file.
export async function page(frames = [], assets = '') {
  const read = (name) => readFileSync(join(import.meta.dirname, name), 'utf8');
  const viewer = await build({
    entryPoints: [join(import.meta.dirname, 'viewer.ts')],
    write: false,
    bundle: true,
    minify: true,
  });
  return read('viewer.html')
    .replace('/* css */', () => read('style.css'))
    .replace('/* script */', () => viewer.outputFiles[0].text)
    .replace('DATA_HERE', () => JSON.stringify(frames))
    .replace('<!-- assets -->', () => assets);
}
