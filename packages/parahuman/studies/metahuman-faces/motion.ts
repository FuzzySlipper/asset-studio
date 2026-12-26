import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import { gunzipSync, strFromU8 } from 'fflate';
import { smooth, vector } from '../gnm-anatomy/geometry';
import type { Mesh } from './model';
import { contacts } from './contacts';

import { poses, type Pose } from './sequences';
export { neutral, type Pose } from './sequences';

interface JointRig {
  joints: [number, number, number, number][];
  channels: { product: [keyof Pose, number][]; rows: number[] }[];
  weights: number[];
}

export function animation(meshes: Mesh[], bytes: Uint8Array) {
  const { joints, channels, weights }: JointRig = JSON.parse(strFromU8(gunzipSync(bytes)));
  const eyes = meshes[0].anatomy!.eyes;
  const { lids, lips } = contacts(meshes);
  const rim = new Set(eyes.flatMap((e) => [...e.upper, ...e.lower]));
  const edgeWeights: number[] = [];
  const lipIds = new Set(meshes[0].anatomy!.seal),
    lipWeights: number[] = [];
  for (let i = 0; i < weights.length; i += 3) {
    if (rim.has(weights[i])) edgeWeights.push(weights[i], weights[i + 1], weights[i + 2]);
    if (lipIds.has(weights[i])) lipWeights.push(weights[i], weights[i + 1], weights[i + 2]);
  }
  const anchors = new WeakMap<Float32Array, Partial<Record<'FV' | 'MBP' | 'OO', Float32Array>>>();
  const euler = new Euler(0, 0, 0, 'ZYX');
  const bind: Quaternion[] = [];
  for (const [parent, x, y, z] of joints) {
    const q = new Quaternion().setFromEuler(euler.set(x, y, z));
    if (parent < bind.length) q.premultiply(bind[parent]);
    bind.push(q);
  }
  const inverse = bind.map((q) => q.clone().invert());
  const rot = joints.map(() => new Quaternion());
  const palette = joints.map(() => new Matrix4());
  const local = new Float64Array(joints.length * 6);
  const pivot = new Vector3(),
    pos = new Vector3(),
    shift = new Vector3();
  // Local Euler deltas are relative to the neutral DNA transforms.
  // Reconstruct each offset from the edited world-space joint centres,
  // so a moved socket or wider jaw carries its own animation pivots.
  function solve(rest: Float32Array, pose: Pose, influences: number[]) {
    local.fill(0);
    for (const { product, rows } of channels) {
      let weight = 1;
      for (const [key, scale] of product) weight *= Math.max(0, pose[key] * scale);
      if (!weight) continue;
      weight = Math.min(1, weight);
      for (let k = 0; k < rows.length; k += 2) local[rows[k]] += weight * rows[k + 1];
    }
    const points = rest.slice();
    for (let i = 0; i < joints.length; i++) {
      const [parent, x, y, z] = joints[i],
        j = 6 * i;
      pivot.fromArray(rest, i * 3);
      pos.copy(pivot);
      const q = rot[i].setFromEuler(euler.set(x + local[j + 3], y + local[j + 4], z + local[j + 5]));
      if (parent < i) {
        q.premultiply(bind[parent]).premultiply(rot[parent]);
        shift.fromArray(local, j).applyQuaternion(bind[parent]);
        pos.add(shift).applyMatrix4(palette[parent]);
      }
      q.multiply(inverse[i]);
      pos.toArray(points, i * 3);
      palette[i].makeRotationFromQuaternion(q).setPosition(pos.sub(pivot.applyQuaternion(q)));
    }
    // Add displacements rather than absolute positions. No renormalization
    // or truncation of the original LOD0 skin weights is needed.
    for (let k = 0; k < influences.length; k += 3) {
      const j = 3 * influences[k],
        m = palette[influences[k + 1]].elements,
        w = influences[k + 2];
      const x = rest[j],
        y = rest[j + 1],
        z = rest[j + 2];
      points[j] += w * (x * (m[0] - 1) + y * m[4] + z * m[8] + m[12]);
      points[j + 1] += w * (x * m[1] + y * (m[5] - 1) + z * m[9] + m[13]);
      points[j + 2] += w * (x * m[2] + y * m[6] + z * (m[10] - 1) + m[14]);
    }
    return points;
  }
  return function poseFace(rest: Float32Array, pose: Pose) {
    // Sample the three contacts on this rest shape once. Solving for the
    // final touch at an intermediate vowel would keep the lip stuck to
    // the teeth during release. Only the inner lip vertices are needed.
    let targets = anchors.get(rest);
    if (!targets) anchors.set(rest, (targets = {}));
    if (pose.bite) targets.FV ??= solve(rest, poses.FV, lipWeights);
    if (pose.seal) targets.MBP ??= solve(rest, poses.MBP, lipWeights);
    if (pose.round && pose.purse) targets.OO ??= solve(rest, poses.OO, lipWeights);
    // At the wide end of the jaw study let the lips part enough to
    // reveal the arches. Leave smaller speech openings independent.
    const stretch = smooth(0.48, 1, pose.jaw);
    if (stretch) pose = { ...pose, raise: pose.raise + 0.35 * stretch, drop: pose.drop + 0.16 * stretch };
    const open = pose.blink ? solve(rest, { ...pose, blink: 0 }, edgeWeights) : null;
    const points = solve(rest, pose, weights);
    const turns = eyes.map(({ joint, mesh }) => {
      const { offset, count } = meshes[mesh];
      for (let i = offset; i < offset + count; i++)
        pos
          .fromArray(rest, 3 * i)
          .applyMatrix4(palette[joint])
          .toArray(points, 3 * i);
      return { rotation: rot[joint].clone(), center: vector(points, joint) };
    });
    for (const [i, fit] of lids.entries()) fit(rest, points, turns[i], open ?? points, pose.blink);
    lips(points, pose, targets);
    return { points, turns };
  };
}
export type Animator = ReturnType<typeof animation>;
