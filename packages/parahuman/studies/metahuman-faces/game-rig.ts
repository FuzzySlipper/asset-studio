import { Bone, BufferAttribute, Matrix4, Skeleton, Vector3 } from 'three';
import type { Surface, Frame } from '../gnm-anatomy/model';
import type { Mesh } from './model';
import type { Body } from './character';

export type GameRig = 'mpfb-123' | 'mpfb-57-fps';
type Joint = { name: string; parent: string | null };
export interface GameTemplate {
  standard: (Joint & { world: number[] })[];
  fps: readonly Joint[];
}
type Influence = [number, number];

// Collapse passive joints into the animated chains. A half-angle helper
// shares its load across the bend. The metacarpals follow the palm, not
// the curling fingers. The ball of the foot carries all the toe segments.
function influences(frame: Frame, indices: Map<string, number>) {
  const bones = frame.pack.bones;
  const redirects: Influence[][] = [];
  for (const { name, parent } of bones) {
    const side = name.slice(-2);
    const split = (a: string, b: string, w: number): Influence[] => [
      [indices.get(a)!, 1 - w],
      [indices.get(b)!, w],
    ];
    const limb = (a: string, b: string, w: number) => split(a + side, b + side, w);
    let list: Influence[];
    // The lower-arm and calf twist numbers run in opposite directions.
    const id = indices.get(
      name.replace(/^(lowerarm|calf)_twist_0([12])_/, (_, region, n) => region + '_twist_0' + (3 - Number(n)) + '_'),
    );
    if (name === 'spine_05') list = [[indices.get('spine_04')!, 1]];
    else if (name === 'spine_04') list = split('spine_03', 'spine_04', 0.32);
    else if (name === 'neck_02') list = split('neck_01', 'head', 0.5);
    else if (id !== undefined) list = [[id, 1]];
    else if (/^upperarm_(in|out|fwd|bck)_/.test(name)) list = limb('clavicle', 'upperarm', 0.57);
    else if (/^lowerarm_(in|out|fwd|bck)_/.test(name)) list = limb('upperarm', 'lowerarm', 0.55);
    else if (/^calf_knee/.test(name)) list = limb('thigh', 'calf', 0.5);
    else if (/^thigh_(in|out|fwd|bck)_/.test(name))
      list = split('pelvis', 'thigh' + side, name.includes('lwr') ? 0.83 : 0.48);
    else if (name.startsWith('ankle_')) list = limb('calf', 'foot', 0.56);
    else if (name.startsWith('wrist_')) list = limb('lowerarm_twist_02', 'hand', 0.55);
    else if (name.includes('_half_')) {
      const joint = bones[parent],
        base = bones[joint.parent];
      list = split(indices.has(base.name) ? base.name : 'hand' + side, joint.name, 0.5);
    } else list = redirects[parent] ?? [[indices.get('pelvis')!, 1]];
    redirects.push(list);
  }
  return redirects;
}

// Body regions come in L/R pairs for arm, hand, leg and foot.
const roots = ['upperarm_l', 'upperarm_r', 'upperarm_l', 'upperarm_r', 'thigh_l', 'thigh_r', 'thigh_l', 'thigh_r'];
export function limbRoot(region: number): string | undefined {
  return roots[region - 3];
}

function transfer(frame: Frame, indices: Map<string, number>, fpsBones?: Bone[]) {
  const { pack } = frame;
  const slots = influences(frame, indices);
  // In first person each limb translates independently. The cut edge
  // must follow its moving root, even where the full skin blends with
  // the pelvis, clavicle or spine.
  const owners = new Map<number, number>();
  if (fpsBones)
    for (const name of new Set(roots)) {
      const id = indices.get(name)!;
      fpsBones[id].traverse((b) => owners.set(indices.get(b.name)!, id));
    }
  const js = pack.skinIdx12 ?? pack.skinIdx8,
    ws = pack.skinW12 ?? pack.skinW8,
    stride = js.length / pack.skinVerts;
  const ids = new Uint16Array(4 * pack.skinVerts),
    weights = new Float32Array(ids.length);
  // Coalesce the original 12 influences before choosing the strongest
  // four. Tiny negative residuals in the f_med_unw fingers have no vote.
  const sums = new Float64Array(indices.size);
  const active: number[] = [];
  for (let v = 0; v < pack.skinVerts; v++) {
    const name = fpsBones && limbRoot(pack.regions[v]);
    const root = name ? indices.get(name) : undefined;
    for (let j = v * stride; j < (v + 1) * stride; j++)
      if (ws[j] > 0) {
        for (const [joint, factor] of slots[js[j]]) {
          const id = root !== undefined && owners.get(joint) !== root ? root : joint;
          if (!sums[id]) active.push(id);
          sums[id] += factor * ws[j];
        }
      }
    active.sort((a, b) => sums[b] - sums[a]);
    const n = Math.min(4, active.length);
    let sum = 0;
    for (let k = 0; k < n; k++) sum += sums[active[k]];
    for (let k = 0; k < n; k++) {
      ids[4 * v + k] = active[k];
      weights[4 * v + k] = sums[active[k]] / sum;
    }
    for (const id of active) sums[id] = 0;
    active.length = 0;
  }
  const lookup = (i: number) => pack.uvMap[i >> 2] * 4 + (i % 4);
  const length = pack.uvMap.length * 4;
  return {
    joints: new BufferAttribute(
      Uint16Array.from({ length }, (_, i) => ids[lookup(i)]),
      4,
    ),
    weights: new BufferAttribute(
      Float32Array.from({ length }, (_, i) => weights[lookup(i)]),
      4,
    ),
  };
}

// Preserve the fitted skin in metres. Target axes and parent order come
// from Motion Builder, but the joint centres come from this character.
export function gameRig(template: GameTemplate, profile: GameRig, frame: Frame, surface: Surface, eyes: Vector3[]) {
  const spec = profile === 'mpfb-123' ? template.standard : template.fps;
  const indices = new Map(spec.map(({ name }, i) => [name, i]));
  const source = new Map(surface.bones.map((b) => [b.name, new Vector3().fromArray(b.world, 12)]));
  const reference = new Map(template.standard.map((b) => [b.name, new Matrix4().fromArray(b.world)]));
  const target = new Map<string, Matrix4>();
  const position = (name: string): Vector3 => {
    if (name === 'eye.L' || name === 'eye.R') return eyes[name === 'eye.L' ? 0 : 1].clone();
    // The upper chest on the four-spine profile is the clavicle parent.
    if (name === 'spine_04') return source.get('spine_05')!.clone();
    const key = name.replace(
      /^(lowerarm|calf)_twist_0([12])_/,
      (_, region, n) => region + '_twist_0' + (3 - Number(n)) + '_',
    );
    if (source.has(key)) return source.get(key)!.clone();
    // Additional MPFB correction sockets retain their relative placement.
    const parent = spec[indices.get(name)!].parent!;
    return new Vector3()
      .setFromMatrixPosition(reference.get(name)!)
      .sub(new Vector3().setFromMatrixPosition(reference.get(parent)!))
      .multiplyScalar(frame.height / 1.7)
      .add(position(parent));
  };
  for (const { name } of spec) target.set(name, reference.get(name)!.clone().setPosition(position(name)));
  const bones = spec.map(({ name, parent }) => {
    const node = new Bone();
    node.name = name;
    const local = target.get(name)!.clone();
    if (parent) local.premultiply(target.get(parent)!.clone().invert());
    local.decompose(node.position, node.quaternion, node.scale);
    node.scale.setScalar(1);
    node.quaternion.normalize();
    return node;
  });
  for (const [i, { parent }] of spec.entries()) if (parent) bones[indices.get(parent)!].add(bones[i]);
  const root = bones[0];
  root.updateMatrixWorld(true);
  return {
    root,
    skeleton: new Skeleton(bones),
    indices,
    ...transfer(frame, indices, profile === 'mpfb-57-fps' ? bones : undefined),
  };
}

export function eyePositions(body: Body, head: Mesh, points: Float32Array) {
  return head.anatomy!.eyes.map((e) => new Vector3().fromArray(points, e.joint * 3).applyMatrix4(body.world));
}
