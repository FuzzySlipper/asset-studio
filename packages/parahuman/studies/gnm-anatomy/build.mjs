// Run from any directory. Keep generated identities and the offline study outside source control.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { existsSync, renameSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const here = import.meta.dirname;
const root = resolve(here, '../../../..');
const gnm = process.argv.includes('--gnm');
const out = resolve(
  process.argv.slice(2).find((arg) => !arg.startsWith('--')) ||
    join(root, gnm ? 'workspace/gnm-anatomy' : 'workspace/metahuman-anatomy'),
);
const inputs = join(out, 'inputs');
mkdirSync(inputs, { recursive: true });

const read = (file) => readFileSync(join(here, file), 'utf8');
function gnmFrames() {
  // GNM Body v4.0 identity order. Paired parent-to-child scale deltas are independent
  // of body_000.., the fixed-skeleton residuals. All three go through the stock binder.
  const frames = {
    Lean: { spine: 0, shoulder: 0, arm: 0, elbow: 0, hand: 0, body: [-0.9, -1.85, 0, 0, -0.2] },
    Broad: {
      spine: -0.035,
      shoulder: 0.055,
      arm: 0.13,
      elbow: -0.035,
      hand: -0.03,
      body: [0.5, -2.1, 0.3, 0.4, -0.25],
    },
    Long: {
      spine: 0.035,
      shoulder: -0.025,
      arm: -0.045,
      elbow: 0.12,
      hand: 0.07,
      body: [-0.45, -1.45, 0.5, -0.6, 0.4],
    },
  };
  for (const [name, f] of Object.entries(frames)) {
    const gnmIdentity = Array(352).fill(0);
    gnmIdentity.fill(f.spine, 0, 3);
    for (const side of [5, 29]) gnmIdentity.splice(side, 4, f.shoulder, f.arm, f.elbow, f.hand);
    gnmIdentity.splice(61, f.body.length, ...f.body);
    const file = join(inputs, name + '.json'),
      pack = join(inputs, name + '.aspack');
    const spec = JSON.stringify({ gnmIdentity });
    if (existsSync(pack) && existsSync(file) && readFileSync(file, 'utf8') === spec) continue;
    const pending = join(inputs, name + '.next.json');
    writeFileSync(pending, spec);
    execFileSync(
      process.env.GNM_PYTHON || join(root, 'workers/py/gnm_fit/.venv/bin/python'),
      [resolve(here, '../../scripts/pack-gnm-body.py'), '--identity-json', pending, '--out', pack],
      { stdio: 'inherit', env: { ...process.env, OPENBLAS_NUM_THREADS: '1' } },
    );
    renameSync(pending, file);
  }
  return Object.keys(frames);
}

function metaHumanFrames() {
  const frames = [];
  for (const sex of ['m', 'f'])
    for (const height of ['med', 'srt', 'tal'])
      for (const build of ['nrw', 'unw', 'ovw']) {
        frames.push([sex, height, build].join('_'));
      }
  for (const id of frames) {
    const folder = join(inputs, id);
    if (
      process.argv.includes('--reuse') &&
      ['metahuman', 'metahuman-high'].every((name) => existsSync(join(folder, name + '.aspack')))
    )
      continue;
    execFileSync(
      process.execPath,
      [
        resolve(here, '../../scripts/extract-metahuman-dna.mjs'),
        '--archetype',
        id,
        '--out-dir',
        folder,
        ...(process.env.METAHUMAN_FIXED_DIR ? ['--fixed-dir', process.env.METAHUMAN_FIXED_DIR] : []),
      ],
      { stdio: 'inherit' },
    );
  }
  return frames;
}

const viewerOnly = process.argv.includes('--viewer-only');
if (!viewerOnly && !process.argv.includes('--library-only')) {
  const frames = gnm ? gnmFrames() : metaHumanFrames();
  const atlas = 'human-muscle-rig-male-1.1.1.zip';
  const source = join(inputs, atlas);
  if (!existsSync(source)) {
    const response = await fetch('https://github.com/robin38n/human-muscle-rig/releases/download/v1.1.1/' + atlas);
    if (!response.ok) throw Error('Cannot build muscle fields without the anatomy atlas (' + response.status + ').');
    writeFileSync(source, new Uint8Array(await response.arrayBuffer()));
  }
  const file = join(inputs, 'solve.mjs');
  await build({
    entryPoints: [join(here, 'bake.ts')],
    outfile: file,
    bundle: true,
    platform: 'node',
    format: 'esm',
    plugins: [
      {
        name: 'native-weights',
        setup(ctx) {
          ctx.onResolve({ filter: /^nedo-web-sim$/ }, () => ({
            path: import.meta.resolve('nedo-web-sim'),
            external: true,
          }));
        },
      },
    ],
  });
  const { bake } = await import(pathToFileURL(file));
  const { create, globals } = await import('webgpu');
  Object.assign(globalThis, globals);
  // Retain the Dawn entry point while the device is alive.
  const gpu = create([]);
  await bake(gpu, inputs, frames, new Uint8Array(readFileSync(source)), gnm, process.argv.includes('--reuse'));
  writeFileSync(join(out, 'frames.json'), JSON.stringify(frames));
}
const frames = JSON.parse(readFileSync(join(out, 'frames.json'), 'utf8'));
if (!viewerOnly) {
  const outfile = join(inputs, 'library.mjs');
  await build({ entryPoints: [join(here, 'library.ts')], outfile, bundle: true, platform: 'node', format: 'esm' });
  const { library } = await import(pathToFileURL(outfile));
  await library(out, frames);
  // Local script chunks work even on file:// and let us decode one rig at a
  // time. Unlike a single giant JSON object the rest stays off the JS heap.
  const chunks = join(out, 'frames');
  mkdirSync(chunks, { recursive: true });
  for (const id of frames) {
    const data = ['primary', 'physique'].map((kind) =>
      readFileSync(join(inputs, id + '.' + kind + '.gz')).toString('base64'),
    );
    writeFileSync(
      join(chunks, id + '.js'),
      'window.anatomyPacket(' + JSON.stringify(id) + ',' + JSON.stringify(data) + ');',
    );
  }
}
const viewer = await build({ entryPoints: [join(here, 'viewer.ts')], write: false, bundle: true, minify: true });
const html = read('viewer.html')
  .replace('/* css */', () => read('style.css'))
  .replace('/* script */', () => viewer.outputFiles[0].text)
  .replace('DATA_HERE', () => JSON.stringify(frames));
writeFileSync(join(out, 'index.html'), html);
console.log(join(out, 'index.html'));
