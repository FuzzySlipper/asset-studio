// Adapt the joined, full-detail rest surface to Parahuman's fitting tools.
// UV splits are for painting. Cloth and scalp work on the welded points.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  garmentTargets,
  type GarmentTextureSlot,
  type GarmentTexturesIndex,
} from '../../../editors/src/parahuman-garments';
import { layOutGarment } from '../../../editors/src/parahuman-garment-uv';
import { dyeTintRgb01, parseHexRgb01 } from '../../../editors/src/parahuman-tint';
import { decodePng, encodePng } from '../../src/skin/png';
import { shoes } from '../../src/cloth/tailor';
import { buildRayGrid } from '../../src/kernel/cover';
import { shoeSurface } from './demo-style';
import {
  Box3,
  SkinnedMesh,
  Vector3,
  type Vector3Tuple,
  type BufferAttribute,
  type Material,
  MeshStandardMaterial,
} from 'three';
import { buildMpfbHuman } from '../../src/kernel/builder';
import type { BodyKernel } from '../../src/kernel/body-kernel';
import { buildLiveMpfbRig, refitLiveMpfbRig, type FittedMpfbSkeleton } from '../../src/kernel/rig';
import { DEFAULT_PARAMS, type HumanParams } from '../../src/params';
import { quantizeSkinWeightsMax4 } from '../../src/export';
import type { MorphEvaluation } from '../../src/kernel/types';
import type { Body } from './character';
import type { Mesh as Shape } from './model';

export interface Outfit {
  params: Partial<HumanParams>;
  wardrobe?: Record<string, string>;
  wardrobeTints?: Record<string, string>;
  garmentTextures?: Record<string, string>;
  garmentTints?: Record<string, string>;
}

function fittingSurface(body: Body, head: Shape, skin: SkinnedMesh, points: Float32Array, chin: number) {
  const { pack } = body.frame;
  const id = 'mh-study-' + body.build.frame;
  const { skinVerts: n, renderVerts, skinTri, uvMap, regions } = pack;
  const { position, normal, skinIndex, skinWeight } = skin.geometry.attributes;
  const bones = skin.skeleton.bones;
  const p = new Float32Array(3 * n),
    normals = new Float32Array(p.length);
  const skinIdx8 = new Uint16Array(8 * n),
    skinW8 = new Float32Array(8 * n);
  const skinIdx4 = new Uint16Array(4 * n),
    skinW4 = new Float32Array(4 * n);
  for (const [i, v] of uvMap.entries()) {
    for (let j = 0; j < 3; j++) {
      p[3 * v + j] = position.array[3 * i + j];
      normals[3 * v + j] = normal.array[3 * i + j];
    }
    for (let j = 0; j < 4; j++) {
      skinIdx8[8 * v + j] = skinIdx4[4 * v + j] = skinIndex.array[4 * i + j];
      skinW8[8 * v + j] = skinW4[4 * v + j] = skinWeight.array[4 * i + j];
    }
  }
  skin.updateMatrixWorld(true);
  const fitted: FittedMpfbSkeleton = {
    bones: bones.map((b) => ({
      name: b.name,
      parent: bones.indexOf(b.parent as typeof b),
      kind: 'main',
      world: b.matrixWorld.toArray(),
    })),
    skinIdx4,
    skinIdx8,
    skinW4,
    skinW8,
    scale: 1,
    knucklesMoved: [],
    breastInfluence: 0,
  };
  const joint = (name: string) => skin.skeleton.getBoneByName(name)!.getWorldPosition(new Vector3()).toArray();
  const box = new Box3().setFromBufferAttribute(position as BufferAttribute),
    size = box.getSize(new Vector3());
  const heightM = size.y;
  const lm: Record<string, Vector3Tuple> = Object.fromEntries(
    Object.entries(pack.landmarks).map(([k, pt]) => [
      k,
      new Vector3(...pt).multiplyScalar(body.frame.scale).toArray(),
    ]),
  );
  for (const [key, bone] of Object.entries({
    shoulder: 'upperarm',
    elbow: 'lowerarm',
    wrist: 'hand',
    hip: 'thigh',
    knee: 'calf',
    ankle: 'foot',
    toe: 'ball',
  }))
    for (const side of ['L', 'R']) lm[key + side] = joint(bone + '_' + side.toLowerCase());
  lm.pelvis = joint('pelvis');
  lm.chest = joint('spine_04');
  lm.spine = joint('spine_02');
  lm.neck = joint('neck_01');
  lm.head = joint('head');
  lm.crown = [0, box.max.y, lm.head[2]];
  lm.noseTip = new Vector3()
    .fromArray(points, 3 * head.anatomy!.nose)
    .applyMatrix4(body.world)
    .toArray();
  lm.jaw = new Vector3()
    .fromArray(points, 3 * chin)
    .applyMatrix4(body.world)
    .toArray();
  const morph: MorphEvaluation = {
    topology: { basisId: id, skinVerts: n, renderVerts, skinTri, regions },
    skinPositions: p,
    skinNormals: normals,
    renderPositions: position.array as Float32Array,
    renderNormals: normal.array as Float32Array,
    heightM,
    landmarks: lm,
    eyeL: { center: joint('eye.L'), radius: pack.eyeL.radius * body.frame.scale },
    eyeR: { center: joint('eye.R'), radius: pack.eyeR.radius * body.frame.scale },
    editLine: {
      kernel: id,
      totalSteps: 1,
      evaluatedSteps: 1,
      steps: [
        {
          stage: 'proportions',
          index: 0,
          label: 'Fitted character',
          params: {},
          targetsApplied: [],
          maxDisplacementMm: 0,
          bounds: { min: box.min.toArray(), max: box.max.toArray(), heightM, widthM: size.x, depthM: size.z },
        },
      ],
    },
  };
  const kernel: BodyKernel = {
    id,
    label: 'Fitted character',
    description: 'Character Study',
    capabilities: { supportedParams: new Set(), skinStrategy: 'external-maps', rigProfile: 'parahuman-mpfb-123-v1' },
    isReady: () => true,
    skinLayout: () => ({ ...pack, base: p }),
    evaluateMorph: () => morph,
    fitSkeleton: () => fitted,
    buildLiveRig: (rig, height) => buildLiveMpfbRig(rig, height, null),
    refitLiveRig: (live, rig, height) => refitLiveMpfbRig(live, rig, height, null),
    buildSkinGeometry: () => skin.geometry.clone(),
    attachExpressions: () => ({ ...skin.morphTargetDictionary }),
  };
  return { kernel, morph, fitted };
}

export function dressOutfit(
  body: Body,
  head: Shape,
  skin: SkinnedMesh,
  outfit: Outfit,
  points: Float32Array,
  chin: number,
) {
  const { kernel, morph, fitted } = fittingSurface(body, head, skin, points, chin);
  // A complete saved wardrobe recipe may have been authored on a different body.
  const style = Object.fromEntries(
    Object.entries(outfit.params).filter(
      ([key]) =>
        key.startsWith('outfit.') ||
        key.startsWith('style.') ||
        key === 'head.tusks' ||
        key === 'fantasy.tuskStyle' ||
        key === 'fantasy.horns' ||
        key === 'fantasy.hornSize' ||
        key === 'fantasy.hornColor' ||
        key === 'fantasy.skinMatch',
    ),
  );
  const params: HumanParams = {
    ...DEFAULT_PARAMS,
    ...style,
    'frame.basis': kernel.id,
    'frame.height': morph.heightM,
    'body.gender': body.build.frame.startsWith('f_') ? 0 : 1,
  };

  const bundle = buildMpfbHuman(
    params,
    'styled',
    { textures: false, seed: 1, castShadow: true, receiveShadow: true },
    { kernel, quality: 'medium', clothQuality: 'low' },
  );
  const meshes = bundle.surfaces.meshes;
  bundle.liveRig.skeleton.dispose();
  return { morph, fitted, params, meshes, map: body.frame.pack.uvMap };
}

// Only hide skin under the selected cut on the direct GLB. The runtime
// keeps its complete surface for the wardrobe fitter and boot cuts.
function coveredSkin(skin: SkinnedMesh, fit: ReturnType<typeof dressOutfit>, garments: SkinnedMesh[]) {
  const { morph, meshes } = fit;
  const cover = garments.filter(
    (m) => !m.name.includes('boots') && !m.name.includes('belt') && !m.name.endsWith('lining'),
  );
  const source = meshes['body.skin'].geometry.index!;
  if (!cover.length) {
    skin.geometry.setIndex(source.clone());
    return;
  }
  const grid = buildRayGrid(
    cover.map((m) => ({
      P: m.geometry.attributes.position.array as Float32Array,
      T: m.geometry.index!.array as Uint16Array | Uint32Array,
    })),
  );
  const p = morph.skinPositions,
    n = morph.skinNormals;
  const mask = morph.topology.regions.map((region, i) => {
    if (![0, 3, 4, 7, 8].includes(region)) return 0;
    const j = i * 3;
    return grid.cast(
      p[j] - 0.008 * n[j],
      p[j + 1] - 0.008 * n[j + 1],
      p[j + 2] - 0.008 * n[j + 2],
      n[j],
      n[j + 1],
      n[j + 2],
      0.09,
    )
      ? 1
      : 0;
  });
  // Retain a ring of skin behind every cuff, neckline and hem.
  const inside = mask.slice(),
    tri = morph.topology.skinTri;
  for (let k = 0; k < tri.length; k += 3) {
    const a = tri[k],
      b = tri[k + 1],
      c = tri[k + 2];
    if (!(mask[a] && mask[b] && mask[c])) inside[a] = inside[b] = inside[c] = 0;
  }
  const ids: number[] = [],
    index = source.array;
  const map = fit.map;
  for (let k = 0; k < index.length; k += 3) {
    const a = index[k],
      b = index[k + 1],
      c = index[k + 2];
    if (!(inside[map[a]] && inside[map[b]] && inside[map[c]])) ids.push(a, b, c);
  }
  skin.geometry.setIndex(ids);
}

export function finishOutfit(
  root: string,
  skin: SkinnedMesh,
  fit: ReturnType<typeof dressOutfit>,
  outfit: Outfit,
  garmentMaps: Map<Material, Uint8Array>,
  triangles?: number,
) {
  const { meshes, params } = fit;
  if (outfit.garmentTextures) {
    const dir = join(root, 'garments');
    const index: GarmentTexturesIndex = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
    for (const slot of ['top', 'bottom', 'cloak', 'armor'] as GarmentTextureSlot[]) {
      const id = outfit.garmentTextures[slot];
      if (!id) continue;
      const entry = index.textures.find((e) => e.id === id && e.slot === slot);
      if (!entry) {
        console.warn('Missing garment paint ' + slot + '/' + id);
        continue;
      }
      let bytes: Uint8Array = readFileSync(join(dir, entry.file));
      const color = entry.tintable
        ? parseHexRgb01(
            outfit.garmentTints?.[slot] ??
              params[`outfit.${slot}Color`] ??
              entry.defaultTint ??
              '',
          )
        : null;
      if (color) {
        const im = decodePng(bytes);
        if (im.channels >= 3)
          for (let i = 0; i < im.data.length; i += im.channels) {
            const dye = dyeTintRgb01(im.data[i] / 255, im.data[i + 1] / 255, im.data[i + 2] / 255, ...color);
            im.data.set(
              dye.map((c) => Math.round(c * 255)),
              i,
            );
          }
        bytes = encodePng(im);
      }
      for (const m of garmentTargets({ params, meshes }, slot)) {
        layOutGarment(meshes, m, entry);
        const mat = m.material as MeshStandardMaterial;
        mat.color.set(0xffffff);
        garmentMaps.set(mat, bytes);
      }
    }
  }
  const cloth: SkinnedMesh[] = [];
  const ids = new Map(skin.skeleton.bones.map((b, i) => [b.name, i]));
  for (const m of new Set(Object.values(meshes))) {
    if (!(m instanceof SkinnedMesh) || m.name === 'body.skin') continue;
    const form = shoes.get(m.geometry);
    if (triangles && triangles < 12000 && /^garment\.boots\.(lining|laces)$/.test(m.name)) continue;
    const geo = form && triangles && triangles < 50000 ? shoeSurface(form, ids) : quantizeSkinWeightsMax4(m.geometry);
    const si = geo.getAttribute('skinIndex');
    if (si) {
      let valid = true;
      for (let k = 0; k < si.array.length; k++) {
        if ((si.array[k] as number) >= skin.skeleton.bones.length) {
          valid = false;
          break;
        }
      }
      if (!valid) continue;
    }
    geo.deleteAttribute('uv_v1');
    const part = new SkinnedMesh(geo, m.material);
    part.name = m.name;
    part.bind(skin.skeleton);
    skin.add(part);
    if (m.name.startsWith('garment.')) cloth.push(part);
  }
  coveredSkin(skin, fit, cloth);
}
