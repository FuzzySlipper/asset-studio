/** Joint refinement of the wrist and 15 phalanges against the drawn weapon.
 * Work in scaled weapon space, in millimetres. The initial grip supplies the
 * handedness, grip style and direction. The fit never changes weapon scale.
 */
import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import type { DetectedWeaponHandle, HandRigData } from './grip-solver.js';
import { GRIP_MIN_WRAP_DEG } from './grip-wrap.js';
import { gripDistance } from './grip-distance.js';

const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);

/** Limited-memory BFGS with backtracking. Scaled variables make a unit step
 * on any joint move its pad by roughly one millimetre. */
function minimize(x: number[], loss: (x: number[], grad: number[]) => number, steps: number) {
  const history: { dx: number[]; dg: number[]; curvature: number; alpha: number }[] = [];
  let g = x.map(() => 0);
  let value = loss(x, g);
  for (let iter = 0; iter < steps; iter++) {
    const p = g.slice();
    for (let i = history.length - 1; i >= 0; i--) {
      const pair = history[i];
      pair.alpha = dot(p, pair.dx) / pair.curvature;
      for (let k = 0; k < p.length; k++) p[k] -= pair.alpha * pair.dg[k];
    }
    const last = history.at(-1);
    const scale = last ? last.curvature / dot(last.dg, last.dg) : 1 / Math.max(1, Math.sqrt(dot(p, p)) / 6);
    for (let k = 0; k < p.length; k++) p[k] *= scale;
    for (const pair of history) {
      const beta = dot(p, pair.dg) / pair.curvature;
      for (let k = 0; k < p.length; k++) p[k] += (pair.alpha - beta) * pair.dx[k];
    }
    const slope = dot(g, p);
    let accepted = false;
    for (let step = 1; step >= 1 / 1024; step *= 0.5) {
      const next = x.map((v, i) => v - step * p[i]);
      const grad = g.map(() => 0);
      const result = loss(next, grad);
      if (!(result < value - 0.0001 * step * slope)) continue;
      const dx = next.map((v, i) => v - x[i]), dg = grad.map((v, i) => v - g[i]);
      const curvature = dot(dx, dg);
      if (curvature > 1e-9) {
        history.push({ dx, dg, curvature, alpha: 0 });
        if (history.length > 7) history.shift();
      }
      if (value - result < 0.000002 * value) return next;
      x = next;
      value = result;
      g = grad;
      accepted = true;
      break;
    }
    if (!accepted) break;
  }
  return x;
}

interface SurfaceOptions {
  /** Target for the pad of the working index in drawn weapon space. */
  triggerMm?: Vector3;
  support?: boolean;
  lockWrist?: boolean;
  indexOnly?: boolean;
  /** Extra fit pass only when a finger touches without wrapping or misses the trigger pad target. */
  repair?: 'wrap' | 'trigger';
}

export function refineGripSurface(
  hand: HandRigData, triangles: Float32Array, handle: DetectedWeaponHandle,
  mount: Matrix4, seed: Quaternion[], opts: SurfaceOptions,
) {
  const { triggerMm, support, lockWrist } = opts;
  const bones = hand.fingerBones;
  const initial = mount.clone().invert();
  const inWeapon = (v: Vector3) => v.clone().applyMatrix4(initial).multiplyScalar(1000);
  const knuckle = (k: number) => inWeapon(new Vector3().setFromMatrixPosition(bones[k-1].restHandMatrix));
  const pivot = knuckle(7).lerp(knuckle(10), 0.5);
  const center = new Vector3(...handle.center).multiplyScalar(1000);
  const axis = new Vector3(...handle.axis).normalize();
  const station = center.clone().addScaledVector(axis, pivot.clone().sub(center).dot(axis));
  const field = gripDistance(triangles, triggerMm ? pivot.clone().lerp(triggerMm, 0.3) : station);
  if (!field) return null;

  // Light anatomical guides keep digits on opposite sides when the initial
  // placement starts deep inside the handle. Fade them out as contact takes over.
  const guides = new Map<number, Vector3>();
  const width = Math.max(16, Math.min(25, knuckle(4).distanceTo(knuckle(13)) / 3));
  const radius = Math.min(38, Math.max(8, handle.radiusM * 1000)) + 8;
  const outward = hand.palmIn.clone().transformDirection(initial).negate().projectOnPlane(axis).normalize();
  const forward = hand.palmZ.clone().transformDirection(initial).projectOnPlane(axis).normalize();
  const reach = forward.clone().addScaledVector(outward, -forward.dot(outward)).normalize();
  const base = new Vector3();
  const radial = axis.clone().multiplyScalar(knuckle(4).sub(knuckle(13)).dot(axis) > 0 ? 1 : -1);
  if (triggerMm) {
    const aim = new Vector3(...(handle.aimAxis ?? handle.forwardAxis)).normalize();
    const up = new Vector3(...(handle.aimUp ?? handle.axis)).projectOnPlane(aim).normalize();
    const side = new Vector3().crossVectors(aim, up).multiplyScalar(hand.side === 'R' ? 1 : -1);
    // Approach the trigger from the side of the guard. The other fingers wrap
    // below the receiver. Use the grip's inclination for a raked pistol handle.
    const rake = Math.abs(axis.dot(up)) > 0.45;
    const behind = triggerMm.clone().addScaledVector(aim, -4 * width);
    // On a sloping grip guide the knuckles clear of the backstrap before
    // tightening. A straight stock wraps downward below the receiver.
    const front = rake ? aim.clone().projectOnPlane(axis).normalize() : up.clone().negate();
    const reachMm = radius * (rake ? 1.5 : 1);
    base.copy(behind).addScaledVector(side, radius + 6).addScaledVector(up, -width).sub(pivot);
    if (rake) base.addScaledVector(side, 7);
    for (let f = 0; f < 3; f++) {
      const k = 7 + f * 3;
      const row = behind.clone();
      if (rake) row.addScaledVector(axis, -(0.6 + f * 1.18) * width);
      else row.addScaledVector(aim, (0.1 - f) * width).addScaledVector(up, -0.15 * width);
      guides.set(k, row.clone().addScaledVector(side, radius + 6));
      guides.set(k+1, row.clone().addScaledVector(side, radius * 0.5).addScaledVector(front, reachMm));
      guides.set(k+2, row.clone().addScaledVector(side, -radius * 0.45).addScaledVector(front, reachMm));
    }
    guides.set(5, triggerMm.clone().addScaledVector(side, radius * 0.9).addScaledVector(aim, -width * 1.2));
    guides.set(6, triggerMm.clone().addScaledVector(side, width * 0.6).addScaledVector(aim, -width * 0.25));
    guides.set(2, behind.clone().addScaledVector(side, radius * 0.7).addScaledVector(up, 2.4 * width).addScaledVector(aim, -width));
    guides.set(3, behind.clone().addScaledVector(side, -radius * 0.25).addScaledVector(up, 2.8 * width));
  } else {
    for (let f = 0; f < 4; f++) {
      const k = 4 + f * 3;
      const row = station.clone().addScaledVector(radial, (1.5 - f) * width);
      guides.set(k, row.clone().addScaledVector(outward, radius).addScaledVector(reach, radius * 0.6));
      guides.set(k+1, row.clone().addScaledVector(outward, -radius * 0.15).addScaledVector(reach, radius));
      guides.set(k+2, row.clone().addScaledVector(outward, -radius * 0.85).addScaledVector(reach, radius * 0.5));
    }
    const thumb = station.clone().addScaledVector(radial, width * 1.85);
    guides.set(2, thumb.clone().addScaledVector(reach, -radius).addScaledVector(outward, radius * 0.45));
    guides.set(3, thumb.clone().addScaledVector(reach, -radius).addScaledVector(outward, -radius * 0.3));

  }
  if (lockWrist || opts.indexOnly) base.setScalar(0);
  else base.clampLength(0, support ? 100 : 46);

  const vectors = () => Array.from({length:16}, () => new Vector3());
  const pos = vectors(), torque = vectors(), force = vectors();
  const rot = seed.map(() => new Quaternion()), q = seed.map(() => new Quaternion());
  const seedRot = new Quaternion().setFromRotationMatrix(initial);
  const stride = [40, ...bones.map(b => [29, 21, 13][b.seg])];
  const offsets = bones.map(b => b.restLocalPos.clone().multiplyScalar(1000));
  const groups = Array.from({length:16}, () => [] as number[]);
  const samples = hand.surface.map(({ bind, lead, weights }, i) => {
    groups[lead].push(i);
    const influences = weights.map(([k,w]) => {
      const local = bind.clone();
      if (k) local.applyMatrix4(bones[k-1].invRestHandMatrix);
      return { k, w, local: local.multiplyScalar(1000), arm: new Vector3() };
    });
    return { bind, influences, point: new Vector3(), normal: new Vector3(), gap: 0, pressure: 0 };
  });
  if (groups.some(g => !g.length)) return null;
  const pads = groups.map((g, k) => {
    if (!k || k % 3) return g;
    const dir = bones[k-1].restSegDirHand;
    const end = g.reduce((max,i) => Math.max(max, samples[i].bind.dot(dir)), -Infinity);
    return g.filter(i => samples[i].bind.dot(dir) >= end - 0.012);
  });
  const origin = new Vector3().setFromMatrixPosition(initial).multiplyScalar(1000);
  const wristPivot = pivot.clone();
  const euler = new Euler(), turn = new Quaternion(), tmp = new Vector3();
  const nearest: number[] = [];
  const pressed = new Vector3();
  const delta = new Vector3();
  const wrap = opts.repair === 'wrap';
  const scale = [triggerMm || support ? 0.15 : 0.35, triggerMm || support ? 0.45 : wrap ? 0.5 : 1.1,
    ...bones.map(b => [0.46,0.55,0.9][b.seg] *
      (b.finger === 'thumb' || (triggerMm && b.finger === 'index') ? 0.42 : wrap ? 0.5 : 1))];
  // A fingertip can touch a thick hilt while barely hooking around it.
  // Use the same palm-relative angular convention as measureGripClosure.
  const wrapAngle = (GRIP_MIN_WRAP_DEG + 21) * Math.PI / 180;
  const boundary = hand.palmIn.clone().multiplyScalar(-Math.sin(wrapAngle))
    .addScaledVector(hand.palmZ, -Math.cos(wrapAngle));
  const edge = new Vector3();
  // Include the index only for full wraps. The other fingers form a row
  // along the grip even when their nearest surface is the trigger guard.
  const rowJoints = wrap ? [5, 6, 8, 9, 11, 12] : [8, 9, 11, 12];
  const spacingAxis = wrap ? radial : axis;
  let collision = 0, guide = 0;
  function loss(x: number[], grad: number[]) {
    let energy = 0;
    for (let i = 0; i < x.length; i++) {
      const j = Math.floor(i/3);
      const limit = j === 0 ? 32 : j === 1 ? 22 : [21, 14, 8][(j-2)%3];
      const excess = x[i] - Math.min(limit, Math.max(-limit, x[i]));
      grad[i] = scale[j] ** 2 * x[i] + 30 * excess;
      energy += 0.5 * (scale[j] ** 2 * x[i] ** 2 + 30 * excess ** 2);
    }
    wristPivot.fromArray(x).add(pivot).add(base);
    for (let k = 0; k <= 15; k++) {
      const i = (k+1)*3, r = stride[k];
      turn.setFromEuler(euler.set(x[i]/r, x[i+1]/r, x[i+2]/r));
      force[k].setScalar(0);
      torque[k].setScalar(0);
      if (!k) {
        pos[0].copy(origin).sub(pivot).applyQuaternion(turn).add(wristPivot);
        rot[0].multiplyQuaternions(turn, seedRot);
        q[0].copy(turn);
      } else {
        const parent = bones[k-1].parentLocalIdx;
        q[k].multiplyQuaternions(seed[k], turn);
        rot[k].multiplyQuaternions(rot[parent], q[k]);
        pos[k].copy(offsets[k-1]).applyQuaternion(rot[parent]).add(pos[parent]);
      }
    }
    for (const s of samples) {
      s.point.setScalar(0);
      for (const {k,w,local,arm} of s.influences) {
        arm.copy(local).applyQuaternion(rot[k]);
        s.point.addScaledVector(arm,w).addScaledVector(pos[k],w);
      }
      s.gap = field!(s.point, s.normal);
      const depth = Math.min(0, s.gap + 0.25);
      energy += 0.5 * collision * depth * depth;
      s.pressure = collision * depth;
    }
    // Pull only a small contact patch toward the weapon. Pulling the whole
    // pad flattens fingers against the grip and overpowers the collision term.
    for (let k = 0; k <= 15; k++) {
      if (k === 1 || (triggerMm && k >= 4 && k <= 6)) continue;
      nearest.length = 0;
      for (const id of pads[k]) {
        const d = samples[id].gap;
        if (nearest.length === 6 && d >= samples[nearest[5]].gap) continue;
        let n = Math.min(5, nearest.length);
        while (n && samples[nearest[n-1]].gap > d) {
          nearest[n] = nearest[n-1];
          n--;
        }
        nearest[n] = id;
      }
      const weight = (k === 0 ? 2 : k % 3 ? 1 : 3.8) / nearest.length;
      for (const i of nearest) {
        const gap = Math.max(0, samples[i].gap - 0.6);
        samples[i].pressure += gap * weight;
        energy += 0.5 * weight * gap * gap;
      }
    }
    for (const s of samples) s.normal.multiplyScalar(s.pressure);
    if (triggerMm) {
      pressed.setScalar(0);
      for (const id of pads[6]) pressed.add(samples[id].point);
      pressed.divideScalar(pads[6].length).sub(triggerMm);
      // Tighten only a missed pad. The rest of the hand is still free
      // to move around the guard during this pass.
      const weight = opts.repair === 'trigger' ? 90 : 4;
      energy += 0.5 * weight * pressed.lengthSq();
      for (const id of pads[6]) samples[id].normal.addScaledVector(pressed, weight / pads[6].length);
    } else if (wrap) {
      edge.copy(boundary).applyQuaternion(rot[0]);
      for (const k of [6, 9, 12, 15]) {
        delta.setScalar(0);
        for (const id of groups[k]) delta.add(samples[id].point);
        delta.divideScalar(groups[k].length).sub(station).projectOnPlane(axis);
        const shortfall = Math.max(0, edge.dot(delta));
        if (!shortfall) continue;
        const penalty = 6 * shortfall;
        energy += 0.5 * penalty * shortfall;
        // The plane turns with the palm. Its derivative cancels the part
        // of the fingertip torque that only spins the entire hand.
        torque[0].addScaledVector(tmp.crossVectors(edge, delta), penalty);
        tmp.copy(edge).projectOnPlane(axis);
        for (const id of groups[k]) samples[id].normal.addScaledVector(tmp, penalty / groups[k].length);
      }
    }
    for (const [k, target] of guides) {
      delta.subVectors(pos[k], target);
      energy += 0.5 * guide * delta.lengthSq();
      force[k].addScaledVector(delta, guide);
    }
    if (opts.repair) {
      for (const k of rowJoints) {
        delta.subVectors(pos[k], pos[k + 3]).addScaledVector(spacingAxis, -width);
        const stiffness = 0.6;
        energy += 0.5 * stiffness * delta.lengthSq();
        force[k].addScaledVector(delta, stiffness);
        force[k + 3].addScaledVector(delta, -stiffness);
      }
    }
    for (const [a,b] of [[4,7],[7,10],[10,13],[1,4],[1,7]]) {
      for (let j = a+1; j <= a+2; j++) for (let k = b+1; k <= b+2; k++) {
        delta.subVectors(pos[j], pos[k]);
        const d = delta.length(), overlap = Math.min(d - 0.8 * width, 0);
        if (overlap && d > 0) {
          energy += 4 * overlap ** 2;
          force[j].addScaledVector(delta, 8 * overlap / d);
          force[k].addScaledVector(delta, -8 * overlap / d);
        }
      }
    }
    // Differentiate linear blend skinning. Each weighted sample applies a
    // force at its actual offset, then each joint passes its moment up the chain.
    for (const s of samples) {
      if (!s.normal.lengthSq()) continue;
      for (const {k,w,arm} of s.influences) {
        force[k].addScaledVector(s.normal,w);
        torque[k].addScaledVector(tmp.crossVectors(arm,s.normal),w);
      }
    }
    for (let k = 15; k >= 0; k--) {
      const i = 3*(k+1), r = stride[k];
      if (k) {
        const parent = bones[k-1].parentLocalIdx;
        force[parent].add(force[k]);
        torque[parent].add(torque[k]).add(tmp.crossVectors(delta.subVectors(pos[k], pos[parent]), force[k]));
        turn.copy(rot[parent]).multiply(seed[k]).invert();
        torque[k].applyQuaternion(turn);
      } else {
        torque[k].add(tmp.crossVectors(delta.subVectors(pos[0], wristPivot), force[0]));
        for (let j = 0; j < 3; j++) grad[j] += force[0].getComponent(j);
      }
      const {x:tx,y:ty,z:tz} = torque[k];
      const ax = x[i]/r, ay = x[i+1]/r;
      grad[i] += tx/r;
      grad[i+1] += (ty*Math.cos(ax) + tz*Math.sin(ax))/r;
      grad[i+2] += (tx*Math.sin(ay) + Math.cos(ay)*(tz*Math.cos(ax)-ty*Math.sin(ax)))/r;
    }
    if (lockWrist) grad.fill(0,0,6);
    if (opts.indexOnly) {
      grad.fill(0, 0, 15);
      grad.fill(0, 24);
    }
    return energy;
  }

  let x = Array(51).fill(0);
  const stages = opts.indexOnly ? [[0.25,0,18],[8,0,32]]
    : opts.repair ? [[0.02,2,55],[0.6,0.6,55],[12,0.05,100],[25,0.02,60]]
    : [[0.02,2,55],[0.6,0.6,55],[8,0.08,70]];
  for (const [weight, attraction, iterations] of stages) {
    collision = weight;
    guide = attraction;
    x = minimize(x, loss, iterations);
  }
  loss(x, Array(51).fill(0));
  const minGap = () => samples.reduce((d,s) => Math.min(d,s.gap), 0);
  if (!opts.indexOnly && minGap() < -1.5) {
    // If a curled finger started inside a solid, walk back out before settling.
    collision = 18;
    guide = 0.025;
    x = minimize(x, loss, 100);
    loss(x, Array(51).fill(0));
  }
  const gaps = groups.map(g => g.reduce((d,i) => Math.min(d,samples[i].gap), Infinity));
  const socket = new Matrix4().makeRotationFromQuaternion(rot[0]).setPosition(pos[0].clone().multiplyScalar(0.001)).invert();
  return { socket, q, gaps, pad: triggerMm && pressed.clone().add(triggerMm), triggerErrorMm: triggerMm ? pressed.length() : undefined };
}
