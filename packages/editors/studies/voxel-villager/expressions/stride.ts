import { Euler, Matrix4, MathUtils, Vector3 } from 'three';
import { Part, unit } from '@asset-studio/parahuman/relief';
import type { Character } from './bake';
import type { Look } from './glance';

// Extract one of the compact 3x4 matrices used by the GPU walk table.
function bone(frame: number[], id: number) {
  const i = id * 12;
  return new Matrix4().set(
    frame[i],
    frame[i + 3],
    frame[i + 6],
    frame[i + 9],
    frame[i + 1],
    frame[i + 4],
    frame[i + 7],
    frame[i + 10],
    frame[i + 2],
    frame[i + 5],
    frame[i + 8],
    frame[i + 11],
    0,
    0,
    0,
    1,
  );
}

function turnAt(pivot: Vector3, look: Look, neck: boolean) {
  const t = neck ? 0.31 : 0.69;
  const pitch = neck ? 0.18 : 0.82;
  const r = MathUtils.DEG2RAD;
  const m = new Matrix4().makeRotationFromEuler(
    new Euler(-look.pitch * r * pitch, look.yaw * r * t, look.roll * r * t, 'YXZ'),
  );
  return m.setPosition(pivot.clone().sub(pivot.clone().applyMatrix4(m)));
}

// Use the bottom paint cells of each shoe to find contact. At toe-off
// the lowest corner can be well below the center of a rotated cell.
function contacts(model: Character) {
  const soles = [1, -1].map((side) => {
    const vertices = model.mesh.vertices.filter((v) => side * v[0] > 0);
    const foot = vertices.reduce((low, v) => (v[1] < low[1] ? v : low));
    const rows = model.field.rows.filter(
      ([x, y, , , part]) =>
        side * x > 0 &&
        y * unit < foot[1] + 0.05 &&
        (part === Part.Leather || part === Part.Skin || part === Part.Cloth),
    );
    const bottom = rows.map(([x, y, z, size]) => ({
      p: new Vector3(x, y, z).multiplyScalar(unit),
      r: size * unit * 0.5,
    }));
    if (!bottom.length) bottom.push({ p: new Vector3().fromArray(foot), r: 0 });
    return { bottom, id: foot[7] };
  });
  const poses = [null, ...model.walk.frames].map((frame) => {
    const feet = soles.map(({ bottom, id }) => {
      const m = frame ? bone(frame, id) : new Matrix4(),
        e = m.elements;
      const slope = Math.abs(e[1]) + Math.abs(e[5]) + Math.abs(e[9]);
      let height = Infinity;
      const center = new Vector3(),
        point = new Vector3();
      for (const { p, r } of bottom) {
        point.copy(p).applyMatrix4(m);
        height = Math.min(height, point.y - slope * r);
        center.add(point);
      }
      center.divideScalar(bottom.length);
      center.y = height;
      return center;
    });
    return { feet, floor: Math.min(feet[0].y, feet[1].y), lift: [0, 0] };
  });
  // Estimate forward speed from the steady backwards motion of each
  // planted foot. Reject the heel strike and toe pivot at either end.
  const steps = poses.slice(1),
    n = steps.length;
  const rates = steps
    .flatMap(({ feet }, i) =>
      feet.map((f, j) => {
        const next = steps[(i + 1) % n].feet[j];
        return (f.z - next.z) * n;
      }),
    )
    .filter((rate) => rate > 0)
    .sort((a, b) => a - b);
  const travel = rates[Math.floor(rates.length * 0.68)] ?? model.walk.travel;
  // In this captured stride left heel strike is frame zero. A thick
  // sole can be lower at mid-swing than the foot supporting the body.
  // Smooth the body path across the loop, then correct each shoe locally.
  const swing = (i: number, k: number) => MathUtils.clamp((((i / n + k * 0.5) % 1) - 0.44) / 0.51, 0, 1);
  const floors = steps.map(({ feet }, i) =>
    Math.min(...feet.map((p, k) => p.y + 0.03 * Math.sin(Math.PI * swing(i, k)) ** 2)),
  );
  steps.forEach((step, i) => {
    const at = (offset: number) => floors[(i + offset + n) % n];
    step.floor = (at(-2) + 4 * at(-1) + 6 * at(0) + 4 * at(1) + at(2)) / 16;
    step.feet.forEach((p, k) => {
      const arc = Math.max(0, Math.sin(Math.PI * swing(i, k)));
      const height = Math.max(0.026 * arc * arc, (p.y - step.floor) * MathUtils.smoothstep(arc, 0, 0.43));
      step.lift[k] = height + step.floor - p.y;
      p.y = step.floor + height;
    });
  });
  return { poses, travel };
}

export function strideRig(model: Character) {
  const { poses, travel } = contacts(model);
  const rotations = (id: number) => [new Matrix4(), ...model.walk.frames.map((frame) => bone(frame, id))];
  const heads = rotations(model.head.id),
    necks = rotations(model.neck.id);
  const head = new Matrix4(),
    neck = new Matrix4(),
    feet = [new Vector3(), new Vector3()];
  const frames = new Vector3(),
    lift = [0, 0];
  function sample(phase: number | null, look: Look) {
    const n = model.walk.frames.length;
    const pos = phase === null ? 0 : phase * n;
    const i = phase === null ? 0 : 1 + (Math.floor(pos) % n),
      j = phase === null ? 0 : 1 + (i % n);
    const t = pos - Math.floor(pos);
    frames.set(i, j, t);
    for (let k = 0; k < 16; k++) {
      head.elements[k] = MathUtils.lerp(heads[i].elements[k], heads[j].elements[k], t);
      neck.elements[k] = MathUtils.lerp(necks[i].elements[k], necks[j].elements[k], t);
    }
    // Rotate about both anatomical pivots after the retargeted walk.
    // The head inherits the neck's transform, including its translation.
    const nTurn = turnAt(new Vector3().fromArray(model.neck.pivot).applyMatrix4(neck), look, true);
    const hTurn = turnAt(new Vector3().fromArray(model.head.pivot).applyMatrix4(head), look, false);
    neck.premultiply(nTurn);
    head.premultiply(hTurn).premultiply(nTurn);
    const floor = MathUtils.lerp(poses[i].floor, poses[j].floor, t);
    feet.forEach((p, k) => {
      p.lerpVectors(poses[i].feet[k], poses[j].feet[k], t);
      p.y -= floor;
      lift[k] = MathUtils.lerp(poses[i].lift[k], poses[j].lift[k], t);
    });
    return { head, neck, frames, feet, floor, travel, lift };
  }
  return sample;
}
