import { Quaternion as Q, Vector3 as V, type Bone } from 'three';
import type { actor } from './fit.ts';
import { smoothLift } from './lap.ts';
import { pos, turn, world } from './arm.ts';
import { yaw } from './exchange.ts';
import { turnIn } from './passing-walk.ts';

// In the walker's horizontal frame, find the outside of the dressed
// hips and thighs at each height and depth. Project the free hand to
// the same cells and rotate the shoulder just enough to clear them.
export function swingClearance(body: Awaited<ReturnType<typeof actor>>) {
  const { mesh, skeleton, scene } = body;
  const joint = (i: number) => skeleton.bones[mesh.geometry.attributes.skinIndex.getX(i)].name;
  const vertices = [...new Set(mesh.geometry.index!.array)];
  const cloth = vertices.filter((i) => /pelvis|spine|thigh|hip|belly|waist|chest/.test(joint(i)));
  const arms = ['l', 'r'].map((side, k) => ({
    upper: skeleton.getBoneByName('upperarm_' + side)!,
    sign: k === 0 ? 1 : -1,
    angles: [] as number[],
    free: [] as number[],
    hand: vertices.filter(
      (i) =>
        /^(hand|thumb|pinky|ring|middle|index|palm)(_[0-9]+)?_[lr]$/.test(joint(i)) && joint(i).endsWith(side),
    ),
    surface: new Float32Array(64 * 64),
  }));
  const p = new V(),
    pelvis = skeleton.getBoneByName('pelvis')!;
  const axes: V[] = [];
  function sample(atRest: number, freedom: number) {
    const inverse = yaw(turnIn * atRest),
      origin = pos(pelvis);
    axes.push(new V(0, 0, 1).applyQuaternion(yaw(-turnIn * atRest)));
    const cell = (i: number) => {
      mesh.getVertexPosition(i, p).sub(origin).applyQuaternion(inverse);
      return 64 * (32 + Math.floor(p.y / 0.034)) + 32 + Math.floor(p.z / 0.034);
    };
    for (const a of arms) a.surface.fill(-1);
    for (const i of cloth) {
      const idx = cell(i);
      for (const a of arms) a.surface[idx] = Math.max(a.surface[idx], p.x * a.sign);
    }
    for (const [k, a] of arms.entries()) {
      const free = k === 0 ? 1 : freedom;
      const y = pos(a.upper).y - origin.y;
      let need = 0;
      if (free > 0)
        for (const i of a.hand) {
          const idx = cell(i);
          if (p.y > 0.17) continue;
          let outer = -1;
          for (const j of [-64, 0, 64]) {
            outer = Math.max(outer, a.surface[idx + j - 1], a.surface[idx + j], a.surface[idx + j + 1]);
          }
          need = Math.max(need, (outer + 0.01 - a.sign * p.x) / Math.max(0.28, y - p.y));
        }
      a.angles.push(Math.min(0.32, need));
      a.free.push(free);
    }
  }
  function bake(channels: { b: Bone; q: number[]; p?: number[] }[]) {
    const curves = arms.map((a) => smoothLift(a.angles));
    for (let i = 0; i < axes.length; i++) {
      for (const { b, q, p } of channels) {
        b.quaternion.fromArray(q, i * 4);
        if (p) b.position.fromArray(p, 3 * i);
      }
      scene.updateMatrixWorld(true);
      for (const [k, a] of arms.entries()) {
        const angle = a.sign * curves[k][i] * a.free[i];
        if (angle) turn(a.upper, new Q().setFromAxisAngle(axes[i], angle).multiply(world(a.upper)));
      }
      body.finishSkin();
      for (const { b, q, p } of channels) {
        b.quaternion.toArray(q, i * 4);
        if (p) b.position.toArray(p, i * 3);
      }
    }
  }
  return { sample, bake };
}
