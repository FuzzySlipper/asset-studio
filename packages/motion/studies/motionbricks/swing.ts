import { Vector3 as V, Quaternion as Q } from 'three';

export type Shoe = { foot: Q; toe: Q };
export type Key = { at: V; shoe: Shoe; lift: number };

// Select the material bearing on the floor halfway through this angular
// increment, and cancel its motion. This permits the heel to lift around
// the ball. Pinning the ankle instead would drive the toe into a slide.
export function rollingStep(heel: V[], toe: V[], ball: V) {
  return (a: Shoe, b: Shoe) => {
    const foot = a.foot.clone().slerp(b.foot, 0.5);
    const tip = a.toe.clone().slerp(b.toe, 0.5);
    const up = new V(0, 1, 0).applyQuaternion(foot.invert());
    const tipUp = new V(0, 1, 0).applyQuaternion(tip.invert());
    const offset = ball.dot(up);
    let min = Infinity;
    for (const v of heel) min = Math.min(min, v.dot(up));
    for (const v of toe) min = Math.min(min, v.dot(tipUp) + offset);
    const footCenter = new V(),
      tipCenter = new V();
    let mass = 0;
    for (const v of heel) {
      const w = Math.max(0, min + 0.003 - v.dot(up));
      if (w > 0) {
        mass += w;
        footCenter.addScaledVector(v, w);
      }
    }
    for (const v of toe) {
      const w = Math.max(0, min + 0.003 - offset - v.dot(tipUp));
      if (w > 0) {
        mass += w;
        footCenter.addScaledVector(ball, w);
        tipCenter.addScaledVector(v, w);
      }
    }
    const material = (q: Shoe) =>
      footCenter.clone().applyQuaternion(q.foot).add(tipCenter.clone().applyQuaternion(q.toe));
    return material(a)
      .sub(material(b))
      .multiplyScalar(1 / mass)
      .setY(0);
  };
}

// Blend gradually from a bearing sole at 3 mm to free swing at 25 mm.
function swingWeight(lift: number) {
  const t = Math.max(0, Math.min(1, (lift - 0.003) / 0.022));
  return t * t * (3 - 2 * t);
}

// Connect anchors through the swing. Redistribute the remaining displacement where the foot
// actually clears the ground. Touchdown and push-off roll about the sole.
export function rollBetween(
  keys: Key[],
  from: number,
  to: number,
  step: (a: Shoe, b: Shoe) => V,
  openStart = false,
) {
  if (to - from < 1) return;
  // Leave a shuffle with no distinct lift alone. A partial first step
  // can roll backwards from its only anchor.
  if (!openStart && !keys.slice(from, to + 1).some((key) => key.lift >= 0.009)) return;
  // Schedule yaw over the whole swing, keeping the captured pitch and
  // roll. Turning all at once when the shoe clears the ground causes a snap.
  const heading = (q: Q) => 2 * Math.atan2(q.y, q.w);
  const wrap = (x: number) => Math.atan2(Math.sin(x), Math.cos(x));
  const first = heading(keys[from].shoe.foot);
  let totalYaw = 0,
    available = 0;
  const progress = [0],
    weights: number[] = [];
  for (let i = from + 1; i <= to; i++) {
    totalYaw += wrap(heading(keys[i].shoe.foot) - heading(keys[i - 1].shoe.foot));
    const weight = swingWeight((keys[i - 1].lift + keys[i].lift) * 0.5);
    weights.push(weight);
    available += weight;
    progress.push(available);
  }
  if (!openStart && available < 0.1) return;
  for (let i = from + (openStart ? 0 : 1); i < to; i++) {
    const u = available >= 0.1 ? progress[i - from] / available : 1;
    const planned = first + totalYaw * u;
    const shoe = keys[i].shoe;
    const rotation = new Q().setFromAxisAngle(new V(0, 1, 0), wrap(planned - heading(shoe.foot)));
    shoe.foot.premultiply(rotation);
    shoe.toe.premultiply(rotation);
  }
  const sum = new V();
  const travel: V[] = [];
  for (let i = from; i < to; i++) {
    const a = keys[i],
      b = keys[i + 1];
    const weight = weights[i - from];
    const raw = b.at.clone().sub(a.at).setY(0);
    const move = weight === 1 ? raw : step(a.shoe, b.shoe).lerp(raw, weight);
    travel.push(move);
    sum.add(move);
  }
  if (openStart && available < 0.1) {
    for (let i = to - 1; i >= from; i--) keys[i].at.copy(keys[i + 1].at).sub(travel[i - from]);
    return;
  }

  const remaining = keys[to].at.clone().sub(keys[from].at).setY(0).sub(sum);
  for (let i = from + 1; i < to; i++) {
    const edge = i - from - 1;
    keys[i].at
      .copy(keys[i - 1].at)
      .add(travel[edge])
      .addScaledVector(remaining, weights[edge] / available);
  }
}
