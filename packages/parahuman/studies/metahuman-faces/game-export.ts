import {
  BufferAttribute,
  BufferGeometry,
  Mesh,
  SkinnedMesh,
  Vector3,
  type AnimationClip,
  type Material,
  type Skeleton,
} from 'three';
import type { Body } from './character';
import type { Mesh as Shape } from './model';
import type { Animator } from './motion';
import { neutral } from './sequences';
import { gameRig, eyePositions, limbRoot, type GameRig, type GameTemplate } from './game-rig';
import { smooth } from '../gnm-anatomy/geometry';

export interface GameExport {
  garmentMaps?: Map<Material, Uint8Array>;
  profile: GameRig;
  template: GameTemplate;
  triangles?: number;
  demo?: (skin: SkinnedMesh) => AnimationClip[] | Promise<AnimationClip[]>;
}

// The Engine applies morph weights on skinned primitives. Both dental
// targets therefore ride the head and share the skin's mouth target names.
function rigid(mesh: Mesh, joint: number, skeleton: Skeleton) {
  const geo = mesh.geometry,
    n = geo.getAttribute('position').count;
  const indices = new Uint16Array(n * 4),
    weights = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    indices[4 * i] = joint;
    weights[4 * i] = 1;
  }
  geo.setAttribute('skinIndex', new BufferAttribute(indices, 4));
  geo.setAttribute('skinWeight', new BufferAttribute(weights, 4));
  const part = new SkinnedMesh(geo, mesh.material);
  part.name = mesh.name;
  part.bind(skeleton);
  return part;
}

function expressions(
  body: Body,
  shapes: Shape[],
  points: Float32Array,
  animate: Animator,
  skin: SkinnedMesh,
  mouth: SkinnedMesh,
) {
  const [head, dental] = shapes;
  const map = body.frame.pack.uvMap;
  const v = new Vector3(),
    rest = new Vector3();
  const delta = (ids: Uint16Array | Uint32Array, shape: Shape, posed: Float32Array, name: string, side: number) => {
    const data = new Float32Array(ids.length * 3);
    for (let i = 0; i < ids.length; i++) {
      if (ids[i] >= shape.count) continue;
      const j = (shape.offset + ids[i]) * 3;
      const strength = side ? smooth(-9, 9, side * points[j]) : 1;
      if (strength === 0) continue;
      rest.fromArray(points, j).applyMatrix4(body.world);
      v.fromArray(posed, j)
        .applyMatrix4(body.world)
        .sub(rest)
        .multiplyScalar(strength)
        .toArray(data, i * 3);
    }
    const target = new BufferAttribute(data, 3);
    target.name = name;
    return target;
  };
  const blink = animate(points, { ...neutral, blink: 1 }).points;
  const skinTargets = [delta(map, head, blink, 'blink_L', 1), delta(map, head, blink, 'blink_R', -1)];
  const mouthTargets: BufferAttribute[] = [];
  // Keep a restrained talking range. The two mouth channels may be
  // layered together by a portrait or driven by an audio envelope.
  for (const [name, pose] of [
    ['mouth_open', { ...neutral, jaw: 0.31, raise: 0.16, drop: 0.08 }],
    ['mouth_oh', { ...neutral, jaw: 0.06, round: 0.68, purse: 0.74, narrow: 0.55, toward: 0.36 }],
  ] as const) {
    const p = animate(points, pose).points;
    skinTargets.push(delta(map, head, p, name, 0));
    mouthTargets.push(delta(dental.map, dental, p, name, 0));
  }
  for (const [mesh, targets] of [
    [skin, skinTargets],
    [mouth, mouthTargets],
  ] as const) {
    mesh.geometry.morphTargetsRelative = true;
    mesh.geometry.morphAttributes.position = targets;
    mesh.updateMorphTargets();
  }
}

// First-person clips translate upper arms and thighs for camera-space
// contact. A connected torso would stretch, so cut the actual viewmodel
// down to the four limbs and prune unreferenced vertices too.
function limbs(geometry: BufferGeometry, body: Body) {
  const { regions, uvMap, tri } = body.frame.pack;
  const out = new BufferGeometry();
  const remap = new Map<number, number>(),
    index: number[] = [];
  const limb = (i: number) => limbRoot(regions[uvMap[i]]);
  for (let i = 0; i < tri.length; i += 3) {
    const root = limb(tri[i]);
    if (!root || limb(tri[i + 1]) !== root || limb(tri[i + 2]) !== root) continue;
    for (let j = i; j < i + 3; j++) {
      const id = tri[j];
      if (!remap.has(id)) remap.set(id, remap.size);
      index.push(remap.get(id)!);
    }
  }
  for (const [key, attr] of Object.entries(geometry.attributes)) {
    const size = attr.itemSize;
    const data = key === 'skinIndex' ? new Uint16Array(size * remap.size) : new Float32Array(size * remap.size);
    for (const [old, id] of remap) for (let k = 0; k < size; k++) data[id * size + k] = attr.array[old * size + k];
    out.setAttribute(key, new BufferAttribute(data, size));
  }
  out.setIndex(index);
  return out;
}

export function prepareGame(
  game: GameExport,
  body: Body,
  shapes: Shape[],
  points: Float32Array,
  skin: SkinnedMesh,
  parts: Mesh[],
  animate: Animator,
) {
  const pivots = eyePositions(body, shapes[0], points);
  const rig = gameRig(game.template, game.profile, body.frame, body.surface, pivots);
  const eyeAnchorRest = pivots[0].clone().lerp(pivots[1], 0.5).toArray();
  Object.assign(skin.userData, { rigProfile: game.profile, eyeAnchorRest });
  skin.remove(skin.skeleton.bones[0]);
  skin.add(rig.root);
  skin.geometry.setAttribute('skinIndex', rig.joints);
  skin.geometry.setAttribute('skinWeight', rig.weights);
  skin.bind(rig.skeleton);
  const fps = game.profile === 'mpfb-57-fps';
  if (fps) skin.geometry = limbs(skin.geometry, body);
  else {
    const [teeth, l, r] = parts.map((m, i) =>
      rigid(m, rig.indices.get(['head', 'eye.L', 'eye.R'][i])!, rig.skeleton),
    );
    // The simple game material lacks the viewer's shadow under the lid.
    // Reduce sclera glare and let the upper rim shade the iris.
    for (const [side, eye] of [l, r].entries()) {
      const color = eye.geometry.getAttribute('color'),
        pos = eye.geometry.getAttribute('position');
      for (let i = 0; i < color.count; i++) {
        const shade = 0.63 - 0.36 * smooth(0.0005, 0.006, pos.getY(i) - pivots[side].y);
        color.setXYZ(i, color.getX(i) * shade, color.getY(i) * shade, color.getZ(i) * shade);
      }
    }
    skin.add(teeth, l, r);
    expressions(body, shapes, points, animate, skin, teeth);
  }
  skin.updateMatrixWorld(true);
  return () => {
    if (fps) skin.geometry.dispose();
    rig.skeleton.dispose();
  };
}
