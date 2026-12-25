import { build } from 'esbuild';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
const out = resolve(process.argv[2] || resolve(import.meta.dirname, '../../../../workspace/metahuman-anatomy'));
const outfile = resolve(out, 'inputs/check.mjs');
await build({
  entryPoints: [resolve(import.meta.dirname, 'check.ts')],
  platform: 'node',
  format: 'esm',
  bundle: true,
  outfile,
});
execFileSync(process.execPath, [outfile, out], { stdio: 'inherit' });
