import { build } from 'esbuild';
import { gzipSync, gunzipSync } from 'node:zlib';
import { existsSync, mkdirSync, writeFileSync, readFileSync, renameSync, copyFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sources, maps, bodyMaps, dentalMap, speechModel } from './sources.mjs';

const here = import.meta.dirname;
const root = resolve(here, '../../../..');
const out = resolve(
  process.argv.slice(2).find((a) => !a.startsWith('--')) || join(root, 'workspace/metahuman-faces'),
);
const inputs = join(out, 'inputs');
const flag = (key) => process.argv.includes('--' + key);
const pack = (frame) => join(inputs, frame + '.gz');
const catalog = join(inputs, 'catalog.json');
const bodies = join(root, 'packages/parahuman-data/.bodies');
const skinDir = join(inputs, 'skin');
const frames = JSON.parse(readFileSync(join(root, 'packages/parahuman-data/sources/bodies.json'), 'utf8')).frames;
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
  const templateFile = join(inputs, 'game-template.mjs');
  await build({
    entryPoints: [join(here, 'game-template.ts')],
    platform: 'node',
    format: 'esm',
    bundle: true,
    outfile: templateFile,
  });
  const { gameTemplate } = await import(pathToFileURL(templateFile));
  writeFileSync(
    join(inputs, 'game-rigs.json'),
    JSON.stringify(await gameTemplate(join(root, 'packages/parahuman-data/packs'))),
  );
  const model = speechModel();
  if (model) writeFileSync(join(inputs, 'speech-v4.onnx'), model);
  else console.warn('No local StreamingADA v4 model. The authored performance remains available.');
  writeFileSync(pack('motion'), gzipSync(JSON.stringify(src.motion)));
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
  const jaw = src.names.filter((n) => cached.get(n) === restLength + fieldLength * 18);
  const needsBake = (name) =>
    cached.get(name) !== restLength + fieldLength * 24 && !upgrade.includes(name) && !jaw.includes(name);
  const names = src.names.filter(needsBake);
  const toLight = src.names.filter((name) => needsBake(name) || !existsSync(pack(name + '.light')));
  if (toLight.length || upgrade.length || jaw.length) {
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
    if (names.length || upgrade.length || jaw.length) {
      const { create, globals } = await import('webgpu');
      Object.assign(globalThis, globals);
      const gpu = create([]);
      for (const [batch, partial] of [
        [jaw, 18],
        [upgrade, 12],
        [names, 0],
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
                  fields: [...(partial ? previous.fields.slice(0, partial) : []), ...Object.keys(frame.fields)],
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
  const atlasFile = join(inputs, 'atlas.mjs');
  await build({
    entryPoints: [join(here, 'atlas.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: atlasFile,
  });
  const { prepareAtlas, dentalTexture } = await import(pathToFileURL(atlasFile));
  mkdirSync(skinDir, { recursive: true });
  const dental = join(skinDir, 'dental.jpg');
  if (!flag('reuse') || !existsSync(dental)) writeFileSync(dental, dentalTexture(dentalMap()));
  prepareAtlas(skinDir, bodies, frames, src.meshes[0], src.masks, src.names, maps, bodyMaps, flag('reuse'));
}

async function page() {
  const data = JSON.parse(readFileSync(catalog));
  // An old or interrupted bake lacks the eye registration or the NeDO
  // fields. Don't replace a working viewer with mismatched frame data.
  if (
    !data.fields.includes('neckPadFall') ||
    !existsSync(join(skinDir, 'attachments.json')) ||
    !existsSync(join(skinDir, 'dental.jpg')) ||
    !existsSync(pack('motion')) ||
    !existsSync(join(inputs, 'game-rigs.json'))
  )
    throw Error(
      'Run the face study build with --reuse to prepare attachments, motion and game rigs before repacking.',
    );
  data.registration = JSON.parse(readFileSync(join(skinDir, 'attachments.json')));
  data.rigs = JSON.parse(readFileSync(join(inputs, 'game-rigs.json')));
  const text = (name) => readFileSync(join(here, name), 'utf8');
  const script = await build({ entryPoints: [join(here, 'viewer.ts')], minify: true, bundle: true, write: false });
  const solverFiles = [];
  let worker = '';
  if (existsSync(join(inputs, 'speech-v4.onnx'))) {
    const bundle = await build({
      entryPoints: [join(here, 'speech-worker.ts')],
      format: 'esm',
      bundle: true,
      minify: true,
      write: false,
    });
    worker = Buffer.from(bundle.outputFiles[0].contents).toString('base64');
    const wasm = new URL('./ort-wasm-simd-threaded.wasm', import.meta.resolve('onnxruntime-web/wasm'));
    copyFileSync(wasm, join(inputs, 'speech-ort.wasm'));
    solverFiles.push('speech-v4.onnx', 'speech-ort.wasm');
  }
  const blocks = ['topology', 'motion', ...data.names, ...data.names.map((n) => n + '.light')]
    .map(
      (name) =>
        '<script type="application/octet-stream" id="face-' +
        name +
        '">' +
        readFileSync(pack(name), 'base64') +
        '</script>',
    )
    .join('\n');
  const skinFiles = data.names.flatMap((n) => ['color', 'normal'].map((k) => n + '.' + k + '.jpg'));
  const assets = skinFiles.map((name) => [name, join(skinDir, name)]);
  for (const file of solverFiles) assets.push([file, join(inputs, file)]);
  for (const frame of frames)
    for (const kind of ['primary', 'physique']) {
      const name = frame + '.' + kind + '.gz';
      assets.push([name, join(bodies, 'inputs', name)]);
    }
  const html = text('viewer.html')
    .replace('/* worker */', () => worker)
    .replace('/* style */', () => text('style.css'))
    .replace(
      '<!-- mouth -->',
      () =>
        '<script type="application/octet-stream" id="asset-dental.jpg">' +
        readFileSync(join(skinDir, 'dental.jpg'), 'base64') +
        '</script>',
    )
    .replace('/* line */', () => readFileSync(join(here, 'test-line.flac'), 'base64'))
    .replace('/* river */', () => readFileSync(join(here, 'river.flac'), 'base64'))
    .replace('<!-- data -->', () => blocks)
    .replace('/* catalog */', () => JSON.stringify(data))
    .replace('/* script */', () => script.outputFiles[0].text);
  writeFileSync(join(out, 'hosted.html'), html);
  if (flag('install')) {
    const dest = join(bodies, 'face-study.html');
    mkdirSync(join(bodies, 'skin'), { recursive: true });
    mkdirSync(join(bodies, 'inputs'), { recursive: true });
    for (const file of solverFiles) copyFileSync(join(inputs, file), join(bodies, 'inputs', file));
    for (const name of skinFiles) copyFileSync(join(skinDir, name), join(bodies, 'skin', name));
    writeFileSync(dest + '.next', html);
    renameSync(dest + '.next', dest);
    console.log(dest);
  }
  if (flag('hosted-only')) return;
  // The hosted page requests just the selected assets. Keep all frames
  // and textures inline for a portable file that can be opened directly.
  const extra = assets
    .map(
      ([name, file]) =>
        '<script type="application/octet-stream" id="asset-' +
        name +
        '">' +
        readFileSync(file, 'base64') +
        '</script>',
    )
    .join('\n');
  return html.replace('<!-- character -->', () => extra);
}

if (!flag('viewer-only')) await prepare();
if (!flag('solve-only')) {
  const html = await page();
  if (html) {
    const path = join(out, 'index.html');
    writeFileSync(path, html);
    console.log(path);
  }
}
