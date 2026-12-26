import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { packGame, type Profile } from './game-pack';
import { join } from 'node:path';
import '../../test/node-file-reader';
import { loadSource } from '../gnm-anatomy/library';
import { decode as decodeBody } from '../gnm-anatomy/model';
import { decode, topology, type Catalog } from './pack';
import { evaluate, keys, looks, pads, skin } from './model';
import { animation } from './motion';
import {
  bodyFor,
  fitted,
  library,
  loadComparison,
  resolveTissue,
  saveComparison,
  type Comparison,
} from './character';
import { exportCharacter } from './character-export';
import { eyePositions, type GameRig } from './game-rig';
import { uniform, type Uniform } from './demo-style';
import { demoMotion } from './demo-motion';
import { dressOutfit, finishOutfit, type Outfit } from './outfit';
import { writeRuntime, type Runtime } from './runtime';
import type { Material, SkinnedMesh } from 'three';

export async function compress(source: Uint8Array, profile?: Profile) {
  if (!profile) return source;
  const input =
    source.buffer instanceof ArrayBuffer && !source.byteOffset && source.byteLength === source.buffer.byteLength
      ? source.buffer
      : Uint8Array.from(source).buffer;
  const result = await packGame(input, profile, async (jpeg, width, height, quality) => {
    try {
      return execFileSync(
        'cwebp',
        [
          '-quiet',
          '-m',
          '4',
          '-q',
          String(quality),
          '-sharp_yuv',
          '-resize',
          String(width),
          String(height),
          '-o',
          '-',
          '--',
          '-',
        ],
        { input: jpeg, maxBuffer: width * height * 4 },
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      console.warn('cwebp not found. Keeping the original JPEG.');
      return null;
    }
  });
  return new Uint8Array(result);
}

export function baker(root: string, study: string) {
  const inputs = join(study, 'inputs');
  const dataRoot = join(root, 'packages/parahuman-data');
  const read = (file: string) => readFileSync(join(inputs, file));
  const catalog: Catalog = {
    ...JSON.parse(read('catalog.json').toString()),
    registration: JSON.parse(read('skin/attachments.json').toString()),
    rigs: JSON.parse(read('game-rigs.json').toString()),
  };
  const meshes = topology(read('topology.gz')),
    reg = skin(meshes[0]),
    animate = animation(meshes, read('motion.gz'));
  const builds = library(Object.keys(catalog.registration.transforms));
  function recipe(text: string) {
    const pair = loadComparison(text, catalog.names, catalog.registration);
    // Exporting a different character in place of a missing slot A
    // would silently substitute the wrong body in a project's cast.
    if (!pair?.bodies[0]) throw Error('Game export needs a character recipe with a fitted body in A.');
    return pair;
  }
  function example(face: string, edit: string, id: string) {
    const body = builds.find((b) => b.key === id)!;
    const r = looks[edit];
    return recipe(
      saveComparison({
        first: face,
        second: face,
        recipe: r,
        bodies: [body, body],
        automatic: keys(pads).filter((k) => !r[k]),
        texturing: true,
      }),
    );
  }
  async function bake(
    pair: Comparison,
    profile: GameRig,
    cast?: { style: Uniform; clips: Uint8Array },
    triangles?: number,
    outfit?: Outfit,
    runtime?: Runtime,
  ) {
    const { first: name } = pair,
      build = pair.bodies[0]!;
    const frame = decodeBody(loadSource(join(dataRoot, '.bodies'), build.frame), build.frame);
    const body = bodyFor(frame, build, catalog.registration);
    const f = decode(catalog, meshes, name, read(name + '.gz'), read(name + '.light.gz'));
    const r = resolveTissue(pair.recipe, new Set(pair.automatic), build);
    const face = fitted(f, body, catalog.registration, meshes[0]);
    const { points } = evaluate(reg, face, r);
    const maps = pair.texturing
      ? {
          colorBytes: read('skin/' + name + '.color.jpg'),
          normalBytes: read('skin/' + name + '.normal.jpg'),
          dentalBytes: read('skin/dental.jpg'),
        }
      : undefined;
    let demo;
    const garmentMaps = new Map<Material, Uint8Array>();
    if (outfit) {
      const motion = cast ? await demoMotion(cast.clips, meshes[1].name) : undefined;
      demo = async (skin: SkinnedMesh) => {
        const fit = dressOutfit(body, meshes[0], skin, outfit, points, catalog.markers.chin);
        if (runtime)
          await writeRuntime(
            dataRoot,
            runtime,
            skin,
            fit,
            outfit,
            body.frame.pack,
            meshes[0],
            maps?.colorBytes ?? read('skin/' + name + '.color.jpg'),
          );
        finishOutfit(dataRoot, skin, fit, outfit, garmentMaps, triangles);
        return motion?.(skin) ?? [];
      };
    } else if (cast && maps) {
      const dress = await uniform(
        dataRoot,
        cast.style,
        body,
        eyePositions(body, meshes[0], points),
        maps,
        meshes[0].anatomy!.brows,
        triangles,
      );
      const motion = await demoMotion(cast.clips, meshes[1].name);
      demo = (skin: SkinnedMesh) => {
        dress(skin);
        return motion(skin);
      };
    }
    return new Uint8Array(
      await exportCharacter(meshes, points, name, r, body, maps, animate, undefined, {
        profile,
        triangles,
        template: catalog.rigs,
        garmentMaps,
        demo,
      }),
    );
  }
  return { bake, example, recipe, saveComparison };
}
