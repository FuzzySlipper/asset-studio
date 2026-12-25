/** MetaHuman body DNA. Poses use joint-local deltas relative to the bind
 * rotation. The body archetypes have one driver per interpolating RBF.
 * No UE installation or DNA file is needed after extraction. */
import { Euler, Quaternion, Vector3 } from 'three';
import type { LiveMpfbRig } from './rig';

interface Driver {
  driver: string;
  axis: number;
  outputs: string[];
}

interface PoseGroup extends Driver {
  targets: number[]; // xyzw, starting with the neutral target
  distance: 1 | 2 | 3; // quaternion, swing, twist
  linear: boolean;
  normalize: boolean;
  radius: number; // radians, zero requests mean pairwise distance
  threshold: number;
  values: number[]; // 9 rows per output, one column per non-neutral target
}

export interface BodyDNA {
  rbf: PoseGroup[];
  twists: (Driver & { weights: number[] })[];
  swings: (Driver & { weights: number[] })[];
  rotScale: number;
  translationScale: number;
}

function twist(q: Quaternion, axis: number) {
  return new Quaternion(axis === 0 ? q.x : 0, axis === 1 ? q.y : 0, axis === 2 ? q.z : 0, q.w).normalize();
}

function project(q: Quaternion, group: PoseGroup) {
  if (group.distance === 1) return q;
  const t = twist(q, group.axis);
  if (group.distance === 3) return t;
  return q.multiply(t.invert());
}

// Twist distance uses signed angles. In particular -120 and +120 are
// 240 degrees apart in the finger half-joint solvers.
function angle(q: Quaternion) {
  const a = 2 * Math.atan2(q.x + q.y + q.z, q.w);
  return a > Math.PI ? a - 2 * Math.PI : a < -Math.PI ? a + 2 * Math.PI : a;
}

// Invert once per driver at rig creation. The largest matrices in the
// body DNA have just a dozen or so rows.
function invert(matrix: number[][]) {
  const n = matrix.length;
  const a = matrix.map((row, i) => [...row, ...row.map((_, j) => Number(i === j))]);
  for (let i = 0; i < n; i++) {
    let pivot = i;
    for (let k = i + 1; k < n; k++) if (Math.abs(a[k][i]) > Math.abs(a[pivot][i])) pivot = k;
    [a[i], a[pivot]] = [a[pivot], a[i]];
    const scale = a[i][i];
    if (Math.abs(scale) < 1e-10) return null;
    for (let j = i; j < 2 * n; j++) a[i][j] /= scale;
    for (let k = 0; k < n; k++)
      if (k !== i) {
        const factor = a[k][i];
        for (let j = i; j < 2 * n; j++) a[k][j] -= factor * a[i][j];
      }
  }
  return a.map((row) => row.slice(n));
}

function interpolator(g: PoseGroup) {
  const targets = Array.from({ length: g.targets.length / 4 }, (_, i) =>
    project(new Quaternion().fromArray(g.targets, i * 4).normalize(), g),
  );
  const distance = (a: Quaternion, b: Quaternion) =>
    g.distance === 3 ? Math.abs(angle(a) - angle(b)) : a.angleTo(b);
  let radius = g.radius;
  if (!radius) {
    let sum = 0,
      count = 0;
    targets.forEach((a, i) => {
      for (let j = 0; j < i; j++) {
        sum += distance(a, targets[j]);
        count++;
      }
    });
    radius = sum / count;
  }
  const kernel = (q: Quaternion) =>
    targets.map((t) => {
      const d = distance(t, q);
      // RigLogic's Gaussian uses the angular distance itself in the exponent.
      return g.linear ? Math.max(0, 1 - d / radius) : Math.exp(-d / (radius * radius));
    });
  const inv = invert(targets.map(kernel));
  if (!inv) console.warn('Overlapping MetaHuman pose targets, using nearest pose for', g.driver);
  return (q: Quaternion) => {
    const k = kernel(project(q, g));
    if (!inv) return k.map((_, i) => Number(i === k.indexOf(Math.max(...k))));
    const w = inv.map((row) =>
      Math.min(
        1,
        Math.max(
          0,
          row.reduce((sum, v, i) => sum + v * k[i], 0),
        ),
      ),
    );
    const sum = w.reduce((a, b) => a + b, 0);
    const norm = sum > 1 || g.normalize ? sum || 1 : 1;
    return w.map((v) => (v / norm > g.threshold ? v / norm : 0));
  };
}

function compileGroup(g: PoseGroup, rotScale: number) {
  const interpolate = interpolator(g);
  const columns = g.targets.length / 4 - 1;
  const joints = g.outputs.map((name, index) => {
    const offsets = Array.from({ length: columns }, (_, c) => {
      const at = (k: number) => g.values[(9 * index + k) * columns + c];
      const r = new Quaternion().setFromEuler(new Euler(at(3) * rotScale, at(4) * rotScale, at(5) * rotScale, 'ZYX'));
      return { t: new Vector3(at(0), at(1), at(2)), r, s: new Vector3(at(6), at(7), at(8)) };
    });
    return { name, offsets };
  });
  return (live: LiveMpfbRig, delta: Quaternion, scale: number) => {
    const weights = interpolate(delta);
    const rot = new Quaternion(),
      part = new Quaternion();
    for (const { name, offsets } of joints) {
      const bone = live.bonesByName.get(name)!;
      bone.position.copy(live.restLocalPos.get(name)!);
      bone.scale.setScalar(1);
      rot.identity();
      offsets.forEach(({ t, r, s }, i) => {
        const w = weights[i + 1];
        if (!w) return;
        bone.position.addScaledVector(t, scale * w);
        bone.scale.addScaledVector(s, w);
        // Blend each rotation with identity along the shorter arc, then
        // compose in column order. Adding Euler angles would skew the joint.
        part.set(w * r.x, w * r.y, w * r.z, w * r.w + (r.w < 0 ? w - 1 : 1 - w)).normalize();
        rot.premultiply(part);
      });
      bone.quaternion.copy(live.restLocalQuat.get(name)!).multiply(rot);
    }
  };
}

export function compileBodyDNA(dna: BodyDNA) {
  const groups = dna.rbf.map((group) => ({ driver: group.driver, solve: compileGroup(group, dna.rotScale) }));
  const fromStart = new Set(dna.swings.map((c) => c.driver));
  const identity = new Quaternion();
  return (live: LiveMpfbRig) => {
    const delta = (name: string) =>
      live.restLocalQuat.get(name)!.clone().invert().multiply(live.bonesByName.get(name)!.quaternion).normalize();
    const scale = (dna.translationScale * live.bodyHeightM) / 1.7;
    for (const { driver, solve } of groups) solve(live, delta(driver), scale);
    for (const chain of dna.swings) {
      const q = delta(chain.driver);
      const inv = twist(q, chain.axis).invert();
      const back = q.multiply(inv).invert();
      chain.outputs.forEach((name, i) => {
        live.bonesByName
          .get(name)!
          .quaternion.copy(live.restLocalQuat.get(name)!)
          .multiply(inv)
          .multiply(back.clone().slerp(identity, chain.weights[i]));
      });
    }
    for (const chain of dna.twists) {
      const q = twist(delta(chain.driver), chain.axis);
      if (fromStart.has(chain.driver)) q.invert();
      chain.outputs.forEach((name, i) => {
        live.bonesByName
          .get(name)!
          .quaternion.copy(live.restLocalQuat.get(name)!)
          .multiply(q.clone().slerp(identity, chain.weights[i]));
      });
    }
    live.rootBone.updateMatrixWorld(true);
  };
}
