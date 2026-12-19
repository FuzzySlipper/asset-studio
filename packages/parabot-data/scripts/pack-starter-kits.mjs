import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');
const kitsRoot = path.join(pkgRoot, 'kits');

const KITS = ['biped-bot', 'hexapod-bug'];
const entries = [];

for (const kit of KITS) {
  const dir = path.join(kitsRoot, kit);
  const indexPath = path.join(dir, 'index.json');
  const idx = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  const partFiles = Array.isArray(idx.parts) ? idx.parts : [];
  for (const rel of partFiles) {
    const partPath = path.join(dir, rel);
    const part = JSON.parse(fs.readFileSync(partPath, 'utf8'));
    let glbBase64 = null;
    if (part.source?.kind === 'glb' && typeof part.source.uri === 'string') {
      const glbPath = path.resolve(dir, part.source.uri);
      glbBase64 = fs.readFileSync(glbPath).toString('base64');
    }
    entries.push({ kit, part, glbBase64 });
  }
}

const clipsRoot = path.join(pkgRoot, 'clips');
const clips = {};
const fpsClips = {};
for (const kit of KITS) {
  const clipPath = path.join(clipsRoot, `${kit}.clips.glb`);
  if (fs.existsSync(clipPath)) {
    clips[kit] = fs.readFileSync(clipPath).toString('base64');
  }
  const fpsClipPath = path.join(clipsRoot, `${kit}-fps.clips.glb`);
  if (fs.existsSync(fpsClipPath)) {
    fpsClips[kit] = fs.readFileSync(fpsClipPath).toString('base64');
  }
}

const bundle = {
  schema: 'parabot-starter-kits-bundle/1',
  kits: KITS,
  entries,
  clips,
  fpsClips,
};

const outPath = path.join(pkgRoot, 'starter-kits.bundle.json');
fs.writeFileSync(outPath, JSON.stringify(bundle) + '\n', 'utf8');
const kb = (fs.statSync(outPath).size / 1024).toFixed(1);
console.log(
  `[parabot-data] packed ${entries.length} starter kit parts + ${Object.keys(clips).length} authored clip packs + ${Object.keys(fpsClips).length} FPS clip pack(s) -> starter-kits.bundle.json (${kb} KB)`,
);
