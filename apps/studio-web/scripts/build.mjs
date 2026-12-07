import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(appRoot, '../..');
const outDir = path.join(repoRoot, 'internal', 'server', 'webdist');

fs.mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [path.join(appRoot, 'src', 'main.tsx')],
  outfile: path.join(outDir, 'app.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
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
console.log(`[studio-web] built embedded UI -> ${path.relative(repoRoot, outDir)}`);
