import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { SkinnedMesh } from 'three';
import type { dressOutfit, Outfit } from './outfit';
import type { Body } from './character';
import type { Mesh as Shape } from './model';
import { bodyLevel } from './game-lod';
import { packGarmentCut, writeAspack } from '../../scripts/pack-garments';

export interface Runtime {
  dir: string;
  id: string;
}

/** Compile a fixed identity for ParahumanBundle::assemble. Garments are
 * fitted on the joined full skin before either level is selected. */
export async function writeRuntime(
  dataRoot: string,
  runtime: Runtime,
  skin: SkinnedMesh,
  fit: ReturnType<typeof dressOutfit>,
  outfit: Outfit,
  pack: Body['frame']['pack'],
  head: Shape,
  color: Uint8Array,
) {
  const { dir, id } = runtime;
  const prefix = join(dir, 'source/packs/metahuman', id);
  mkdirSync(join(dir, 'source/packs/metahuman'), { recursive: true });
  mkdirSync(join(dir, 'recipes'), { recursive: true });
  const { params, meshes, morph, fitted } = fit;
  const parts: Record<string, Uint8Array> = {};
  function add(key: string, data: ArrayBufferView) {
    parts[key] = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  add('base', morph.skinPositions);
  add('regions', pack.regions);
  add('skinTri', Uint16Array.from(pack.skinTri));
  add('skinIdx8', fitted.skinIdx8);
  add('skinW8', fitted.skinW8);
  const { landmarks: l, eyeL, eyeR } = morph;
  add(
    'face',
    Float32Array.from([...l.crown, ...l.jaw, ...l.noseTip, ...eyeL.center, eyeL.radius, ...eyeR.center, eyeR.radius]),
  );
  for (const [level, budget] of [
    ['medium', 24000],
    ['low', 10000],
  ] as const) {
    const { geometry: g, map } = await bodyLevel(skin, budget, pack, head);
    add(level + '.map', map);
    add(level + '.uv', g.attributes.uv.array);
    add(level + '.tri', Uint16Array.from(g.index!.array));
    for (const target of g.morphAttributes.position!) {
      add(
        level + '.' + target.name,
        Int16Array.from(target.array, (x) => Math.round(x * 100000)),
      );
    }
    g.dispose();
  }
  const size = 1024;
  add(
    'color',
    execFileSync(
      'ffmpeg',
      ['-loglevel', 'error', '-threads', '1', '-i', 'pipe:0', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'],
      { input: color, maxBuffer: size * size * 6 + 1024 },
    ),
  );
  const solvedSlots = packGarmentCut(dataRoot, prefix + '.garments.aspack', params, morph, {
    meshes,
    bones: fitted.bones,
  });
  writeAspack(prefix + '.runtime.aspack', { id, height: morph.heightM, bones: fitted.bones, axes: [], size }, parts);
  const { wardrobe, wardrobeTints, garmentTextures, garmentTints } = outfit;
  const selected = Object.fromEntries(
    Object.entries(params).filter(([key]) => key.startsWith('outfit.') || key.startsWith('style.')),
  );
  const recipe = {
    schema: 'parahuman/1',
    quality: 'medium',
    params: { ...selected, 'frame.basis': id, 'frame.height': morph.heightM, 'body.gender': params['body.gender'] },
    wardrobe,
    wardrobeTints,
    garmentTextures,
    garmentTints,
    solvedSlots,
  };
  writeFileSync(join(dir, 'recipes', id + '.json'), JSON.stringify(recipe, null, 2) + '\n');
}
