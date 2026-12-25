import { BufferAttribute, Mesh, SkinnedMesh, Vector3, BufferGeometry } from 'three';
import {
  EXPRESSION_NAMES,
  getSkinnedVertex8,
  initExternalBodyPackFromUrl,
  initMpfbPacksFromUrl,
  type ExpressionName,
  type HumanModel,
} from '@asset-studio/parahuman';
import { bakeRelief, partOf, unit, Part, posedSurface } from '@asset-studio/parahuman/relief';
import { reducePart, reductionReady } from '../../../../parahuman/src/kernel/reduction';
import { buildParahumanFromRecipe, type ParahumanRecipeInput } from '../../../src/parahuman-recipe-loader';
import { fitWaist, hemHeight } from '../tailored';
import { binding, walkCycle } from '../motion';
import original from '../villager.json';
import fit from '../gnm.json';

type NamedRecipe = ParahumanRecipeInput & { name?: string };
const innkeeper: NamedRecipe = {
  ...original,
  name: 'Innkeeper',
  wardrobe: { ...original.wardrobe, belt: '' },
  params: { ...original.params, ...fit, 'outfit.belt': 'none' },
} as NamedRecipe;

// Keep the old study's waist-length cut on its control only.
function tailor(mesh: Mesh, g: BufferGeometry) {
  const skirt = mesh.name === 'garment.skirt';
  if (!skirt && mesh.name !== 'garment.tunic') return;
  const p = g.attributes.position as BufferAttribute;
  fitWaist(p, skirt);
  if (!skirt) {
    const keep: number[] = [];
    for (let j = 0; j < (g.index?.count ?? p.count); j += 3) {
      const face = [0, 1, 2].map((k) => (g.index ? g.index.getX(j + k) : j + k));
      if (face.some((i) => p.getY(i) > hemHeight(p.getX(i), p.getZ(i)))) keep.push(...face);
    }
    g.setIndex(keep);
    for (let i = 0; i < p.count; i++) p.setY(i, Math.max(p.getY(i), hemHeight(p.getX(i), p.getZ(i))));
  }
  g.computeVertexNormals();
}

// UV seams should not turn into cracks when the envelope expands. Retain
// a source vertex for each surviving point to recover its facial targets.
function weld(g: BufferGeometry) {
  const positions: number[] = [],
    source: number[] = [],
    indices: number[] = [];
  const p = g.attributes.position;
  const vertices = new Map<string, number>();
  for (let j = 0; j < (g.index?.count ?? p.count); j++) {
    const i = g.index ? g.index.getX(j) : j;
    const xyz = [p.getX(i), p.getY(i), p.getZ(i)];
    const key = xyz.map((v) => Math.round(v * 1e6)).join('/');
    let id = vertices.get(key);
    if (id === undefined) {
      id = source.length;
      positions.push(...xyz);
      source.push(i);
      vertices.set(key, id);
    }
    indices.push(id);
  }
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(Float32Array.from(positions), 3));
  geo.setAttribute('source', new BufferAttribute(Uint32Array.from(source), 1));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  geo.userData.faceAnchors = g.userData.faceAnchors;
  return geo;
}

// Recover both the rig and the expression targets from each surviving
// source vertex, in the same portrait pose as the baked relief.
function previewMesh(human: HumanModel, full = false) {
  const jawHeight = human.getLandmarkWorld('jaw.L').y - 0.025;
  const skeleton = human.skeleton.skeleton;
  const vertices: number[][] = [],
    indices: number[] = [];
  const morphs: Partial<Record<ExpressionName, number[]>> = {};
  function add(mesh: Mesh, g: BufferGeometry) {
    const part = partOf(mesh.name);
    const weights = binding(mesh, skeleton, jawHeight);
    const welded = full ? g : weld(g);
    const target = [1550, 5600, 2150, 580, 112, 130][part];
    const simple = full ? g : reducePart(welded, target);
    const offset = vertices.length;
    const origin = (i: number) => {
      const j = full ? i : simple.attributes.source.getX(i);
      return g.attributes.sourceVertex?.getX(j) ?? j;
    };
    const { position: p, normal: n } = simple.attributes;
    for (let i = 0; i < p.count; i++)
      vertices.push(
        [
          p.getX(i),
          p.getY(i),
          p.getZ(i),
          n.getX(i),
          n.getY(i),
          n.getZ(i),
          part,
          ...weights(p.getY(i), origin(i), null, p.getX(i), p.getZ(i)),
        ].map((v) => +v.toFixed(6)),
      );
    if (simple.index) for (const i of simple.index.array) indices.push(i + offset);
    else for (let i = 0; i < p.count; i++) indices.push(i + offset);
    if (mesh.morphTargetDictionary && mesh.geometry.morphAttributes.position) {
      const posed = mesh.clone(false);
      const testGeometry = mesh.geometry.clone();
      posed.geometry = testGeometry;
      const point = new Vector3(),
        neutral = new Vector3();
      for (const key of EXPRESSION_NAMES) {
        const a = mesh.geometry.morphAttributes.position[mesh.morphTargetDictionary[key]];
        if (!a) continue;
        const attr = a.clone();
        if (mesh.geometry.morphTargetsRelative) {
          const base = mesh.geometry.attributes.position;
          for (let i = 0; i < attr.count; i++)
            attr.setXYZ(
              i,
              attr.getX(i) + base.getX(i),
              attr.getY(i) + base.getY(i),
              attr.getZ(i) + base.getZ(i),
            );
        }
        testGeometry.setAttribute('position', attr);
        const deltas = (morphs[key] ??= []);
        for (let i = 0; i < p.count; i++) {
          const j = origin(i);
          if (posed instanceof SkinnedMesh) getSkinnedVertex8(posed, j, point);
          else point.fromBufferAttribute(attr, j);
          point.applyMatrix4(mesh.matrixWorld).sub(neutral.fromBufferAttribute(p, i));
          if (point.lengthSq() > 1e-11) deltas.push(offset + i, ...point.toArray().map((v) => +v.toFixed(6)));
        }
      }
      testGeometry.dispose();
    }
    if (simple !== welded) simple.dispose();
    if (!full) welded.dispose();
  }
  return { add, data: { vertices, indices, morphs } };
}

export interface SurfaceStudy {
  params: Record<string, number>;
  prepare?: (mesh: Mesh, g: BufferGeometry) => void;
  capture: (mesh: Mesh, g: BufferGeometry) => void;
}
export async function bake(
  input?: NamedRecipe,
  study?: SurfaceStudy,
  dress?: (human: HumanModel) => SurfaceStudy['prepare'],
) {
  const recipe =
    input ?? (study ? { ...innkeeper, params: { ...innkeeper.params, ...study.params } } : innkeeper);
  await initMpfbPacksFromUrl('/packs');
  if (recipe.params?.['frame.basis'] === 'gnm') await initExternalBodyPackFromUrl('/packs/bases/gnm.aspack');
  await reductionReady;
  const { human, warnings, appliedWardrobe, appliedTextures } = await buildParahumanFromRecipe(recipe, {
    pose: 'portrait',
    wardrobeUrl: '/wardrobe',
    garmentsUrl: '/garments',
    facesUrl: '/faces',
  });
  const name = recipe.name ?? recipe.preset ?? 'Parahuman';
  console.log(name, human.basis, appliedWardrobe.join(), appliedTextures.join(), warnings.join());
  try {
    human.setPose({
      portrait: {
        armsL: -24,
        armsR: -21,
        armPitchL: -2,
        armPitchR: -10,
        elbowFlexL: 7,
        elbowFlexR: -4,
        handCurl: 0.31,
        fingerSpread: 0.4,
        legs: -1,
        toeOut: 9,
      },
    });
    human.root.updateMatrixWorld(true);
    const fitCostume = dress?.(human);
    const mesh = previewMesh(human);
    const raw = study ? previewMesh(human, true) : undefined;
    function source(object: Mesh, g: BufferGeometry) {
      study?.capture(object, g);
      raw?.add(object, g);
    }
    const field = bakeRelief(human, {
      eyeColor: human.params['style.eyeColor'],
      browColor: recipe.faceLayers?.browColor,
      prepare(object, g) {
        if (!input) tailor(object, g);
        fitCostume?.(object, g);
        study?.prepare?.(object, g);
        mesh.add(object, g);
        if (study) source(object, g);
      },
    });
    // The relief layer draws animated irises as ink. The ordinary
    // surface comparison keeps Parahuman's original eye geometry.
    if (study) {
      human.root.traverseVisible((o) => {
        if (o instanceof Mesh && /^(iris|pupil)\./.test(o.name)) {
          const g = posedSurface(o);
          source(o, g);
          g.dispose();
        }
      });
    }
    if (!input) {
      // Match the petrol-blue recoloring in the first comparison.
      for (const row of field.rows) {
        const [x, y, z, , part, r, g, b] = row;
        if (part !== Part.Cloth || y * unit < hemHeight(x * unit, z * unit)) continue;
        if (Math.abs(x) > 34 && Math.abs(x) < 55 && y > 273 && y < 315 && r > g && g > b * 0.93)
          row.splice(5, 3, r * 0.2, r * 0.54, r * 0.61);
        else if (r > g * 1.45 && b > g * 0.79)
          row.splice(5, 3, g * 0.7 + b * 0.23, r * 0.83 + g * 0.23, r * 0.91 + b * 0.25);
      }
    }
    console.log(
      name,
      field.rows.length,
      'samples',
      mesh.data.indices.length / 3,
      'triangles',
      JSON.stringify(field.face),
    );
    const bones = human.skeleton.skeleton.bones;
    const joint = (key: 'head' | 'neck') => {
      const bone = human.skeleton.bones.get(key)!;
      return { id: bones.indexOf(bone), pivot: bone.getWorldPosition(new Vector3()).toArray() };
    };
    const head = joint('head'),
      neck = joint('neck');
    const walk = await walkCycle(human);
    return { name, basis: human.basis, field, mesh: mesh.data, raw: raw?.data, head, neck, walk };
  } finally {
    human.dispose();
  }
}
export type Character = Awaited<ReturnType<typeof bake>>;
