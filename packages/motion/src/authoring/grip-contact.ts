/**
 * Exact contact between a hand's drawn skin and the weapon it holds.
 *
 * It reads the live pose of the skeleton and the weapon's real triangles, and shares no code with the grip
 * solvers, so it can judge a solve, a finished clip or a hold made by hand in the same way.
 */
import { type Bone, Matrix4, type Object3D, type Skeleton, type SkinnedMesh, Vector3 } from 'three';
import { GRIP_FINGER_NAMES, type GripFingerName } from './grip-reference.js';
import type { Side } from './types.js';

/** Gaps beyond this are reported as this. */
const REACH_M = 0.06;
/** Skin deeper than this counts as sunk in. Pads flatten by about a millimetre under pressure. */
const SUNK_M = 0.0015;

export interface HandContact {
  /** Signed gap (mm) from the skin of each finger's three joints to the weapon; negative is inside it. */
  fingersMm: Record<GripFingerName, [number, number, number]>;
  palmMm: number;
  /** How far the worst point of the hand is inside the weapon (mm). */
  deepestMm: number;
  deepestPart: GripFingerName | 'palm';
  /** The worst point, in the weapon's own space (m), to find it on the model. */
  deepestAt: [number, number, number];
  /** Share of the hand's skin points more than 1.5 mm inside the weapon. */
  sunkShare: number;
  /** Fingers other than the thumb whose tip is within 5 mm of the weapon. */
  tipsOn: GripFingerName[];
}

interface SkinPoint {
  bind: Vector3;
  mesh: SkinnedMesh;
  bones: number[];
  weights: number[];
  /** Finger index * 3 + joint, or -1 for the palm. */
  part: number;
}

/** Collects the hand's skin and the weapon's surface once; call `measure` on any number of poses. */
export function createHandContactProbe(root: Object3D, skeleton: Skeleton, side: Side, weapon: Object3D) {
  const s = side === 'L' ? 'l' : 'r';
  const hand = skeleton.bones.find((b) => b.name === `hand_${s}`);
  if (!hand) return null;
  const partOf = new Map<Object3D, number>([[hand, -1]]);
  GRIP_FINGER_NAMES.forEach((f, i) => {
    for (let k = 1; k <= 3; k++) {
      const b = skeleton.bones.find((x) => x.name === `${f}_0${k}_${s}`);
      if (b) partOf.set(b, i * 3 + k - 1);
    }
  });
  const points: SkinPoint[] = [];
  root.traverse((o) => {
    const mesh = o as SkinnedMesh;
    if (!mesh.isSkinnedMesh) return;
    // Palm, twist and corrective joints count as the joint they hang from.
    const parts = mesh.skeleton.bones.map((bone: Bone) => {
      for (let b: Object3D | null = bone; b; b = b.parent) if (partOf.has(b)) return partOf.get(b)!;
      return undefined;
    });
    if (parts.every((p) => p === undefined)) return;
    const g = mesh.geometry;
    const pos = g.getAttribute('position');
    const sets = [
      [g.getAttribute('skinIndex'), g.getAttribute('skinWeight')],
      [g.getAttribute('joints_1') ?? g.getAttribute('JOINTS_1'), g.getAttribute('weights_1') ?? g.getAttribute('WEIGHTS_1')],
    ].filter(([a, b]) => a && b);
    for (let v = 0; v < pos.count; v++) {
      const bones: number[] = [];
      const weights: number[] = [];
      let sum = 0;
      let held = 0;
      let lead = -1;
      for (const [index, weight] of sets) {
        for (let k = 0; k < 4; k++) {
          const w = weight.getComponent(v, k);
          if (!(w > 0)) continue;
          bones.push(index.getComponent(v, k));
          weights.push(w);
          sum += w;
          if (parts[bones.at(-1)!] !== undefined) held += w;
          if (lead < 0 || w > weights[lead]) lead = weights.length - 1;
        }
      }
      if (lead < 0 || held < sum / 2) continue;
      const part = parts[bones[lead]];
      if (part === undefined) continue;
      points.push({ bind: new Vector3().fromBufferAttribute(pos, v), mesh, bones, weights: weights.map((w) => w / sum), part });
    }
  });
  const triangles = weaponTriangles(weapon);
  if (!points.length || !triangles.length) return null;
  const count = triangles.length / 9;
  // Centre and radius of each triangle, to skip the far ones.
  const balls = new Float32Array(count * 4);
  const a = new Vector3(), b = new Vector3(), c = new Vector3(), mid = new Vector3();
  for (let t = 0; t < count; t++) {
    a.fromArray(triangles, t * 9), b.fromArray(triangles, t * 9 + 3), c.fromArray(triangles, t * 9 + 6);
    mid.copy(a).add(b).add(c).divideScalar(3);
    balls.set([mid.x, mid.y, mid.z, Math.max(mid.distanceTo(a), mid.distanceTo(b), mid.distanceTo(c))], t * 4);
  }

  /** Signed distance (weapon units) from `p`; `limit` is the farthest worth knowing. */
  const signedDistance = (p: Vector3, limit: number): number => {
    let best = limit;
    for (let t = 0; t < count; t++) {
      const dx = balls[t * 4] - p.x, dy = balls[t * 4 + 1] - p.y, dz = balls[t * 4 + 2] - p.z;
      const near = best + balls[t * 4 + 3];
      if (dx * dx + dy * dy + dz * dz > near * near) continue;
      best = Math.min(best, distanceToTriangle(p, triangles, t * 9));
    }
    if (best >= limit) return limit;
    // Winding number: still right where a weapon is built of solids pushed into each other.
    let angle = 0;
    for (let t = 0; t < count; t++) angle += solidAngle(p, triangles, t * 9);
    return Math.abs(angle) > 2 * Math.PI ? -best : best;
  };

  const matrices = new Map<SkinnedMesh, Matrix4[]>();
  const out = new Vector3(), tmp = new Vector3();
  return {
    hand,
    points: points.length,
    /** Judges the pose the skeleton is in now. `weaponWorld` places the weapon model, scale included. */
    measure(weaponWorld: Matrix4): HandContact {
      root.updateMatrixWorld(true);
      const scale = weaponWorld.getMaxScaleOnAxis();
      const toWeapon = weaponWorld.clone().invert();
      matrices.clear();
      const gaps = new Array<number>(15).fill(REACH_M);
      let palm = REACH_M;
      let deepest = Infinity;
      let part = -1;
      let sunk = 0;
      const at = new Vector3();
      for (const point of points) {
        let m = matrices.get(point.mesh);
        if (!m) {
          const skin = point.mesh.skeleton;
          m = skin.bones.map((bone, i) => toWeapon.clone().multiply(bone.matrixWorld).multiply(skin.boneInverses[i]).multiply(point.mesh.bindMatrix));
          matrices.set(point.mesh, m);
        }
        out.setScalar(0);
        for (let k = 0; k < point.bones.length; k++) out.addScaledVector(tmp.copy(point.bind).applyMatrix4(m[point.bones[k]]), point.weights[k]);
        const d = signedDistance(out, REACH_M / scale) * scale;
        if (point.part < 0) palm = Math.min(palm, d);
        else gaps[point.part] = Math.min(gaps[point.part], d);
        if (d < -SUNK_M) sunk++;
        if (d < deepest) {
          deepest = d;
          part = point.part;
          at.copy(out);
        }
      }
      const mm = (m: number) => Math.round(m * 1e4) / 10;
      const fingersMm = Object.fromEntries(
        GRIP_FINGER_NAMES.map((f, i) => [f, [mm(gaps[i * 3]), mm(gaps[i * 3 + 1]), mm(gaps[i * 3 + 2])]]),
      ) as HandContact['fingersMm'];
      return {
        fingersMm,
        palmMm: mm(palm),
        deepestMm: mm(Math.max(0, -deepest)),
        deepestPart: part < 0 ? 'palm' : GRIP_FINGER_NAMES[Math.floor(part / 3)],
        deepestAt: at.toArray().map((v) => Math.round(v * 1e4) / 1e4) as [number, number, number],
        sunkShare: Math.round((sunk / points.length) * 1e4) / 1e4,
        tipsOn: GRIP_FINGER_NAMES.filter((f) => f !== 'thumb' && fingersMm[f][2] <= 5),
      };
    },
  };
}

/** Triangles of every visible rigid mesh under `weapon`, in the space `weapon` itself is placed in. */
function weaponTriangles(weapon: Object3D): Float32Array {
  weapon.updateMatrixWorld(true);
  const inverse = weapon.matrixWorld.clone().invert();
  const out: number[] = [];
  const v = new Vector3();
  weapon.traverseVisible((o) => {
    const mesh = o as SkinnedMesh;
    if (!(mesh as { isMesh?: boolean }).isMesh) return;
    const pos = mesh.geometry.getAttribute('position');
    const index = mesh.geometry.index;
    const m = inverse.clone().multiply(mesh.matrixWorld);
    const n = index ? index.count : pos.count;
    for (let i = 0; i < n - (n % 3); i++) {
      v.fromBufferAttribute(pos, index ? index.getX(i) : i).applyMatrix4(m);
      out.push(v.x, v.y, v.z);
    }
  });
  return new Float32Array(out);
}

const A = new Vector3(), B = new Vector3(), C = new Vector3();
const ab = new Vector3(), ac = new Vector3(), ap = new Vector3(), q = new Vector3();

/** Distance to the closest point of a triangle (Ericson, Real-Time Collision Detection 5.1.5). */
function distanceToTriangle(p: Vector3, t: Float32Array, i: number): number {
  A.fromArray(t, i), B.fromArray(t, i + 3), C.fromArray(t, i + 6);
  ab.subVectors(B, A), ac.subVectors(C, A), ap.subVectors(p, A);
  const d1 = ab.dot(ap), d2 = ac.dot(ap);
  if (d1 <= 0 && d2 <= 0) return p.distanceTo(A);
  ap.subVectors(p, B);
  const d3 = ab.dot(ap), d4 = ac.dot(ap);
  if (d3 >= 0 && d4 <= d3) return p.distanceTo(B);
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return p.distanceTo(q.copy(A).addScaledVector(ab, d1 / (d1 - d3)));
  ap.subVectors(p, C);
  const d5 = ab.dot(ap), d6 = ac.dot(ap);
  if (d6 >= 0 && d5 <= d6) return p.distanceTo(C);
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return p.distanceTo(q.copy(A).addScaledVector(ac, d2 / (d2 - d6)));
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) return p.distanceTo(q.copy(B).lerp(C, (d4 - d3) / (d4 - d3 + d5 - d6)));
  const sum = va + vb + vc;
  return sum > 0 ? p.distanceTo(q.copy(A).addScaledVector(ab, vb / sum).addScaledVector(ac, vc / sum)) : p.distanceTo(A);
}

/** Solid angle of a triangle seen from `p` (van Oosterom and Strackee). */
function solidAngle(p: Vector3, t: Float32Array, i: number): number {
  A.fromArray(t, i).sub(p), B.fromArray(t, i + 3).sub(p), C.fromArray(t, i + 6).sub(p);
  const la = A.length(), lb = B.length(), lc = C.length();
  return 2 * Math.atan2(A.dot(q.crossVectors(B, C)), la * lb * lc + A.dot(B) * lc + B.dot(C) * la + C.dot(A) * lb);
}
