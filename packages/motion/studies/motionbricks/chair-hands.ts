import { Matrix4, Quaternion as Q, Vector3 as V, type AnimationClip } from 'three';
import { handAngles } from '../../src/authoring/hand-layer.ts';
import { arm, placeArm, pos, world } from './arm.ts';
import { smooth } from './contacts.ts';
import { restAngles } from './lap.ts';
import { lapSurface } from './lap-surface.ts';
import type { actor } from './fit.ts';
import { fps } from './soma.ts';

// A scalar push along a changing contact normal can cause a wrist snap
// during a fast turn. Minimize acceleration of the displacement vector,
// projecting each update back above the required clearance plane.
export function clearancePath(normals: V[], limits: number[]) {
  const path = normals.map((normal, i) => normal.clone().multiplyScalar(limits[i]));
  const tmp = new V();
  for (let pass = 0; pass < 100; pass++)
    for (let i = 2; i < path.length - 2; i++) {
      const n = normals[i];
      tmp
        .addVectors(path[i - 1], path[i + 1])
        .multiplyScalar(4)
        .sub(path[i - 2])
        .sub(path[i + 2])
        .multiplyScalar(1 / 6.018);
      path[i].copy(tmp).addScaledVector(n, Math.max(0, limits[i] - tmp.dot(n)));
    }
  return path;
}

// Both the sit and stand captures briefly bring the hands together in
// front of the body. Give each free arm a route between its own thigh
// and hanging at its side, without editing the pelvis or the feet.
export function followThighs(
  body: Awaited<ReturnType<typeof actor>>,
  clip: AnimationClip,
  seated: number,
  lean: number,
) {
  const { skeleton, mesh, scene, hands } = body;
  const bone = (name: string) => skeleton.getBoneByName(name)!;
  const sides = ['l', 'r'].map((s, k) => ({
    sign: k === 0 ? 1 : -1,
    thigh: bone('thigh_' + s),
    knee: bone('calf_' + s),
    middle: bone('middle_01_' + s),
    read: () => arm(bone('upperarm_' + s), bone('lowerarm_' + s), bone('hand_' + s)),
    digits: hands[k].digits.map((d) => d.bone),
  }));
  const lap = lapSurface(mesh);
  const channels = clip.tracks.map((tr) => {
    const [name, field] = tr.name.split('.');
    const b = bone(name);
    const prop = field === 'position' ? b.position : b.quaternion;
    const rest = prop.toArray();
    return { prop, values: tr.values, rest };
  });
  const count = clip.tracks[0].times.length;
  function pose(i: number) {
    for (const { prop, values, rest } of channels) prop.fromArray(values, i * rest.length);
    scene.updateMatrixWorld(true);
  }
  function reference(time: number) {
    pose(Math.min(count - 1, Math.max(0, Math.round(time * fps))));
    return sides.map((side) => {
      const { a, p, q } = side.read();
      return {
        thigh: pos(side.thigh),
        leg: world(side.thigh),
        p,
        q,
        free: p.clone().sub(a),
        shape: side.digits.map((b) => b.quaternion.clone()),
      };
    });
  }
  const sit = reference(seated),
    rise = reference(lean),
    hang = reference(lean + 2.14);
  // A captured hanging wrist can still have a partially cupped shape.
  // Let the knuckles fall below the forearm with the palm toward the thigh.
  hands.forEach((layer, k) => {
    const { palmX, palmY, palmZ } = layer.hand;
    const frame = new Q().setFromRotationMatrix(new Matrix4().makeBasis(palmX, palmY, palmZ));
    const fall = new Q().setFromAxisAngle(new V(1, 0, 0), 1.48);
    hang[k].q.slerp(fall.multiply(frame.invert()), 0.82);
    const relaxed = handAngles({ spread: -0.73, cup: 0.13, tension: -0.55, opposition: 5 });
    relaxed.thumb.flex = [restAngles(layer).thumb.flex[0] * 0.68, 9, 6];
    hang[k].shape = layer.rotations(relaxed);
  });
  const directions = sides.map(() => Array.from({ length: count }, () => new V(0, 1, 0)));
  const transfer = (i: number, k: number, delta?: V) => {
    const t = i / fps,
      down = t <= seated;
    const x = down ? seated - t : t - lean;
    const side = sides[k],
      base = side.read();
    const hold = (down ? sit : rise)[k],
      loose = hang[k];
    // The left palm braces a beat longer when standing. Move the arm
    // out before dropping the wrist, so it clears the side of the knee.
    const w = smooth(down ? 2.14 : 2.21, down ? 1.54 : 1.65, x);
    const shapeWeight = down ? w : 1;
    if (down && w === 0 && !delta) return;
    const release = down ? (k === 0 ? 0.45 : 0.23) : k === 0 ? 0.49 : 0.32;
    const free = smooth(release, down ? 1.72 : 1.75, x);
    const transport = world(side.thigh).multiply(hold.leg.clone().invert());
    const brace = hold.p.clone().sub(hold.thigh).applyQuaternion(transport).add(pos(side.thigh));
    const beside = base.a.clone().add(loose.free);
    const hip = pos(bone('pelvis'));
    // As the chest comes forward, the hanging hand stays beside the
    // hip. Following the shoulder in depth would sweep through the cup.
    const forwardLean = Math.max(0, base.a.z - hip.z);
    beside.z -= forwardLean * 0.87;
    beside.y += forwardLean * 0.24;
    const path = brace.lerp(beside, free);
    const arc = 4 * free * (1 - free);
    path.x += side.sign * (0.047 * arc + 0.014 * free);
    path.y += 0.036 * arc;
    const goal = base.p.clone().lerp(path, w);
    if (delta) {
      goal.addScaledVector(delta, smooth(seated - 2.63, seated - 2.05, i / fps));
      const maxReach = base.u + base.v;
      const originalSlack = maxReach - base.p.distanceTo(base.a);
      const slack = Math.max(0, maxReach - goal.distanceTo(base.a));
      // Keep some of the captured bend near full extension. Otherwise a
      // small clearance adjustment can lock the elbow for one frame.
      const reserve = Math.min(0.042, originalSlack * 0.65);
      if (slack < reserve)
        goal
          .sub(base.a)
          .setLength(maxReach - reserve * 0.5 - (slack * slack) / (2 * reserve))
          .add(base.a);
    }
    const restQ = transport.multiply(hold.q).slerp(loose.q, free);
    const q = base.q.clone().slerp(restQ, shapeWeight);
    const pole = base.e
      .clone()
      .sub(base.a)
      .normalize()
      .lerp(new V(0.31 * side.sign, -0.8, -0.82), w * smooth(0, 0.6, x));
    placeArm(base, goal, q, 0, 0, pole);
    const curl = smooth(0.15, 0.92, free);
    side.digits.forEach((b, j) =>
      b.quaternion.slerp(hold.shape[j].clone().slerp(loose.shape[j], curl), shapeWeight),
    );
  };
  const indices = Array.from({ length: count }, (_, i) => i).filter((i) => {
    const t = i / fps;
    return (t > seated - 2.63 && t < seated) || t > lean;
  });
  const offsets = sides.map(() => new Array<number>(count).fill(0));
  for (const i of indices) {
    const x = Math.min(Math.abs(i / fps - seated), Math.abs(i / fps - lean));

    pose(i);
    sides.forEach((_, k) => transfer(i, k));
    scene.updateMatrixWorld(true);
    sides.forEach((side, k) => {
      const axis = pos(side.knee).sub(pos(side.thigh)).normalize();
      const lateral = pos(side.middle).sub(pos(side.thigh));
      lateral.addScaledVector(axis, -lateral.dot(axis)).normalize();
      const dir = directions[k][i].lerp(lateral, smooth(0.24, 1.1, x)).normalize();
      lap.refresh(dir);
      const gap = lap.minimumGap(k);
      if (Number.isFinite(gap)) offsets[k][i] = Math.max(0, 0.003 - gap);
    });
  }
  const lifts = offsets.map((row, k) => clearancePath(directions[k], row));
  for (const i of indices) {
    pose(i);
    sides.forEach((_, k) => transfer(i, k, lifts[k][i]));
    body.finishSkin();
    for (const { prop, values, rest } of channels) prop.toArray(values, i * rest.length);
  }
  for (const { prop, rest } of channels) prop.fromArray(rest);
  scene.updateMatrixWorld(true);
}
