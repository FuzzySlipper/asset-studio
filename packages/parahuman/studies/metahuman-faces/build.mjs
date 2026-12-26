import { build } from 'esbuild';
import { gzipSync, gunzipSync } from 'node:zlib';
import { existsSync, mkdirSync, writeFileSync, readFileSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sources } from './sources.mjs';

const here = import.meta.dirname;
const root = resolve(here, '../../../..');
const out = resolve(
  process.argv.slice(2).find((a) => !a.startsWith('--')) || join(root, 'workspace/metahuman-faces'),
);
const inputs = join(out, 'inputs');
const flag = (key) => process.argv.includes('--' + key);
const pack = (frame) => join(inputs, frame + '.gz');
const catalog = join(inputs, 'catalog.json');
mkdirSync(inputs, { recursive: true });

function writeFrame({ name, base, fields }, previous) {
  // Store the original positions at full precision. A wrapped or NaN
  // displacement would bake the wrong face for the same saved recipe.
  const buffers = [previous || Buffer.from(base.buffer)];
  for (const [key, d] of Object.entries(fields)) {
    if (!d.every((v) => Math.abs(v) < 3.2767)) throw Error(name + ' invalid response ' + key);
    buffers.push(Buffer.from(Int16Array.from(d, (v) => Math.round(v * 10000)).buffer));
  }
  const path = pack(name);
  writeFileSync(path + '.next', gzipSync(Buffer.concat(buffers)));
  renameSync(path + '.next', path);
}

async function prepare() {
  const src = sources();
  const lastMesh = src.meshes.at(-1);
  const restLength = 12 * (lastMesh.offset + lastMesh.count);
  const fieldLength = 6 * (src.meshes[0].offset + src.meshes[0].count);
  // Migrate a prepared lower-face study without recalculating the six
  // structural and six cheek fields. A resumed run may contain both sizes.
  const previous = flag('reuse') && existsSync(catalog) ? JSON.parse(readFileSync(catalog)) : null;
  const cachedSize = (name) => {
    if (!previous || !existsSync(pack(name))) return 0;
    const bytes = readFileSync(pack(name));
    return bytes.readUInt32LE(bytes.length - 4);
  };
  const cached = new Map(src.names.map((n) => [n, cachedSize(n)]));
  const upgrade = src.names.filter((n) => cached.get(n) === restLength + fieldLength * 12);
  const needsBake = (name) => cached.get(name) !== restLength + fieldLength * 18 && !upgrade.includes(name);
  const names = src.names.filter(needsBake);
  const toLight = src.names.filter((name) => needsBake(name) || !existsSync(pack(name + '.light')));
  if (toLight.length || upgrade.length) {
    const outfile = join(inputs, 'bake.mjs');
    await build({
      entryPoints: [join(here, 'bake.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile,
      plugins: [
        {
          name: 'native-solver',
          setup(ctx) {
            ctx.onResolve({ filter: /^nedo-web-sim$/ }, () => ({
              path: import.meta.resolve('nedo-web-sim'),
              external: true,
            }));
          },
        },
      ],
    });
    const { bake, lighting } = await import(pathToFileURL(outfile));
    if (names.length || upgrade.length) {
      const { create, globals } = await import('webgpu');
      Object.assign(globalThis, globals);
      const gpu = create([]);
      for (const [batch, partial] of [
        [upgrade, true],
        [names, false],
      ])
        if (batch.length)
          await bake(
            gpu,
            src,
            batch,
            (frame) => {
              const old = partial ? gunzipSync(readFileSync(pack(frame.name))) : undefined;
              writeFrame(frame, old);
              console.log('Baked', frame.name);
              writeFileSync(
                catalog,
                JSON.stringify({
                  names: src.names,
                  fields: [...(partial ? previous.fields.slice(0, 12) : []), ...Object.keys(frame.fields)],
                  markers: src.markers,
                  fixed: src.fixed,
                }),
              );
            },
            partial,
          );
    }
    const last = src.meshes.at(-1);
    for (const name of toLight) {
      const bytes = gunzipSync(readFileSync(pack(name)));
      const base = new Float32Array(bytes.buffer, bytes.byteOffset, 3 * (last.offset + last.count));
      writeFileSync(pack(name + '.light'), gzipSync(lighting(src.meshes[0], base)));
    }
  }
  writeFileSync(
    pack('topology'),
    gzipSync(JSON.stringify(src.meshes, (_, v) => (ArrayBuffer.isView(v) ? Array.from(v) : v))),
  );
}

async function page() {
  const data = JSON.parse(readFileSync(catalog));
  // An old or interrupted bake lacks the eye registration or the NeDO
  // fields. Don't replace a working viewer with mismatched frame data.
  if (!data.fields.includes('underEyeFall') || !JSON.parse(gunzipSync(readFileSync(pack('topology'))))[0].anatomy)
    throw Error('Run the face study build with --reuse to prepare the upper face before repacking.');
  const text = (name) => readFileSync(join(here, name), 'utf8');
  const script = await build({ entryPoints: [join(here, 'viewer.ts')], minify: true, bundle: true, write: false });
  const blocks = ['topology', ...data.names, ...data.names.map((n) => n + '.light')]
    .map(
      (name) =>
        '<script type="application/octet-stream" id="face-' +
        name +
        '">' +
        readFileSync(pack(name), 'base64') +
        '</script>',
    )
    .join('\n');
  return text('viewer.html')
    .replace('/* style */', () => text('style.css'))
    .replace('<!-- data -->', () => blocks)
    .replace('/* catalog */', () => JSON.stringify(data))
    .replace('/* script */', () => script.outputFiles[0].text);
}

if (!flag('viewer-only')) await prepare();
if (!flag('solve-only')) {
  const html = await page();
  const path = join(out, 'index.html');
  writeFileSync(path, html);
  console.log(path);
  if (flag('install')) {
    const dest = join(root, 'packages/parahuman-data/.bodies/face-study.html');
    mkdirSync(resolve(dest, '..'), { recursive: true });
    writeFileSync(dest + '.next', html);
    renameSync(dest + '.next', dest);
    console.log(dest);
  }
}
