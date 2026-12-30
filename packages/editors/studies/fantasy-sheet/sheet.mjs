// Visual proof contact sheet for procedural fantasy parts (tusks, horns, wings, tails, morphs) across GNM & MetaHuman.
//   node packages/editors/studies/fantasy-sheet/sheet.mjs --mode head --basis gnm,metahuman
//   node packages/editors/studies/fantasy-sheet/sheet.mjs --mode full --basis gnm,metahuman
//   node packages/editors/studies/fantasy-sheet/sheet.mjs --mode full --basis gnm --paint
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '../../../..');
const { values: opt } = parseArgs({
  options: {
    mode: { type: 'string', default: 'full' }, // head | full
    basis: { type: 'string', default: 'gnm,metahuman' },
    quality: { type: 'string', default: 'medium' },
    paint: { type: 'boolean', default: false },
    out: { type: 'string', default: path.join(root, 'workspace/fantasy-sheet/sheet.png') },
  },
});

const packs = process.env.PARAHUMAN_PACK_DIR || path.join(root, 'packages/parahuman-data/packs');
const list = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);

const HEAD_VIEWS = [
  [0, 1.05, 0.04, 0.02],
  [35, 1.05, 0.04, 0.02],
  [85, 1.05, 0.04, 0.02],
  [25, 0.92, 0.02, -0.02],
];

const FULL_VIEWS = [
  [32, 4.15, 0.08, 0.05],
  [92, 4.15, 0.08, 0.05],
  [145, 4.15, 0.12, 0.06],
  [180, 4.15, 0.12, 0.06],
];

const LOWER_VIEWS = [
  [28, 4.85, 0.16, 0.04],
  [88, 5.10, 0.14, 0.04],
  [142, 5.10, 0.22, 0.05],
  [-38, 4.95, 0.28, 0.04],
];

function buildRows(bases) {
  const rows = [];
  if (opt.mode === 'head-replace') {
    for (const basis of bases) {
      rows.push({
        label: `${basis}: Dragonborn Head (Neck-Anchored + Skin-Matched + Jaw Morph)`,
        quality: opt.quality,
        paint: opt.paint,
        camera: 'head',
        customHead: 'dragon',
        openMouthOnLast: true,
        params: {
          'frame.basis': basis,
          'body.gender': 1,
          'body.bruteBulk': 0.55,
          'fantasy.wings': 'bat',
          'fantasy.wingSpan': 0.72,
          'fantasy.skinMatch': 'skin',
          'style.skinTone': '#8a3228',
          'outfit.top': 'none',
          'outfit.shoulderGuards': 'plated',
          'outfit.guardFinish': 'metal',
        },
      });
      rows.push({
        label: `${basis}: Mantis Insectoid Head (Region-1 Cut + Rigged Mandibles & Antennae)`,
        quality: opt.quality,
        paint: opt.paint,
        camera: 'head',
        customHead: 'mantis',
        openMouthOnLast: true,
        params: {
          'frame.basis': basis,
          'body.gender': 0,
          'style.skinTone': '#486b4a',
          'outfit.top': 'jerkin',
          'outfit.topColor': '#2b332e',
          'outfit.shoulderGuards': 'smooth',
          'outfit.guardColor': '#344c36',
        },
      });
    }
  } else if (opt.mode === 'lower') {
    for (const basis of bases) {
      rows.push({
        label: `${basis}: Naga / Serpent (Waist Collar + S-Coil + Slither)`,
        quality: opt.quality,
        paint: opt.paint,
        camera: 'lower',
        motionOnLast: { timeSec: 0.42, speed: 1.5 },
        params: {
          'frame.basis': basis,
          'body.gender': 0,
          'head.earPointed': 0.8,
          'head.tusks': 0.45,
          'fantasy.tuskStyle': 'upper-fangs',
          'fantasy.horns': 'swept',
          'fantasy.hornSize': 0.65,
          'fantasy.lowerBody': 'serpent',
          'fantasy.lowerBodyLength': 1.0,
          'fantasy.lowerBodyColor': '#2e5941',
          'fantasy.lowerBodyAccent': '#b8c499',
          'fantasy.skinMatch': 'custom',
          'style.skinTone': '#8fb08a',
          'style.eyeColor': '#eab308',
          'style.eyeEmissive': 0.45,
          'style.hairStyle': 'loose',
          'style.hairColor': '#1b2421',
          'outfit.top': 'tank',
          'outfit.topColor': '#262b30',
        },
      });
      rows.push({
        label: `${basis}: Drider / Arachnid (8 IK Legs + Carapace + Scuttle)`,
        quality: opt.quality,
        paint: opt.paint,
        camera: 'lower',
        motionOnLast: { timeSec: 0.36, speed: 1.5 },
        params: {
          'frame.basis': basis,
          'body.gender': 0,
          'head.earPointed': 0.9,
          'head.tusks': 0.55,
          'fantasy.tuskStyle': 'upper-fangs',
          'fantasy.horns': 'devil',
          'fantasy.hornSize': 0.7,
          'fantasy.lowerBody': 'arachnid',
          'fantasy.lowerBodyLength': 1.0,
          'fantasy.lowerBodyColor': '#25212c',
          'fantasy.lowerBodyAccent': '#992429',
          'fantasy.skinMatch': 'custom',
          'style.skinTone': '#7b7488',
          'style.scleraColor': '#16131c',
          'style.eyeColor': '#dc2626',
          'style.eyeEmissive': 0.7,
          'style.hairStyle': 'low-bun',
          'style.hairColor': '#e2e8f0',
          'outfit.top': 'jerkin',
          'outfit.topColor': '#2c2536',
          'outfit.belt': 'cinched',
        },
      });
      rows.push({
        label: `${basis}: Winged Naga Warrior (Serpent + Bat Wings + Armor)`,
        quality: opt.quality,
        paint: opt.paint,
        camera: 'lower',
        motionOnLast: { timeSec: 0.55, speed: 1.3 },
        params: {
          'frame.basis': basis,
          'body.gender': 1,
          'body.bruteBulk': 0.45,
          'head.tusks': 0.75,
          'fantasy.tuskStyle': 'orc-lower',
          'fantasy.horns': 'oni',
          'fantasy.hornSize': 0.75,
          'fantasy.wings': 'bat',
          'fantasy.wingSpan': 0.72,
          'fantasy.wingFold': 0.12,
          'fantasy.wingColor': '#365445',
          'fantasy.lowerBody': 'serpent',
          'fantasy.lowerBodyLength': 1.05,
          'fantasy.lowerBodyColor': '#2d4a3a',
          'fantasy.lowerBodyAccent': '#9eb38c',
          'fantasy.skinMatch': 'custom',
          'style.skinTone': '#627d68',
          'outfit.top': 'none',
          'outfit.shoulderGuards': 'plated',
          'outfit.bracers': 'plated',
          'outfit.guardFinish': 'metal',
        },
      });
    }
  } else if (opt.mode === 'head') {
    for (const basis of bases) {
      rows.push({
        label: `${basis}: Orc Tusks + Oni Horns + Short Hair (jaw check)`,
        quality: opt.quality,
        paint: opt.paint,
        camera: 'head',
        openMouthOnLast: true,
        params: {
          'frame.basis': basis,
          'body.gender': 1,
          'head.underbite': 0.85,
          'head.earPointed': 0.75,
          'head.tusks': 0.88,
          'fantasy.tuskStyle': 'orc-lower',
          'fantasy.horns': 'oni',
          'fantasy.hornSize': 0.72,
          'style.hairStyle': 'short',
          'style.skinTone': '#63804e',
          'style.eyeColor': '#d97706',
        },
      });
      rows.push({
        label: `${basis}: Boar Tusks + Ram Horns + Hair`,
        quality: opt.quality,
        paint: opt.paint,
        camera: 'head',
        openMouthOnLast: true,
        params: {
          'frame.basis': basis,
          'body.gender': 1,
          'head.tusks': 0.9,
          'fantasy.tuskStyle': 'boar-curved',
          'fantasy.horns': 'ram',
          'fantasy.hornSize': 0.8,
          'style.hairStyle': 'side-parted',
          'style.skinTone': '#b88261',
        },
      });
      rows.push({
        label: `${basis}: Sabre Fangs + Antlers + Pointed Ears`,
        quality: opt.quality,
        paint: opt.paint,
        camera: 'head',
        openMouthOnLast: true,
        params: {
          'frame.basis': basis,
          'body.gender': 0,
          'head.earPointed': 0.9,
          'head.tusks': 0.82,
          'fantasy.tuskStyle': 'sabre',
          'fantasy.horns': 'antlers',
          'fantasy.hornSize': 0.78,
          'fantasy.hornColor': '#6b533e',
          'style.hairStyle': 'loose',
          'style.skinTone': '#c9a68b',
        },
      });
    }
  } else {
    for (const basis of bases) {
      rows.push({
        label: `${basis}: Demon (Bat Wings + Devil Horns + Demon Tail, skin-matched)`,
        quality: opt.quality,
        paint: opt.paint,
        camera: 'full',
        params: {
          'frame.basis': basis,
          'body.gender': 1,
          'head.earPointed': 0.8,
          'head.tusks': 0.55,
          'fantasy.tuskStyle': 'upper-fangs',
          'fantasy.horns': 'devil',
          'fantasy.hornSize': 0.78,
          'fantasy.wings': 'bat',
          'fantasy.wingSpan': 0.72,
          'fantasy.wingFold': 0.1,
          'fantasy.tail': 'demon',
          'fantasy.tailLength': 0.75,
          'fantasy.skinMatch': 'skin',
          'style.skinTone': '#94352c',
          'style.scleraColor': '#1a151c',
          'style.eyeColor': '#f59e0b',
          'style.eyeEmissive': 0.6,
          'outfit.bottom': 'loincloth',
          'outfit.bottomColor': '#26212a',
        },
      });
      rows.push({
        label: `${basis}: Seraph (Feathered Wings + Folded 0.35 + Tunic)`,
        quality: opt.quality,
        paint: opt.paint,
        camera: 'full',
        params: {
          'frame.basis': basis,
          'body.gender': 0,
          'fantasy.wings': 'feathered',
          'fantasy.wingSpan': 0.78,
          'fantasy.wingFold': 0.3,
          'fantasy.wingColor': '#ebe5d8',
          'fantasy.skinMatch': 'custom',
          'style.hairStyle': 'loose',
          'style.hairColor': '#c49b52',
          'outfit.top': 'tunic',
          'outfit.topColor': '#d8d2c5',
          'outfit.bottom': 'trousers',
          'outfit.bottomColor': '#3b4252',
        },
      });
      rows.push({
        label: `${basis}: Hunched Orc Brute (Hunch+Bulk+Claws+Tusks+Reptile Tail+Bat Folded)`,
        quality: opt.quality,
        paint: opt.paint,
        camera: 'full',
        params: {
          'frame.basis': basis,
          'body.gender': 1,
          'body.hunch': 0.78,
          'body.bruteBulk': 0.88,
          'body.handClaws': 0.9,
          'head.underbite': 0.85,
          'head.earPointed': 0.75,
          'head.tusks': 0.9,
          'fantasy.tuskStyle': 'orc-lower',
          'fantasy.horns': 'swept',
          'fantasy.hornSize': 0.65,
          'fantasy.wings': 'bat',
          'fantasy.wingSpan': 0.65,
          'fantasy.wingFold': 0.85,
          'fantasy.tail': 'reptile',
          'fantasy.tailLength': 0.7,
          'fantasy.tailThickness': 0.75,
          'fantasy.skinMatch': 'skin',
          'style.skinTone': '#587547',
          'outfit.bottom': 'loincloth',
          'outfit.bottomColor': '#523b2a',
        },
      });
      rows.push({
        label: `${basis}: Fae (Fairy Wings + Antlers + Tufted Tail)`,
        quality: opt.quality,
        paint: opt.paint,
        camera: 'full',
        params: {
          'frame.basis': basis,
          'body.gender': 0,
          'frame.height': 1.56,
          'head.earPointed': 0.95,
          'fantasy.horns': 'antlers',
          'fantasy.hornSize': 0.65,
          'fantasy.hornColor': '#7a624a',
          'fantasy.wings': 'fairy',
          'fantasy.wingSpan': 0.68,
          'fantasy.wingColor': '#7dd3fc',
          'fantasy.tail': 'tufted',
          'fantasy.tailLength': 0.72,
          'fantasy.skinMatch': 'skin',
          'style.skinTone': '#d2b49c',
          'style.hairStyle': 'low-bun',
          'style.hairColor': '#4a3525',
          'outfit.bottom': 'shorts',
          'outfit.bottomColor': '#365314',
        },
      });
    }
  }
  return rows;
}

const { outputFiles } = await build({
  entryPoints: [path.join(import.meta.dirname, 'sheet.ts')],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'fantasy',
  external: ['node:*'],
  logLevel: 'error',
  alias: Object.fromEntries(
    ['', '/paint', '/cloth', '/relief', '/orbit', '/skin']
      .reverse()
      .map((part) => [`@asset-studio/parahuman${part}`, path.join(root, `packages/parahuman/src${part}/index.ts`)]),
  ),
});

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({
  args: ['--use-gl=angle', '--use-angle=vulkan', '--enable-features=Vulkan', '--disable-vulkan-surface', '--ignore-gpu-blocklist'],
});
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(180_000);
  page.on('pageerror', (e) => console.error(String(e)));
  await page.route('http://localhost/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (!pathname.startsWith('/packs/')) return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
    const body = await readFile(path.join(packs, path.normalize(pathname.slice('/packs/'.length)))).catch(() => null);
    return route.fulfill(body ? { body, contentType: 'application/octet-stream' } : { status: 404 });
  });
  await page.goto('http://localhost/');
  await page.addScriptTag({ content: outputFiles[0].text });
  const bases = list(opt.basis);
  for (const basis of bases) await page.evaluate((b) => fantasy.load(b), basis);
  const made = [];
  for (const row of buildRows(bases)) {
    const views = row.camera === 'head' ? HEAD_VIEWS : row.camera === 'lower' ? LOWER_VIEWS : FULL_VIEWS;
    const { png, bones, partTris } = await page.evaluate(([r, v]) => fantasy.draw(r, v), [row, views]);
    made.push(png);
    const summary = Object.entries(partTris)
      .map(([k, v]) => `${k}=${v}`)
      .join(', ');
    console.log(`${row.label} [${bones} bones] -> ${summary}`);
  }
  await mkdir(path.dirname(path.resolve(opt.out)), { recursive: true });
  await writeFile(opt.out, Buffer.from(await page.evaluate((p) => fantasy.stack(p), made), 'base64'));
  console.log(path.resolve(opt.out));
} finally {
  await browser.close();
}
