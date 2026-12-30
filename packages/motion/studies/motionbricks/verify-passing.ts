import { Vector3 as V, type SkinnedMesh } from 'three';
import { handSurface } from './hand-surface.ts';
import type { PassingData } from './exchange.ts';

// Keep the same material points for each flat lock, even when weight
// shifts to the other side of a boot. Foot roll outside the marked locks
// can change the lowest point, so check floor height independently.
export function walkProbe(mesh: SkinnedMesh, role: string, data: PassingData['walkers'][number]) {
  const vertices = [...new Set(mesh.geometry.index!.array)];
  const joint = (i: number) =>
    mesh.skeleton.bones[mesh.geometry.attributes.skinIndex.getX(i)].name.slice(role.length + 1);
  const pelvis = mesh.skeleton.getBoneByName(role + '_pelvis')!;
  const p = new V();
  const surface = handSurface(mesh, role + '_', (n) => /pelvis|spine|thigh|hip|belly|waist|chest/.test(n));
  const feet = ['l', 'r'].map((side) => {
    const points = vertices
      .filter((i) => ['foot_' + side, 'ball_' + side].includes(joint(i)))
      .map((i) => ({ i, p: new V(), anchor: new V() }));
    const locks = data.locks.filter((l) => l.side === side);
    return { points, side, locks, prior: -1, patch: [] as typeof points };
  });
  const direction = role === 'giver' ? 1 : -1;
  function sample(t: number, record: (key: string, n: number, zone?: string, low?: boolean) => void) {
    surface.refresh();
    for (const k of [0, 1]) {
      const { palmHit, digitHit } = surface.crossing(k);
      record('clothingIntersection', Number(palmHit || digitHit), role + (k === 0 ? '_l' : '_r'));
    }
    let ground = Infinity;
    for (const f of feet) {
      let low = Infinity;
      for (const v of f.points) {
        mesh.getVertexPosition(v.i, v.p).applyMatrix4(mesh.matrixWorld);
        low = Math.min(low, v.p.y);
      }
      ground = Math.min(ground, low);
      const side = role + '_' + f.side,
        lock = f.locks.findIndex((l) => t >= l.start - 1e-6 && t <= l.end + 1e-6);
      record('floorMm', 1000 * low, side, true);
      if (lock !== -1) {
        if (lock !== f.prior) {
          f.patch = f.points.filter((v) => v.p.y <= low + 0.005);
          for (const v of f.patch) v.anchor.copy(v.p);
        }
        for (const { anchor, p } of f.patch) {
          const d = 1000 * Math.hypot(p.x - anchor.x, p.z - anchor.z);
          record('plantDriftMm', d, side);
          if (t >= data.arrive && t <= data.leave) record('stopDriftMm', d, side);
        }
        record('plantedHeightMm', Math.abs(low) * 1000, side);
      }
      if (t >= data.arrive && t <= data.leave && lock === -1) record('missingPlant', 1, side);
      f.prior = lock;
    }
    record('bothFeetOffGroundMm', ground * 1000, role);
    record(role + 'ProgressM', direction * pelvis.getWorldPosition(p).x);
  }
  function innerEdge() {
    let z = -Infinity;
    for (const i of vertices) {
      mesh.getVertexPosition(i, p).applyMatrix4(mesh.matrixWorld);
      z = Math.max(z, direction * p.z);
    }
    return z;
  }
  return { sample, innerEdge, x: () => pelvis.getWorldPosition(p).x };
}
