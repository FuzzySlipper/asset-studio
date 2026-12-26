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
if (
  (triangles !== undefined && (!Number.isSafeInteger(triangles) || triangles <= 0)) ||
  args.help ||
  !args.out ||
  Boolean(args.demo) === Boolean(args.recipe) ||
  (!args.demo && (args.only || args.compare || packing)) ||
  (args.compression !== undefined && !Object.hasOwn(profiles, args.compression)) ||
  (packing && (args.compare || args.compression || triangles !== undefined)) ||
  (args.compare && triangles !== undefined) ||
  (args.demo && args.rig !== 'mpfb-123') ||
  !['mpfb-123', 'mpfb-57-fps'].includes(args.rig)
) {
  console.log(
    'node game.mjs --recipe file.character.json --out actor.glb [--rig mpfb-123|mpfb-57-fps] [--triangles N] [--study DIR]\nnode game.mjs --demo --out DIR [--only id] [--triangles N | --compare | --compare-compression] [--study DIR]\nEither bake supports --compression ' +
      Object.keys(profiles).join('|') +
      '. Omit it for the original. --compare-compression generates all five presets at 15k and 30k.',
  );
  process.exit(args.help ? 0 : 1);
}
const study = resolve(args.study || join(root, 'workspace/metahuman-faces'));
const outfile = join(study, 'inputs/game-bake.mjs');
await build({ entryPoints: [join(here, 'game-bake.ts')], platform: 'node', format: 'esm', bundle: true, outfile });
const { baker, compress } = await import(pathToFileURL(outfile));
const { bake, example, recipe, saveComparison } = baker(root, study);
const out = resolve(args.out);
if (args.demo) {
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
      const dressed = (n) => bake(pair, 'mpfb-123', { style, clips }, n);
      if (packing) {
        for (const k of [15, 30]) {
          const src = await dressed(k * 1000),
            base = join(dir, id + '_' + k + 'k');
          writeFileSync(base + '.glb', src);
          for (const profile of Object.keys(profiles)) {
            writeFileSync(base + '_' + profile + '.glb', await compress(src, profile));
          }
        }
      } else writeFileSync(file, await compress(await dressed(triangles), args.compression));
      writeFileSync(join(dir, id + '_clips.glb'), await compress(clips, args.compression));
      writeFileSync(join(dir, id + '.character.json'), saveComparison(pair));
      writeFileSync(join(dir, id + '.face.json'), readFileSync(join(here, 'demo-weights.json')));
      if (args.compare)
        for (const k of budgets) {
          writeFileSync(join(dir, id + '_' + k + 'k.glb'), await compress(await dressed(k * 1000), args.compression));
        }
      console.log(packing ? dir : file);
    } finally {
      rmSync(scratch, { recursive: true });
    }
  }
  if (args.compare || packing)
    await comparison(
      out,
      cast.filter((c) => !args.only || c.id === args.only),
      packing ? Object.keys(profiles) : undefined,
    );
} else {
  const pair = recipe(readFileSync(args.recipe, 'utf8'));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, await compress(await bake(pair, args.rig, undefined, triangles), args.compression));
  console.log(out);
}
