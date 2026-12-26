// Reproduce a downloaded Game GLB, or the alternate proof cast.
import { build } from 'esbuild';
import { readFileSync, mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { comparison, budgets } from './compare.mjs';
import profiles from './pack-settings.json' with { type: 'json' };

const here = import.meta.dirname,
  root = resolve(here, '../../../..');
const { values: args } = parseArgs({
  options: {
    study: { type: 'string' },
    out: { type: 'string' },
    recipe: { type: 'string' },
    outfit: { type: 'string' },
    wardrobe: { type: 'boolean' },
    runtime: { type: 'string' },
    id: { type: 'string' },
    rig: { type: 'string', default: 'mpfb-123' },
    demo: { type: 'boolean' },
    compare: { type: 'boolean' },
    'compare-compression': { type: 'boolean' },
    compression: { type: 'string' },
    only: { type: 'string' },
    triangles: { type: 'string' },
    help: { type: 'boolean' },
  },
});
const triangles = args.triangles === undefined ? undefined : Number(args.triangles);
const packing = args['compare-compression'];
const compression = args.compression === 'none' ? undefined : (args.compression ?? 'balanced');
if (
  (triangles !== undefined && (!Number.isSafeInteger(triangles) || triangles <= 0)) ||
  args.help ||
  !args.out ||
  Boolean(args.demo) === Boolean(args.recipe) ||
  (!args.demo && (args.only || args.compare || packing)) ||
  (compression !== undefined && !Object.hasOwn(profiles, compression)) ||
  (!args.demo && args.wardrobe) ||
  (args.runtime && !args.demo && (!args.outfit || !args.id)) ||
  (args.id && (!args.runtime || args.demo)) ||
  (packing && (args.compare || args.compression || triangles !== undefined)) ||
  (args.compare && triangles !== undefined) ||
  ((args.demo || args.outfit) && args.rig !== 'mpfb-123') ||
  !['mpfb-123', 'mpfb-57-fps'].includes(args.rig)
) {
  console.log(
    'node game.mjs --recipe file.character.json --out actor.glb [--outfit parahuman.json [--runtime DIR --id NAME]] [--rig mpfb-123|mpfb-57-fps] [--triangles N] [--study DIR]\nnode game.mjs --demo --out DIR [--only id] [--wardrobe | --outfit parahuman.json] [--runtime DIR] [--triangles N | --compare | --compare-compression] [--study DIR]\nOutfits need the full body. Both bakes support --compression none|' +
      Object.keys(profiles).join('|') +
      '. Default is balanced. --compare-compression generates all five presets at 15k and 30k.',
  );
  process.exit(args.help ? 0 : 1);
}
const study = resolve(args.study || join(root, 'workspace/metahuman-faces'));
const outfile = join(study, 'inputs/game-bake.mjs');
await build({ entryPoints: [join(here, 'game-bake.ts')], platform: 'node', format: 'esm', bundle: true, outfile });
const { baker, compress } = await import(pathToFileURL(outfile));
const { bake, example, recipe, saveComparison } = baker(root, study);
const out = resolve(args.out);
const custom = args.outfit ? JSON.parse(readFileSync(args.outfit, 'utf8')) : undefined;
const characters = [];
function runtime(id) {
  if (!args.runtime) return;
  const name = id.replace(/^metahuman-/, '');
  const basis = 'metahuman-' + name;
  characters.push({ id: name, recipe_file: 'recipes/' + basis + '.json' });
  return { dir: resolve(args.runtime), id: basis };
}
if (args.demo) {
  const compareOutfits = !!(args.wardrobe || args.runtime || custom) && !args.compare && !packing;
  const clothes = JSON.parse(readFileSync(join(here, 'demo-outfits.json')));
  const cast = JSON.parse(readFileSync(join(here, 'demo-cast.json')));
  if (args.only && !cast.some((member) => member.id === args.only)) {
    console.error('Choose a demo with --only ' + cast.map((member) => member.id).join('|'));
    process.exit(1);
  }
  for (const { id, face, edit, body, style } of cast) {
    if (args.only && id !== args.only) continue;
    const dir = join(out, id);
    mkdirSync(dir, { recursive: true });
    const pair = example(face, edit, body),
      file = join(dir, id + '.glb');
    const scratch = mkdtempSync(join(tmpdir(), 'study-rig-'));
    try {
      const reference = join(scratch, 'reference.glb'),
        pack = join(scratch, 'clips.glb');
      writeFileSync(reference, await bake(pair, 'mpfb-123'));
      const specs = ['walk', 'wave', 'crouch', 'standing-idle'].map((k) =>
        join(root, 'docs/motion/specs', k + '.motion.json'),
      );
      execFileSync(
        join(root, 'bin/studio'),
        [
          'motion',
          'bake',
          specs[0],
          '--clips',
          specs.join(','),
          '--rig',
          'mpfb-123',
          '--reference-rig',
          reference,
          '--skeleton-only',
          '--out',
          pack,
          '--no-diagnostics',
          '--json',
        ],
        { cwd: root },
      );
      const clips = readFileSync(pack);
      const outfit = custom ?? (args.wardrobe || args.runtime ? clothes[id] : undefined);
      const dressed = (n, compile = false) =>
        bake(pair, 'mpfb-123', { style, clips }, n, outfit, compile ? runtime(id) : undefined);
      if (packing) {
        for (const k of [15, 30]) {
          const src = await dressed(k * 1000, k === 15),
            base = join(dir, id + '_' + k + 'k');
          writeFileSync(base + '.glb', src);
          for (const profile of Object.keys(profiles)) {
            writeFileSync(base + '_' + profile + '.glb', await compress(src, profile));
          }
        }
      } else writeFileSync(file, await compress(await dressed(triangles, true), compression));
      if (compareOutfits) {
        const training = await bake(pair, 'mpfb-123', { style, clips }, triangles);
        writeFileSync(join(dir, id + '_training.glb'), await compress(training, compression));
      }
      writeFileSync(join(dir, id + '_clips.glb'), await compress(clips, packing ? undefined : compression));
      if (outfit) writeFileSync(join(dir, id + '.outfit.json'), JSON.stringify(outfit, null, 2) + '\n');
      writeFileSync(join(dir, id + '.character.json'), saveComparison(pair));
      writeFileSync(join(dir, id + '.face.json'), readFileSync(join(here, 'demo-weights.json')));
      if (args.compare)
        for (const k of budgets) {
          writeFileSync(join(dir, id + '_' + k + 'k.glb'), await compress(await dressed(k * 1000), compression));
        }
      console.log(packing ? dir : file);
    } finally {
      rmSync(scratch, { recursive: true });
    }
  }
  if (args.compare || packing || compareOutfits)
    await comparison(
      out,
      cast.filter((c) => !args.only || c.id === args.only),
      packing ? Object.keys(profiles) : undefined,
      compareOutfits,
    );
} else {
  const pair = recipe(readFileSync(args.recipe, 'utf8'));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(
    out,
    await compress(await bake(pair, args.rig, undefined, triangles, custom, runtime(args.id)), compression),
  );
  console.log(out);
}
if (args.runtime) {
  const base = resolve(args.runtime);
  execFileSync(
    join(root, 'bin/studio'),
    ['export-parahuman-data', '--overlay', '--source', join(base, 'source'), join(base, 'overlay'), '--json'],
    { cwd: root },
  );
  const manifest = { schema: 'parahuman-visual-cast/1', overlays: ['overlay'], expressions: true, characters };
  writeFileSync(join(base, 'cast.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(join(base, 'cast.json'));
}
