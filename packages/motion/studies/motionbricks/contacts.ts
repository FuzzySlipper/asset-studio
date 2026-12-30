import { rollingStep, rollBetween } from './swing.ts';
import { Vector3 as V, Quaternion as Q, type SkinnedMesh } from 'three';
import { flat, yaw, angle, type Pose } from './soma.ts';
import { SOMA_30_JOINT_NAMES, SOMA_30_USD_REST_GLOBAL_QUATS } from '../../src/retarget/soma-30.ts';

const inv = SOMA_30_JOINT_NAMES.map((name) =>
  new Q().fromArray(SOMA_30_USD_REST_GLOBAL_QUATS[name]).normalize().invert(),
);
export const delta = (f: Pose, id: number) => f.q[id].clone().multiply(inv[id]);
export const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export function smoothPath(path: number[], radius: number) {
  return path.map((_, i) => {
    let sum = 0,
      weight = 0;
    for (let j = Math.max(0, i - radius); j <= Math.min(path.length - 1, i + radius); j++) {
      const w = radius + 1 - Math.abs(j - i);
      sum += path[j] * w;
      weight += w;
    }
    return sum / weight;
  });
}

// Offset of the lowest point from the ankle after orienting both the boot
// and its toe. Use the actual fitted surface, including projecting toe tips.
export function sole(mesh: SkinnedMesh, side: string) {
  const { position, skinIndex } = mesh.geometry.attributes;
  const ankle = mesh.skeleton.getBoneByName('foot_' + side)!.getWorldPosition(new V());
  const ball = mesh.skeleton.getBoneByName('ball_' + side)!.getWorldPosition(new V());
  const heel: V[] = [],
    toe: V[] = [];
  for (let i = 0; i < position.count; i++) {
    const name = mesh.skeleton.bones[skinIndex.getX(i)].name;
    if (name === 'foot_' + side) heel.push(new V().fromBufferAttribute(position, i).sub(ankle));
    if (name === 'ball_' + side) toe.push(new V().fromBufferAttribute(position, i).sub(ball));
  }
  const height = (foot: Q, tip: Q) => {
    const up = new V(0, 1, 0).applyQuaternion(foot.clone().invert());
    const tipUp = new V(0, 1, 0).applyQuaternion(tip.clone().invert());
    const offset = ball.clone().sub(ankle).dot(up);
    let lowest = Infinity;
    for (const p of heel) lowest = Math.min(lowest, p.dot(up));
    for (const p of toe) lowest = Math.min(lowest, p.dot(tipUp) + offset);
    return -lowest;
  };
  return { height, roll: rollingStep(heel, toe, ball.clone().sub(ankle)) };
}

export function footPath(frames: Pose[], joint: number, scale: number, surface: ReturnType<typeof sole>) {
  const samples = frames.map((f, i) => {
    const foot = delta(f, joint),
      toe = delta(f, joint + 1);
    const a = f.p[joint],
      b = f.p[joint + 1];
    const heelY = new V(0, -0.072, -0.042).applyQuaternion(foot).y + a.y;
    const toeY = new V(0, -0.021, 0.073).applyQuaternion(toe).y + b.y;
    const lift = Math.max(0, Math.min(heelY, b.y - 0.021, toeY) - 0.006);
    const horizontal = flat(a).multiplyScalar(scale);
    const pulse = f.contacts?.slice(joint === 24 ? 0 : 2, joint === 24 ? 2 : 4);
    const speed =
      flat(frames[Math.min(frames.length - 1, i + 1)].p[joint]).distanceTo(
        flat(frames[Math.max(0, i - 1)].p[joint]),
      ) * 15;
    const pitch = new V(0, 0, 1).applyQuaternion(foot).y;
    const planted =
      lift < 0.025 && pitch > -0.105 && pitch < 0.17 && speed < 0.53 && (!pulse || Math.max(...pulse) > 0.35);
    // Long-toed boots can skim the floor even with the heel lifted high.
    // Give the moving foot clearance during the fast part of a swing.
    const ballSpeed =
      flat(frames[Math.min(frames.length - 1, i + 1)].p[joint + 1]).distanceTo(
        flat(frames[Math.max(0, i - 1)].p[joint + 1]),
      ) * 15;
    const clearance = 0.034 * smooth(0.45, 1.9, Math.max(speed, ballSpeed));
    return { foot, toe, horizontal, planted, lift: lift + clearance };
  });
  // An ankle can stay put while the boot sweeps a large arc. Hold the
  // whole sole in the bind orientation, rotated to its support heading.
  const locks: { from: number; to: number }[] = [];
  for (let i = 0; i < samples.length; ) {
    if (!samples[i].planted) {
      i++;
      continue;
    }
    const from = i;
    while (i < samples.length && samples[i].planted) i++;
    if (i - from >= 4) locks.push({ from, to: i - 1 });
  }
  return { locks, samples, soleHeight: surface.height, scale, roll: surface.roll };
}

type Foot = ReturnType<typeof footPath>;
type Lock = Foot['locks'][number];
function anchor(foot: Foot, lock: Lock) {
  const { from, to } = lock;
  const at = new V(),
    heading = new V();
  for (let i = from; i <= to; i++) {
    at.add(foot.samples[i].horizontal);
    heading.add(new V(0, 0, 1).applyQuaternion(foot.samples[i].foot));
  }
  return { at: at.divideScalar(to - from + 1), q: yaw(angle(heading)) };
}

export function plant(feet: Foot[], roots: V[]) {
  // A turning foot can remain near the ground throughout the stop.
  // Allow it one short adjustment *after* the other foot takes weight.
  const last = feet.map((f) => f.locks.at(-1)!);
  const start = Math.max(...last.map((l) => l.from)) + 1;
  const end = start + 12;
  feet.forEach((foot, k) => {
    const lock = last[k];
    const before = { from: lock.from, to: start },
      after = { from: end, to: lock.to };
    if (start - lock.from < 6 || lock.to - end < 20) return;
    const a = anchor(foot, before),
      b = anchor(foot, after);
    if (a.q.angleTo(b.q) < 0.58 && a.at.distanceTo(b.at) < 0.085) return;
    foot.locks.splice(-1, 1, before, after);
  });

  return feet.map((foot, k) => {
    const { locks, samples, soleHeight, scale } = foot;
    const lifts = smoothPath(
      samples.map((s) => s.lift),
      1,
    );
    const anchors = locks.map((l) => ({ ...l, ...anchor(foot, l) }));
    // Some turns already have two distinct locks with only a low, twisting
    // skim between them. Use the same plant-to-plant step for those gaps.
    const a = anchors.at(-2),
      b = anchors.at(-1);
    const supported = a && b && feet[1 - k].locks.some((l) => l.from <= a.to && l.to >= b.from);
    const step =
      a && b && supported && b.from - a.to >= 5 && b.from - a.to <= 14 && a.at.distanceTo(b.at) < 0.72 * scale
        ? { a, b }
        : null;
    const aligned = samples.map((s, i) => {
      const at = s.horizontal.clone();
      const shoe = { foot: s.foot.clone(), toe: s.toe.clone() };
      let lift = lifts[i] * scale;
      if (step && i >= step.a.to && i <= step.b.from) {
        const { a, b } = step;
        const t = smooth(a.to + 1, b.from - 1, i);
        const weight = Math.sin((Math.PI * (i - a.to)) / (b.from - a.to)) ** 2;
        at.copy(a.at).lerp(b.at, t);
        shoe.foot.copy(a.q).slerp(b.q, t);
        shoe.toe.copy(shoe.foot);
        lift = 0.048 * weight * scale;
        roots[i].x += (k === 0 ? -1 : 1) * 0.036 * weight * scale;
      } else {
        for (const l of anchors) {
          const distance = Math.max(l.from - i, i - l.to, 0);
          if (distance >= 4) continue;
          const w = smooth(4, 0, distance);
          const ref = samples[Math.max(l.from, Math.min(i, l.to))];
          // Decay the *difference* from the original boundary, so the
          // captured heel roll and swing start on time.
          for (const key of ['foot', 'toe'] as const) {
            const offset = l.q.clone().multiply(ref[key].clone().invert());
            shoe[key].premultiply(new Q().slerp(offset, w));
          }
          at.addScaledVector(l.at.clone().sub(ref.horizontal), w);
          lift *= smooth(0, 2, distance);
        }
        // Align the boot during the swing instead of swivelling it at touchdown.
        const next = anchors.find((l) => l.from > i);
        if (next && next.from - i < 9 && !anchors.some((l) => i >= l.from && i <= l.to)) {
          const y = angle(new V(0, 0, 1).applyQuaternion(shoe.foot));
          const target = angle(new V(0, 0, 1).applyQuaternion(next.q));
          const change = Math.atan2(Math.sin(target - y), Math.cos(target - y));
          const turn = yaw(change * smooth(9, 1, next.from - i));
          shoe.foot.premultiply(turn);
          shoe.toe.premultiply(turn);
        }
      }
      return { at, shoe, lift };
    });
    // Damp only the relative toe flexion while airborne. Filter in local
    // space so a fast change of heading cannot bend an otherwise rigid boot.
    const flex = aligned.map(({ shoe }) => shoe.foot.clone().invert().multiply(shoe.toe));
    aligned.forEach(({ at, shoe, lift }, i) => {
      if (i > 0 && i + 1 < aligned.length && !locks.some((l) => l.from <= i && i <= l.to)) {
        const mean = flex[i - 1].clone().slerp(flex[i + 1], 0.5);
        shoe.toe.copy(shoe.foot).multiply(flex[i].clone().slerp(mean, 0.55));
      }
    });
    rollBetween(aligned, 0, anchors[0].from, foot.roll, true);
    for (let i = 1; i < anchors.length; i++) rollBetween(aligned, anchors[i - 1].to, anchors[i].from, foot.roll);
    aligned.forEach(({ at, shoe, lift }) => {
      at.y = soleHeight(shoe.foot, shoe.toe) + lift;
    });
    return { locks, targets: aligned.map((f) => f.at), samples: aligned.map((f) => f.shoe) };
  });
}
