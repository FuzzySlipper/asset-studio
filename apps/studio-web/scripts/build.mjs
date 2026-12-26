import { build } from 'esbuild';
import { page as bodyEditor } from '../../../packages/parahuman/studies/gnm-anatomy/page.mjs';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(appRoot, '../..');
const outDir = path.join(repoRoot, 'internal', 'server', 'webdist');
const require = createRequire(import.meta.url);

fs.mkdirSync(outDir, { recursive: true });
for (const f of fs.readdirSync(outDir)) {
  if (/^chunk-.*\.js$/.test(f)) fs.rmSync(path.join(outDir, f), { force: true });
}

// Copy @viggle/splat-engine module workers next to app.js so `new URL("./binary-gsplat-worker.js", import.meta.url)` resolves cleanly.
const viggleDistDir = path.dirname(
  require.resolve('@viggle/splat-engine', { paths: [path.join(repoRoot, 'packages', 'viewer-splat')] }),
);
for (const workerFile of ['binary-gsplat-worker.js', 'spz-worker.js', 'sog-worker.js', 'collider-worker.js']) {
  const src = path.join(viggleDistDir, workerFile);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(outDir, workerFile));
  }
}

// Keep studio-web lightweight: embed only NeDO's 2026-12-05 deformable weights (~660 KB total)
// instead of all 5.5 MB of rigid/local checkpoints that Motion Cloth Lab does not use.
const nedoDeformableWeightsPlugin = {
  name: 'nedo-deformable-weights-only',
  setup(b) {
    b.onLoad({ filter: /nedo-web-sim[\\/]dist[\\/]weights[\\/]index\.js$/ }, (args) => {
      const weightsDir = path.resolve(path.dirname(args.path), '../../assets/weights');
      const fp32 = fs.readFileSync(path.join(weightsDir, 'nedo-2026-12-05.fp32.nedw')).toString('base64');
      const fp16 = fs.readFileSync(path.join(weightsDir, 'nedo-2026-12-05.fp16.nedw')).toString('base64');
      const chunksDir = path.resolve(path.dirname(args.path), '../chunks');
      const weightsChunk = fs.readdirSync(chunksDir).find((f) => /^weights-.*\.js$/.test(f));
      return {
        resolveDir: path.dirname(args.path),
        contents: `
          import { _ as parseNedoWeights } from "../chunks/${weightsChunk}";
          export const DEFAULT_WEIGHTS_FP32_URL = new URL("data:application/octet-stream;base64,${fp32}");
          export const DEFAULT_WEIGHTS_FP16_URL = new URL("data:application/octet-stream;base64,${fp16}");
          export const RIGID_WEIGHTS_FP32_URL = new URL("about:blank");
          export const RIGID_WEIGHTS_FP16_URL = new URL("about:blank");
          export const LOCAL_DEFORMABLE_WEIGHTS_FP32_URL = new URL("about:blank");
          export const LOCAL_DEFORMABLE_WEIGHTS_FP16_URL = new URL("about:blank");
          let _fp32 = null, _fp16 = null;
          const load = (u) => fetch(u).then((r) => r.arrayBuffer()).then((buf) => parseNedoWeights(buf));
          export function loadDefaultWeights(dtype = "fp32") {
            return dtype === "fp16" ? (_fp16 ||= load(DEFAULT_WEIGHTS_FP16_URL)) : (_fp32 ||= load(DEFAULT_WEIGHTS_FP32_URL));
          }
          export function loadRigidWeights() { throw new Error("NeDORigid weights are not bundled in studio-web"); }
          export function loadLocalDeformableWeights() { throw new Error("Local deformable weights are not bundled in studio-web"); }
        `,
      };
    });
  },
};

await build({
  entryPoints: { app: path.join(appRoot, 'src', 'main.tsx') },
  outdir: outDir,
  entryNames: '[name]',
  chunkNames: 'chunk-[name]-[hash]',
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  external: ['node:fs/promises'],
  plugins: [nedoDeformableWeightsPlugin],
  jsx: 'automatic',
  jsxImportSource: 'preact',
  minify: true,
  sourcemap: false,
  logLevel: 'info',
});

const cssSources = [
  path.join(repoRoot, 'packages/viewer-vdtm/src/styles.css'),
  path.join(repoRoot, 'packages/viewer-mesh/src/styles.css'),
  path.join(repoRoot, 'packages/viewer-splat/src/styles.css'),
  path.join(repoRoot, 'packages/viewer-media/src/styles.css'),
  path.join(repoRoot, 'packages/editors/src/styles.css'),
  path.join(repoRoot, 'packages/editor-voxel-kit/src/styles.css'),
  path.join(appRoot, 'src/styles.css'),
];

const css = cssSources.map((p) => fs.readFileSync(p, 'utf8')).join('\n\n');
fs.writeFileSync(path.join(outDir, 'app.css'), css, 'utf8');

const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Asset Studio</title>
  <link rel="stylesheet" href="/app.css" />
</head>
<body>
  <div id="app"></div>
  <script type="module" src="/app.js"></script>
</body>
</html>
`;
fs.writeFileSync(path.join(outDir, 'index.html'), html, 'utf8');
fs.writeFileSync(path.join(outDir, 'bodies.html'), await bodyEditor(), 'utf8');
console.log(`[studio-web] built embedded UI -> ${path.relative(repoRoot, outDir)}`);
