import { Matrix4, Quaternion as Q, Vector3 as V, type SkinnedMesh } from 'three';
import { handAngles, type FittedHandLayer, type HandAngles } from '../../src/authoring/hand-layer.ts';
import {
  ANATOMICAL_JOINT_LIMITS,
  GRIP_FINGER_NAMES,
  type GripFingerName,
} from '../../src/authoring/grip-reference.ts';

export const cupRadius = 0.0375,
  cupHeight = 0.116;
export const lipRadius = cupRadius + 0.0015;
export const table = { x: -0.515, z: 0.91, top: 0.754, radius: 0.416, thickness: 0.048 };
export const home = new V(-0.308, table.top, 0.634);

// Positive X points into the palm of a right hand. Fit a vertical
// tumbler in this basis once, then transport the whole grasp as a unit.
export function fitCup(mesh: SkinnedMesh, layer: FittedHandLayer) {
  const { handBone, palmIn, palmY, palmZ, palmLengthM } = layer.hand;
  const cant = 0.246;
  const toPalm = new Q()
    .setFromRotationMatrix(new Matrix4().makeBasis(palmIn, palmY, palmZ))
    .invert()
    .premultiply(new Q().setFromAxisAngle(new V(1, 0, 0), -cant));
  const { skinIndex } = mesh.geometry.attributes;
  const segments = new Map<string, number[]>();
  for (const i of new Set(mesh.geometry.index!.array)) {
    const name = mesh.skeleton.bones[skinIndex.getX(i)].name;
    if (!name.endsWith('_r')) continue;
    if (!segments.has(name)) segments.set(name, []);
    segments.get(name)!.push(i);
  }
  // Distal joints can brush the wall while the end pads still point out.
  // Track a separate patch near the end of each fitted terminal segment.
  for (const { bone, boneName, seg } of layer.digits) {
    if (seg !== 2) continue;
    const origin = bone.getWorldPosition(new V());
    const distal = segments.get(boneName)!;
    const distance = distal.map((i) => mesh.getVertexPosition(i, new V()).distanceTo(origin));
    const limit = Math.max(...distance) * 0.67;
    segments.set(
      boneName + '_pad',
      distal.filter((_, i) => distance[i] > limit),
    );
  }
  const wristInverse = handBone.matrixWorld.clone().invert();
  const point = new V();
  const center = new V(0.06, -0.01 + Math.sin(cant) * palmLengthM, palmLengthM * 1.06);
  const radius = cupRadius;
  const gap = (name: string) => {
    let best = Infinity;
    for (const i of segments.get(name)!) {
      mesh.getVertexPosition(i, point).applyMatrix4(wristInverse).applyQuaternion(toPalm).sub(center);
      const side = Math.hypot(point.x, point.z) - radius;
      best = Math.min(best, Math.max(side, Math.abs(point.y) - cupHeight / 2));
    }
    return best;
  };
  const grip = handAngles({ spread: -0.59, opposition: 9 });
  grip.thumb.flex = [32, 12, 10];
  function pose() {
    layer.apply(grip);
    handBone.updateMatrixWorld(true);
  }
  function fingerGaps(finger: GripFingerName) {
    return [1, 2, 3].map((i) => gap(finger + '_0' + i + '_r'));
  }
  function solveDigit(finger: GripFingerName) {
    const a = grip[finger],
      thumb = finger === 'thumb';
    const start = thumb ? [30, 16, 12, 0] : [22, 49, 29, 0];
    const lo = thumb ? [-5, -6, -5, -20] : [-5, 5, 3, 0];
    const hi = [...ANATOMICAL_JOINT_LIMITS[finger].maxFlex, thumb ? 50 : 0];
    const apply = (x: number[]) => {
      a.flex = [x[0], x[1], x[2]];
      a.oppose = x[3];
      pose();
    };
    function loss(x: number[]) {
      apply(x);
      const distances = fingerGaps(finger);
      let cost = 0;
      for (const [j, d] of distances.entries()) {
        const e = d * 1000 - 0.85;
        cost += e * e * (e < 0 ? 36 : j === 2 ? 2 : j === 1 ? 0.58 : 0.18);
      }
      const pad = gap(finger + '_03_r_pad') * 1000;
      cost += 4 * (pad - 1.05) ** 2;
      if (thumb) {
        // Oppose across the far side of the wall, clear of the lip.
        const tip = layer.hand.byFinger.thumb[2].bone
          .getWorldPosition(point)
          .applyMatrix4(wristInverse)
          .applyQuaternion(toPalm)
          .sub(center);
        cost += 0.28 * ((tip.x - 0.023) * 1000) ** 2 + 0.45 * ((tip.y - 0.015) * 1000) ** 2;
      }
      for (let j = 0; j < x.length; j++) cost += (x[j] - start[j]) ** 2 * 0.008;
      return cost;
    }
    let best = start,
      bestCost = loss(start);
    function test(x: number[]) {
      const value = loss(x);
      if (value < bestCost) {
        bestCost = value;
        best = x;
      }
    }
    // Coarse sweep followed by small coupled moves of adjacent joints.
    for (const base of [0, 15, 30, 45, 60])
      for (const bend of [12, 32, 52])
        for (const opp of thumb ? [-15, 0, 15, 30] : [0]) test([base, bend, bend * 0.68, opp]);
    for (const step of [10, 5, 2, 1, 0.5, 0.2]) {
      for (let pass = 0; pass < 4; pass++) {
        const old = best;
        for (let j = 0; j < (thumb ? 4 : 3); j++)
          for (const sign of [-1, 1]) {
            for (const follow of j < 2 ? [0, -1, -2] : [0]) {
              const trial = best.slice();
              trial[j] += sign * step;
              if (follow) trial[j + 1] += sign * step * follow;
              if (trial.every((v, i) => v >= lo[i] && v <= hi[i])) test(trial);
            }
          }
        if (best === old) break;
      }
    }
    apply(best);
  }
  pose();
  for (let pass = 0; pass < 2; pass++) {
    let lo = 0.035,
      hi = 0.095;
    for (let j = 0; j < 12; j++) {
      center.x = (lo + hi) * 0.5;
      if (gap('hand_r') < 0.0012) lo = center.x;
      else hi = center.x;
    }
    for (const finger of GRIP_FINGER_NAMES) solveDigit(finger);
  }
  const free: HandAngles = handAngles({
    spread: -0.28,
    cup: 0.16,
    curl: { index: 0.08, middle: 0.11, ring: 0.14, pinky: 0.18, thumb: 0.46 },
    opposition: -6,
  });
  for (const finger of GRIP_FINGER_NAMES) {
    const target = grip[finger];
    free[finger] = {
      ...target,
      flex: [Math.max(-6, target.flex[0] - 14), target.flex[1] * 0.24, target.flex[2] * 0.38],
    };
  }
  const [a, b, c] = grip.thumb.flex;
  free.thumb = { ...grip.thumb, flex: [a + 13, b * 0.45, c * 0.46] };
  const gaps = [gap('hand_r'), ...GRIP_FINGER_NAMES.flatMap(fingerGaps)];
  return { grip, free, center, toPalm, gaps };
}
