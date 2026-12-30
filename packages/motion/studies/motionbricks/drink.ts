import { AnimationClip, Bone, Quaternion as Q, Vector3 as V, type SkinnedMesh } from 'three';
import { blendHandAngles, handAngles } from '../../src/authoring/hand-layer.ts';
import { type actor } from './fit.ts';
import { restAngles, settleFingers, smoothLift } from './lap.ts';
import { lapSurface } from './lap-surface.ts';
import { smooth } from './contacts.ts';
import { fitCup, home, cupHeight, lipRadius } from './cup-grip.ts';
import { fps } from './soma.ts';
import { expressions, setExpression, type CupFrame } from './cup-track.ts';

type Character = Awaited<ReturnType<typeof actor>>;
const X = new V(1, 0, 0),
  Y = new V(0, 1, 0),
  Z = new V(0, 0, 1);
const rot = (axis: V, a: number) => new Q().setFromAxisAngle(axis, a);
const orientation = (yaw: number, pitch: number, roll = 0) =>
  rot(Y, yaw).multiply(rot(X, pitch)).multiply(rot(Z, roll));
const pos = (b: Bone) => b.getWorldPosition(new V());
const world = (b: Bone) => b.getWorldQuaternion(new Q());
function turn(b: Bone, q: Q) {
  b.quaternion.copy(b.parent!.getWorldQuaternion(new Q()).invert().multiply(q));
}
const ease = (start: number, end: number, t: number) => {
  const x = Math.max(0, Math.min(1, (t - start) / (end - start)));
  return x * x * x * (10 + x * (6 * x - 15));
};
const bump = (a: number, b: number, t: number) =>
  Math.sin(Math.PI * Math.max(0, Math.min(1, (t - a) / (b - a)))) ** 2;

export const beats = {
  reach: 0.26,
  grasp: 1.51,
  lift: 1.66,
  drink: 2.89,
  lowerCup: 4.18,
  place: 5.44,
  release: 5.82,
  rest: 6.62,
};
export const added = 5.2;

// Extend the quiet part of the sitting motion. Match the source clock's
// velocity on either side so the descent and rise keep their original pace.
export function seatClock(t: number, hold: number) {
  if (t < 0) return t;
  const length = hold + added;
  if (t >= length) return t - added;
  const ramp = 0.44;
  const rate = (hold - ramp) / (length - ramp);
  const start = (s: number) => s + ((rate - 1) * s * s) / (2 * ramp);
  if (t < ramp) return start(t);
  if (t > length - ramp) return hold - start(length - t);
  return start(ramp) + rate * (t - ramp);
}

// Prefer a moving central lower-lip vertex. The jaw morph distinguishes
// it from the nose, teeth, moustache and the stationary upper lip.
export function lipLandmark(face: SkinnedMesh, head: Bone) {
  const delta = face.geometry.morphAttributes.position?.[face.morphTargetDictionary!.mouth_open];
  const origin = pos(head);
  const v = new V();
  let best = -Infinity,
    index = -1;
  for (let i = 0; delta && i < delta.count; i++) {
    if (delta.getY(i) > -0.009) continue;
    face.getVertexPosition(i, v).sub(origin);
    if (Math.abs(v.x) > 0.007 || Math.abs(v.y) > 0.026) continue;
    const score = v.z - Math.abs(v.x) * 0.6 - Math.abs(v.y + 0.005) * 0.18;
    if (score > best) {
      best = score;
      index = i;
    }
  }
  // A missing mouth landmark would drive the rim into a different feature.
  if (index < 0) throw new Error('This drinking study needs a fitted lower lip with a mouth_open morph.');
  return index;
}

function arm(upper: Bone, lower: Bone, wrist: Bone) {
  const a = pos(upper),
    e = pos(lower),
    p = pos(wrist);
  const u = e.distanceTo(a),
    v = p.distanceTo(e);
  return { upper, lower, wrist, a, e, p, u, v, upperQ: world(upper), lowerQ: world(lower), q: world(wrist) };
}
function aim(direction: V, target: V) {
  return new Q().setFromUnitVectors(direction.normalize(), target.normalize());
}
// Work in world space to keep the stationary off hand where the lap
// solver put it, even when the spine and shoulders lean toward the cup.
function placeArm(base: ReturnType<typeof arm>, goal: V, q: Q, weight: number, swivel = 0) {
  const { upper, lower, wrist, a, e, p, u, v, upperQ, lowerQ } = base;
  const start = pos(upper),
    axis = goal.clone().sub(start);
  const d = Math.min(u + v - 0.001, axis.length());
  axis.normalize();
  const hinge = (u * u - v * v + d * d) / (2 * d);
  const pole = e
    .clone()
    .sub(a)
    .normalize()
    .lerp(new V(-0.66, -1, -0.12), weight);
  pole.addScaledVector(axis, -pole.dot(axis)).normalize().applyAxisAngle(axis, swivel);
  const elbow = start
    .clone()
    .addScaledVector(axis, hinge)
    .addScaledVector(pole, Math.sqrt(Math.max(0, u * u - hinge * hinge)));
  const fore = goal.clone().sub(elbow).normalize();
  turn(upper, aim(e.clone().sub(a), elbow.clone().sub(start)).multiply(upperQ));
  const swing = aim(p.clone().sub(e), fore);
  const twist = q.clone().multiply(base.q.clone().invert()).multiply(swing.clone().invert());
  const projected = fore.clone().multiplyScalar(fore.x * twist.x + fore.y * twist.y + fore.z * twist.z);
  const roll = new Q(projected.x, projected.y, projected.z, twist.w).normalize();
  turn(lower, roll.multiply(swing).multiply(lowerQ));
  turn(wrist, q);
  return pos(wrist).distanceTo(goal);
}
function expressionAt(t: number) {
  const blink = (x: number) => smooth(x - 0.085, x, t) * smooth(x + 0.13, x, t);
  const lid = Math.max(blink(-0.21), blink(3.17), blink(4.61), blink(6.68));
  const sip = ease(2.45, 2.87, t) * ease(4.59, 4.25, t);
  const blinkAmount = lid + (1 - lid) * sip * 0.34;
  return [blinkAmount, blinkAmount, 0.13 * sip, 0.105 * sip, 0.09 * bump(4.3, 6.7, t), 0.18 * bump(0.01, 1.48, t)];
}

// Rotate around the near lip of the tumbler during the sip. Spin the
// hand around the cylinder independently of this rim contact. The two
// stationary ends of the arc are the same material point on the table.
export function vesselPose(lip: V, up: number, swallow: number) {
  const gripHeight = cupHeight * 0.5;
  const tableCenter = home.clone().addScaledVector(Y, gripHeight);
  const tilt = up * (0.34 + 0.6 * swallow);
  const rim = orientation(-0.05 * up, -tilt);
  const atMouth = lip
    .clone()
    .add(new V(0, 0.00065, 0.0002))
    .sub(new V(0, gripHeight, -lipRadius).applyQuaternion(rim));
  const cup = tableCenter.lerp(atMouth, up);
  const arc = 4 * up * (1 - up);
  cup.y += arc * 0.068;
  cup.z += arc * 0.046;
  const cupQ = rim.multiply(rot(Y, 0.055 + 1.2 * up - 0.18 * swallow));
  return { cup, cupQ };
}

export function cupActor(body: Character) {
  const { mesh, skeleton, scene, finishSkin, hands } = body;
  const face = scene.getObjectByName('face') as SkinnedMesh;
  const b = (n: string) => skeleton.getBoneByName(n)!;
  const head = b('head'),
    restHead = world(head);
  const lipVertex = lipLandmark(face, head);
  const rest = skeleton.bones.map((bone) => ({ p: bone.position.clone(), q: bone.quaternion.clone() }));
  const layer = hands[1];
  const fit = fitCup(mesh, layer);
  const lap = lapSurface(mesh);
  function clear() {
    skeleton.bones.forEach((bone, i) => {
      bone.position.copy(rest[i].p);
      bone.quaternion.copy(rest[i].q);
    });
    setExpression(
      face,
      expressions.map(() => 0),
    );
    scene.updateMatrixWorld(true);
  }
  clear();
  function bake(source: AnimationClip, start: number, end: number, name: string) {
    const tracks = source.tracks.map((track) => {
      const [joint, field] = track.name.split('.');
      const bone = b(joint);
      const prop = field === 'position' ? bone.position : bone.quaternion;
      const interpolator = (
        track as unknown as { createInterpolant: () => { evaluate: (time: number) => ArrayLike<number> } }
      ).createInterpolant();
      return { track, prop, interpolator, values: [] as number[] };
    });
    const times: number[] = [],
      frames: CupFrame[] = [];
    const errors: number[] = [];
    const relaxed = restAngles(layer);
    for (const [finger, v] of Object.entries(handAngles({ spread: -0.85 }))) {
      if (finger !== 'thumb') relaxed[finger as keyof typeof relaxed].spread = v.spread;
    }
    const count = Math.round((source.duration + added) * fps) + 1;
    const limit = Array(count).fill(0);
    function pose(i: number, dy: number, mode: 'fit' | 'check' | 'bake') {
      const time = i / fps,
        t = time - start;
      const sample = start + seatClock(t, end - start);
      if (mode === 'bake') times.push(time);
      for (const { prop, interpolator } of tracks) prop.fromArray(interpolator.evaluate(sample));
      scene.updateMatrixWorld(true);
      const l = arm(b('upperarm_l'), b('lowerarm_l'), b('hand_l'));
      const r = arm(b('upperarm_r'), b('lowerarm_r'), b('hand_r'));
      const expression = expressionAt(t);
      setExpression(face, expression);
      const reach = ease(beats.reach, 1.4, t) * ease(beats.rest, 5.57, t);
      const open = smooth(0.18, 1.12, t) * smooth(6.7, 5.79, t);
      const up = ease(beats.lift, beats.drink, t) * ease(beats.place, beats.lowerCup, t);
      const swallow = ease(2.91, 3.76, t) * ease(4.57, 3.98, t);
      const look = ease(-0.57, 0.54, t) * ease(6.61, 5.43, t);
      const forward = ease(0.12, 1.32, t) * ease(2.85, 1.73, t) + ease(4.17, 5.41, t) * ease(6.73, 5.58, t);
      const posture = ease(-0.56, 0.06, t) * ease(end - start + added + 0.5, 6.55, t);
      const sourceHead = world(head);
      // Shorter arms need more torso reach before the fingers can
      // straddle a cup parked at the same point on the table.
      const short = Math.max(0, (0.56 - r.u - r.v) / 0.1);
      const bend = forward * (0.31 + 0.155 * short) + look * 0.042 + 0.018 * Math.sin(2.6 * t) * posture;
      for (const [j, w] of [0.42, 0.3, 0.18, 0.1].entries()) {
        const spine = b('spine_0' + (j + 1));
        turn(
          spine,
          orientation(-0.105 * forward * w, bend * w, (0.12 + 0.072 * short) * forward * w).multiply(world(spine)),
        );
      }
      const neck = b('neck_01');
      const pitch = 0.51 * look - 0.37 * up - 0.34 * swallow + 0.042 * bump(4.25, 4.87, t);
      const yaw = -0.44 * look + 0.37 * up;
      const desired = orientation(yaw, pitch, -0.04 * look).multiply(restHead);
      const lookQ = sourceHead.clone().slerp(desired, look);
      turn(neck, world(head).invert().premultiply(lookQ).slerp(new Q(), 0.58).multiply(world(neck)));
      turn(head, lookQ);
      const shoulder = b('clavicle_r');
      turn(shoulder, orientation(0.24 * forward, 0, -0.09 * up).multiply(world(shoulder)));
      placeArm(l, l.p, l.q, 0);
      head.updateWorldMatrix(true, true);
      const lip = face.getVertexPosition(lipVertex, new V());
      const { cup, cupQ } = vesselPose(lip, up, swallow);
      const grasp = cup.clone().sub(fit.center.clone().applyQuaternion(cupQ));
      const gripQ = cupQ.clone().multiply(fit.toPalm);
      const move = 4 * reach * (1 - reach);
      const wrist = r.p.clone().lerp(grasp, reach);
      // Clear the vessel during the turn and keep the reaching hand
      // outside the vessel until its fingers straddle the wall.
      const pass = ease(-2.36, -1.88, t) * ease(-0.58, -0.92, t);
      wrist.x -= 0.118 * move - 0.054 * pass;
      wrist.y += 0.12 * move + 0.089 * pass + dy;
      // The chair pose had a large sideways deviation at the wrist.
      // Move the wrist out and angle the fingers back over the knee.
      const wristQ = r.q
        .clone()
        .premultiply(rot(Y, 0.38 * posture - (0.35 + short * 0.22) * move))
        .slerp(gripQ, open);
      wrist.x -= 0.028 * posture * (1 - reach);
      const closed = smooth(1.18, beats.grasp, t) * smooth(beats.release, 5.48, t);
      const grip = blendHandAngles(fit.free, fit.grip, () => closed);
      const fingerPose = blendHandAngles(relaxed, grip, () => open);
      const qs = layer.rotations(fingerPose);
      layer.digits.forEach((d, i) => d.bone.quaternion.slerp(qs[i], posture));
      const error = placeArm(r, wrist, wristQ, reach, -0.54 * up + 0.28 * swallow);
      if (mode !== 'bake') {
        scene.updateMatrixWorld(true);
        lap.refresh();
        if (mode === 'fit') {
          settleFingers(layer, lap, 1, { angles: relaxed, lift: 0, rotation: new Q(), sideOffset: 0 });
        } else {
          const gap = lap.minimumGap(1);
          if (Number.isFinite(gap)) limit[i] = Math.max(-0.015 * posture * (1 - reach), 0.003 - gap);
        }
        return;
      }
      errors.push(error);
      finishSkin();
      for (const { values, prop } of tracks) values.push(...prop.toArray());
      // Eyes lead the turn toward the cup. Ease focus away from the
      // rim as it gets too close to the face.
      const focus = smooth(-0.68, -0.31, t) * smooth(6.14, 5.66, t);
      const gaze = [-0.2 * focus + 0.15 * look + 0.03 * up, 0.35 * focus - 0.23 * up];
      const fill = Math.min(0.76, 1 - (0.005 + 0.033 * Math.tan(0.34 + 0.6 * ease(2.91, 3.76, t))) / cupHeight);
      frames.push({ p: cup.toArray(), q: cupQ.toArray(), face: expression, gaze, fill });
    }
    // Fit the new relaxed posture to the dressed thigh, then carry its
    // skin clearance through the two intersections with the rest pose.
    pose(Math.round((start + 0.2) * fps), 0, 'fit');
    for (let i = 0; i < count; i++) {
      const t = i / fps - start;
      if ((t > -0.57 && t < 1.1) || (t > 6.0 && t < end - start + added + 0.52)) pose(i, 0, 'check');
    }
    const path = smoothLift(limit);
    for (let i = 0; i < count; i++) pose(i, path[i], 'bake');
    clear();
    const output = tracks.map(({ track, values }) => {
      const out = track.clone();
      out.times = Float32Array.from(times);
      out.values = Float32Array.from(values);
      return out;
    });
    return {
      clip: new AnimationClip(name, -1, output),
      track: { name, frames, fps, lipVertex },
      reachMm: Math.max(...errors) * 1000,
    };
  }
  return { bake, fit };
}
