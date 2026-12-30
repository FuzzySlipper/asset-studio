import { resolve } from 'node:path';
import { Vector3 as V, type Quaternion } from 'three';
import { bvh, pose, offsets, flat, heading, angle, place, yaw, fps, type Pose } from './soma.ts';
import type { openModel } from './model.ts';
import type { actor } from './fit.ts';
import { footPath, plant, smoothPath } from './contacts.ts';
import { pos } from './arm.ts';

// Each person walks on their own +Z axis. Stop at the origin, turn
// towards the right shoulder, then start forward along the same lane.
export const turnIn = 0.43;
export function walkingSources(upstream: string) {
  const walk = bvh(
    resolve(upstream, 'assets/motions/soma/locomotion/bs_1d_linear/Neutral_walk_forward_002__A057.bvh'),
  );
  const rest = bvh(resolve(upstream, 'assets/motions/soma/sitting/sit_on_chair_start_R_001__A047.bvh'));
  const standing = rest.at(0.31);
  const face = yaw(-turnIn - heading(standing));
  const neutral = place(standing, face, flat(standing.p[0]).negate().applyQuaternion(face));
  function stride(t: number, speed: number, z: number) {
    const a = walk.at(t - 0.52),
      b = walk.at(t + 0.52);
    const rotation = yaw(-angle(flat(b.p[0]).sub(flat(a.p[0]))));
    const origin = flat(walk.at(t).p[0]);
    origin.x = (a.p[0].x + b.p[0].x) / 2;
    const offset = new V(0, 0, z).sub(origin.applyQuaternion(rotation));
    return (i: number) => place(walk.at(t + (speed * i) / fps), rotation, offset);
  }
  return async (model: Awaited<ReturnType<typeof openModel>>, k: number) => {
    const speed = k === 0 ? 0.84 : 0.98;
    const approach = stride(k === 0 ? 3.61 : 3.08, speed, -0.91 * speed);
    const leave = stride(k === 0 ? 3.13 : 3.62, speed, 0.87 * speed);
    const prior = Array.from({ length: 64 }, (_, i) => approach(i - 63));
    const future = Array.from({ length: 62 }, (_, i) => leave(i));
    const stop = await model.step(prior, [neutral, neutral, neutral, neutral], 8, 13);
    const start = await model.step([neutral, neutral, neutral, neutral], future.slice(0, 4), 8, 13);
    const arrival = prior.length + stop.length - 2;
    const release = arrival + 24;
    const frames: Pose[] = [
      ...prior,
      ...stop.slice(1),
      ...Array<Pose>(23).fill(neutral),
      ...start.slice(0, -1),
      ...future,
    ];
    return { frames, arrival, release };
  };
}
export type Walk = Awaited<ReturnType<ReturnType<typeof walkingSources>>>;

// Retarget in travel space before rotating either lane into the scene.
// The two sections have separate clocks. Stretch only the quiet double
// support between them, never the stride that brought a walker here.
export function fitWalk(body: Awaited<ReturnType<typeof actor>>, walk: Walk, first: number) {
  const { frames, arrival, release } = walk;
  const { scale, sides, torso, legPose } = body;
  const roots = frames.map((f) => f.p[0].clone().multiplyScalar(scale));
  const feet = plant(
    sides.map((s) => footPath(frames, s.leg + 2, scale, s.surface)),
    roots,
  );
  // Two rolling feet can both acquire a few millimetres of swing
  // clearance between the source's last toe and the next heel. Keep
  // one sole bearing weight through that changeover.
  function floor(key: { foot: Quaternion; toe: Quaternion }, k: number) {
    return sides[k].surface.height(key.foot, key.toe);
  }
  for (let i = 0; i < frames.length; i++) {
    const gap = Math.max(0, Math.min(...feet.map((f, k) => f.targets[i].y - floor(f.samples[i], k))));
    for (const foot of feet) foot.targets[i].y -= gap;
  }
  const correction = frames.map((f, i) => {
    torso(f, roots[i]);
    return Math.min(
      0,
      ...sides.map(({ thigh, upper, lower }, k) => {
        const d = pos(thigh).sub(feet[k].targets[i]);
        const reach = upper + lower - 0.006;
        return Math.sqrt(Math.max(0, reach * reach - flat(d).lengthSq())) - d.y;
      }),
    );
  });
  // Soften the pelvis lowering needed for heel strike without taking
  // millimetres back from a planted foot. The carrying arm separately
  // damps high-frequency bob, especially on the first step out.
  const ceiling = roots.map((p, i) => p.y + correction[i]);
  let heights = ceiling;
  for (let j = 0; j < 5; j++) heights = smoothPath(heights, 1).map((y, i) => Math.min(ceiling[i], y));
  roots.forEach((p, i) => (p.y = heights[i]));
  const steadied = roots.map((p) => p.clone());
  for (const axis of ['x', 'y', 'z'] as const) {
    const filtered = smoothPath(
      roots.map((p) => p[axis]),
      axis === 'y' ? 5 : 3,
    );
    steadied.forEach((p, i) => (p[axis] = filtered[i]));
  }
  function interpolate(path: V[], i: number, j: number, u: number) {
    const a = path[i],
      b = path[j];
    const v0 = b
      .clone()
      .sub(path[Math.max(0, i - 1)])
      .multiplyScalar(0.5);
    const v1 = path[Math.min(path.length - 1, j + 1)].clone().sub(a).multiplyScalar(0.5);
    return a
      .clone()
      .lerp(b, u * u * (3 - 2 * u))
      .addScaledVector(v0, u * (1 - u) ** 2)
      .addScaledVector(v1, u * u * (u - 1));
  }
  const rest = offsets(frames[0]);
  const settle = arrival + 3,
    go = release - 3;
  const arrive = (arrival - first) / fps;
  function sample(time: number, leave: number) {
    const x = Math.min(
      frames.length - 1,
      time < leave ? Math.min(settle, first + time * fps) : go + (time - leave) * fps,
    );
    const i = Math.floor(x),
      j = Math.ceil(x),
      w = x - i;
    const f = pose(
      frames[i].p[0].clone().lerp(frames[j].p[0], w),
      frames[i].q.map((q, k) => q.clone().slerp(frames[j].q[k], w)),
      rest,
    );
    const root = interpolate(roots, i, j, w);
    torso(f, root);
    const shoes = feet.map((foot, k) => {
      const a = foot.samples[i],
        b = foot.samples[j];
      const shoe = { foot: a.foot.clone().slerp(b.foot, w), toe: a.toe.clone().slerp(b.toe, w) };
      const at = foot.targets[i].clone().lerp(foot.targets[j], w);
      return { shoe, at, gap: at.y - floor(shoe, k) };
    });
    const extra = Math.min(...shoes.map((s) => s.gap));
    for (const [k, { at, shoe }] of shoes.entries()) {
      at.y -= extra;
      legPose(f, k, at, shoe);
    }
    return { root, steadied: interpolate(steadied, i, j, w) };
  }
  function marks(leave: number, end: number) {
    const time = (i: number) => (i <= settle ? (i - first) / fps : leave + (i - go) / fps);
    const locks = feet.flatMap((foot, k) =>
      foot.locks
        .map(({ from, to }) => ({
          side: k === 0 ? 'l' : 'r',
          start: Math.max(0, time(from)),
          end: Math.min(end, time(to)),
        }))
        .filter((l) => l.end > l.start),
    );
    return { arrive, leave, locks };
  }
  return { sample, arrive, marks };
}
