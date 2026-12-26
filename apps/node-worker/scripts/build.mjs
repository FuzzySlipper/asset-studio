import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');

await build({
  entryPoints: {
    main: path.join(appRoot, 'src', 'main.ts'),
    bodies: path.join(appRoot, '../../packages/parahuman/studies/gnm-anatomy/library.ts'),
  },
  outdir: path.join(appRoot, 'dist'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: ['node22'],
  sourcemap: true,
  // Both load files from their own package folder: the graphics driver binding and the solver weights.
  external: ['webgpu', 'nedo-web-sim'],
  logLevel: 'info',
});
