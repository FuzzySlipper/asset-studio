import { build } from 'esbuild';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(pkgRoot, '../..');
const outDir = path.join(repoRoot, 'dist', 'embed');
const require = createRequire(import.meta.url);

fs.mkdirSync(outDir, { recursive: true });

// Copy @viggle/splat-engine module workers (and any .wasm sidecars) beside the embed bundles
// so zero-server splat embeds decode .vsplat/.spz/.sog cleanly, and record them in embed-manifest.json
// so `studio export-embed` ships them to external consumers automatically.
const viggleDistDir = path.dirname(
  require.resolve('@viggle/splat-engine', { paths: [path.join(repoRoot, 'packages', 'viewer-splat')] }),
);
const splatWorkerAssets = [];
const candidateWorkers = new Set([
  'binary-gsplat-worker.js',
  'spz-worker.js',
  'sog-worker.js',
  'collider-worker.js',
]);
for (const entry of fs.readdirSync(viggleDistDir)) {
  if (entry.endsWith('.wasm') || entry.endsWith('-worker.js')) {
    candidateWorkers.add(entry);
  }
}
for (const workerFile of [...candidateWorkers].sort()) {
  const src = path.join(viggleDistDir, workerFile);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(outDir, workerFile));
    splatWorkerAssets.push(workerFile);
  }
}

const BUNDLES = [
  {
    id: 'vdtm',
    entry: path.join(pkgRoot, 'src', 'vdtm-viewer.ts'),
    outJs: 'vdtm-viewer.bundle.mjs',
    outCss: 'vdtm-viewer.css',
    cssSources: [path.join(repoRoot, 'packages/viewer-vdtm/src/styles.css')],
  },
  {
    id: 'mesh',
    entry: path.join(pkgRoot, 'src', 'mesh-viewer.ts'),
    outJs: 'mesh-viewer.bundle.mjs',
    outCss: 'mesh-viewer.css',
    cssSources: [path.join(repoRoot, 'packages/viewer-mesh/src/styles.css')],
  },
  {
    id: 'splat',
    entry: path.join(pkgRoot, 'src', 'splat-viewer.ts'),
    outJs: 'splat-viewer.bundle.mjs',
    outCss: 'splat-viewer.css',
    cssSources: [path.join(repoRoot, 'packages/viewer-splat/src/styles.css')],
    assets: splatWorkerAssets,
  },
  {
    id: 'media',
    entry: path.join(pkgRoot, 'src', 'media-viewer.ts'),
    outJs: 'media-viewer.bundle.mjs',
    outCss: 'media-viewer.css',
    cssSources: [path.join(repoRoot, 'packages/viewer-media/src/styles.css')],
  },
  {
    id: 'character-editor',
    entry: path.join(pkgRoot, 'src', 'character-editor.ts'),
    outJs: 'character-editor.bundle.mjs',
    outCss: 'character-editor.css',
    cssSources: [path.join(repoRoot, 'packages/editors/src/styles.css')],
  },
  {
    id: 'parabot-editor',
    entry: path.join(pkgRoot, 'src', 'parabot-editor.ts'),
    outJs: 'parabot-editor.bundle.mjs',
    outCss: 'parabot-editor.css',
    cssSources: [path.join(repoRoot, 'packages/editors/src/styles.css')],
  },
  {
    id: 'paracritter-editor',
    entry: path.join(pkgRoot, 'src', 'paracritter-editor.ts'),
    outJs: 'paracritter-editor.bundle.mjs',
    outCss: 'paracritter-editor.css',
    cssSources: [path.join(repoRoot, 'packages/editors/src/styles.css')],
  },
  {
    id: 'motion-editor',
    entry: path.join(pkgRoot, 'src', 'motion-editor.ts'),
    outJs: 'motion-editor.bundle.mjs',
    outCss: 'motion-editor.css',
    cssSources: [path.join(repoRoot, 'packages/editors/src/styles.css')],
  },
  {
    id: 'motion-preview',
    entry: path.join(pkgRoot, 'src', 'motion-preview.ts'),
    outJs: 'motion-preview.bundle.mjs',
    outCss: 'motion-preview.css',
    cssSources: [],
  },
  {
    id: 'plugin-kit',
    entry: path.join(pkgRoot, 'src', 'plugin-kit.ts'),
    outJs: 'plugin-kit.bundle.mjs',
    outCss: 'plugin-kit.css',
    cssSources: [],
  },
  {
    id: 'block',
    entry: path.join(pkgRoot, 'src', 'block-viewer.ts'),
    outJs: 'block-viewer.bundle.mjs',
    outCss: 'block-viewer.css',
    cssSources: [],
  },
  {
    id: 'atlas',
    entry: path.join(pkgRoot, 'src', 'atlas-viewer.ts'),
    outJs: 'atlas-viewer.bundle.mjs',
    outCss: 'atlas-viewer.css',
    cssSources: [],
  },
  {
    id: 'relief',
    entry: path.join(pkgRoot, 'src', 'relief-viewer.ts'),
    outJs: 'relief-viewer.bundle.mjs',
    outCss: 'relief-viewer.css',
    cssSources: [],
  },
  {
    id: 'voxel-kit',
    entry: path.join(pkgRoot, 'src', 'voxel-kit-lab.ts'),
    outJs: 'voxel-kit-lab.bundle.mjs',
    outCss: 'voxel-kit-lab.css',
    cssSources: [path.join(repoRoot, 'packages/editor-voxel-kit/src/styles.css')],
  },
  {
    id: 'all',
    entry: path.join(pkgRoot, 'src', 'all-viewers.ts'),
    outJs: 'all-viewers.bundle.mjs',
    outCss: 'all-viewers.css',
    cssSources: [
      path.join(repoRoot, 'packages/viewer-vdtm/src/styles.css'),
      path.join(repoRoot, 'packages/viewer-mesh/src/styles.css'),
      path.join(repoRoot, 'packages/viewer-splat/src/styles.css'),
      path.join(repoRoot, 'packages/viewer-media/src/styles.css'),
    ],
    assets: splatWorkerAssets,
  },
];

function sha256File(filePath) {
  const data = fs.readFileSync(filePath);
  return {
    bytes: data.byteLength,
    sha256: crypto.createHash('sha256').update(data).digest('hex'),
  };
}

function readGitMeta() {
  try {
    const commit = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const dirty =
      execFileSync('git', ['status', '--porcelain'], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim().length > 0;
    return { commit: commit || null, dirty };
  } catch {
    return { commit: null, dirty: true };
  }
}

const manifestBundles = {};

// Embed only NeDO's 2026-12-05 deformable weights (~660 KB) for zero-server Cloth Lab embeds.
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
          export function loadRigidWeights() { throw new Error("NeDORigid weights are not bundled in embed builds"); }
          export function loadLocalDeformableWeights() { throw new Error("Local deformable weights are not bundled in embed builds"); }
        `,
      };
    });
  },
};

for (const bundle of BUNDLES) {
  const jsPath = path.join(outDir, bundle.outJs);
  await build({
    entryPoints: [bundle.entry],
    outfile: jsPath,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    external: ['node:fs/promises'],
    plugins: [nedoDeformableWeightsPlugin],
    minify: true,
    sourcemap: true,
    logLevel: 'info',
  });

  const cssPath = path.join(outDir, bundle.outCss);
  const combinedCss = bundle.cssSources
    .map((p) => `/* ${path.relative(repoRoot, p)} */\n${fs.readFileSync(p, 'utf8')}`)
    .join('\n\n');
  fs.writeFileSync(cssPath, combinedCss, 'utf8');

  const jsMeta = sha256File(jsPath);
  const cssMeta = sha256File(cssPath);
  manifestBundles[bundle.id] = {
    js: bundle.outJs,
    jsBytes: jsMeta.bytes,
    jsSha256: jsMeta.sha256,
    css: bundle.outCss,
    cssBytes: cssMeta.bytes,
    cssSha256: cssMeta.sha256,
    ...(bundle.assets && bundle.assets.length > 0 ? { assets: bundle.assets } : {}),
  };
  console.log(
    `[embed] ${bundle.id.padEnd(6)} -> ${bundle.outJs} (${(jsMeta.bytes / 1024).toFixed(1)} KB) + ${bundle.outCss} (${(cssMeta.bytes / 1024).toFixed(1)} KB)`,
  );
}

const manifest = {
  schema: 'asset-studio-embed/1',
  builtAt: new Date().toISOString(),
  source: readGitMeta(),
  bundles: manifestBundles,
};

fs.writeFileSync(path.join(outDir, 'embed-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.log(`[embed] wrote ${path.relative(repoRoot, path.join(outDir, 'embed-manifest.json'))}`);
