// MotionBricks' SOMA-30 world-space tensor order. Metres, Y up, +Z forward.
import { readFileSync } from 'node:fs';
import { Euler, Matrix4, Quaternion as Q, Vector3 as V } from 'three';

import { SOMA_30_JOINT_NAMES as joints, SOMA_30_DEFAULT_PARENTS as parents } from '../../src/retarget/soma-30.ts';
export { joints, parents };
export const fps = 30;
export const yaw = (a: number) => new Q().setFromAxisAngle(new V(0, 1, 0), a);
export const flat = (v: V) => new V(v.x, 0, v.z);
export const angle = (v: V) => Math.atan2(v.x, v.z);
export type Pose = { p: V[]; q: Q[]; contacts?: number[] };
export function heading({ p }: Pose) {
  const across = p[26].clone().sub(p[22]);
  return Math.atan2(across.z, -across.x);
}
export function place(f: Pose, rot: Q, offset: V): Pose {
  return {
    p: f.p.map((v) => v.clone().applyQuaternion(rot).add(offset)),
    q: f.q.map((q) => q.clone().premultiply(rot)),
    contacts: f.contacts,
  };
}
export function offsets({ p, q }: Pose) {
  return p.map((v, i) =>
    i ? v.clone().sub(p[parents[i]]).applyQuaternion(q[parents[i]].clone().invert()) : new V(),
  );
}
export function pose(root: V, q: Q[], rest: V[], contacts?: number[]): Pose {
  const p = [root];
  for (let j = 1; j < q.length; j++) p.push(rest[j].clone().applyQuaternion(q[parents[j]]).add(p[parents[j]]));
  return { p, q, contacts };
}
export function rotation6d(values: Float32Array, at: number) {
  const x = new V().fromArray(values, at).normalize();
  const z = new V().crossVectors(x, new V().fromArray(values, at + 3)).normalize();
  return new Q().setFromRotationMatrix(new Matrix4().makeBasis(x, z.clone().cross(x), z)).normalize();
}

// Only the BVHs distributed with the study's upstream snapshot. Both root nodes
// have absolute translations in cm, and all rotation channels are ordered Z,Y,X.
export function bvh(path: string) {
  const [header, motion] = readFileSync(path, 'utf8').split(/MOTION\s*Frames:/);
  const stack: number[] = [],
    bones: { name: string; parent: number; pos: V; channels: number }[] = [];
  for (const row of header.split('\n')) {
    const [key, ...args] = row.trim().split(/\s+/);
    if (key === 'ROOT' || key === 'JOINT' || key === 'End') {
      bones.push({ name: args[0], parent: stack.at(-1) ?? -1, pos: new V(), channels: 0 });
      stack.push(bones.length - 1);
    }
    if (key === '}') stack.pop();
    if (key === 'OFFSET') bones[stack.at(-1)!].pos.fromArray(args.map(Number)).multiplyScalar(0.01);
    if (key === 'CHANNELS') bones[stack.at(-1)!].channels = Number(args[0]);
  }
  // Missing names or a different channel order would silently drive the wrong joints.
  const indices = joints.map((name) => bones.findIndex((b) => b.name === name));
  if (
    indices.includes(-1) ||
    header
      .split('CHANNELS')
      .slice(1)
      .some((line) => !line.trim().split('\n')[0].includes('Zrotation Yrotation Xrotation'))
  )
    throw new Error('Expected MotionBricks SOMA BVH in ZYX channel order: ' + path);
  const [count, time, ...rows] = motion.trim().split(/\r?\n/);
  const hz = Math.round(1 / Number(time.split(':')[1]));
  const frames = rows.map((line) => Float32Array.from(line.trim().split(/\s+/), Number));
  const rad = Math.PI / 180;
  return {
    length: Number(count) / hz,
    at(seconds: number): Pose {
      const t = Math.min(frames.length - 1, Math.max(0, seconds * hz));
      const a = frames[Math.floor(t)],
        b = frames[Math.ceil(t)],
        frac = t % 1;
      const positions: V[] = [],
        rotations: Q[] = [];
      let k = 0;
      for (const bone of bones) {
        const p =
          bone.channels === 6
            ? new V().fromArray(a, k).lerp(new V().fromArray(b, k), frac).multiplyScalar(0.01)
            : bone.pos.clone();
        if (bone.channels === 6) k += 3;
        const read = (f: Float32Array) =>
          new Q().setFromEuler(new Euler(f[k + 2] * rad, f[k + 1] * rad, f[k] * rad, 'ZYX'));
        const q = bone.channels ? read(a).slerp(read(b), frac) : new Q();
        if (bone.channels) k += 3;
        if (bone.parent >= 0) {
          p.applyQuaternion(rotations[bone.parent]).add(positions[bone.parent]);
          q.premultiply(rotations[bone.parent]);
        }
        positions.push(p);
        rotations.push(q);
      }
      return { p: indices.map((i) => positions[i]), q: indices.map((i) => rotations[i]) };
    },
  };
}
