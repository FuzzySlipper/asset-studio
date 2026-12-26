import { build } from 'esbuild';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const out = resolve(process.argv[2] || resolve(import.meta.dirname, '../../../../workspace/metahuman-faces'));
const outfile = join(out, 'inputs/check.mjs');
await build({
  entryPoints: [join(import.meta.dirname, 'check.ts')],
  bundle: true,
  platform: 'node',
  plugins: [
    {
      name: 'speech-runtime',
      setup(ctx) {
        ctx.onResolve({ filter: /^onnxruntime-web\/wasm$/ }, () => ({
          path: import.meta.resolve('onnxruntime-web/wasm'),
          external: true,
        }));
      },
    },
  ],
  format: 'esm',
  outfile,
});
const { check } = await import(pathToFileURL(outfile));
await check(out);
