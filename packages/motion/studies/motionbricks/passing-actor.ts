import { resolve } from 'node:path';
import {
  AnimationClip,
  Group,
  NumberKeyframeTrack,
  Quaternion as Q,
  QuaternionKeyframeTrack,
  VectorKeyframeTrack,
  Vector3 as V,
  type SkinnedMesh,
} from 'three';
import { blendHandAngles, handAngles } from '../../src/authoring/hand-layer.ts';
import { actor } from './fit.ts';
import { arm, pos, turn, world, placeArm } from './arm.ts';
import { setExpression } from './cup-track.ts';
import { swingClearance } from './passing-clearance.ts';
import { restAngles } from './lap.ts';
import { exchangeGrip } from './exchange-grip.ts';
import { fitWalk, turnIn, type Walk } from './passing-walk.ts';
import {
  frameRate,
  ramp,
  pulse,
  yaw,
  localPoint,
  worldPoint,
  type Placement,
  type ExchangeTake,
} from './exchange.ts';

const X = new V(1, 0, 0),
  Z = new V(0, 0, 1);
const pitch = (t: number) => new Q().setFromAxisAngle(X, t),
  roll = (t: number) => new Q().setFromAxisAngle(Z, t);
export const gripAngle = Math.PI - 0.145;
export const offerAngle = Math.PI / 2 - turnIn + 0.17;
export type PassCue = {
  time: number;
  offer: number;
  receive: number;
  decision?: number;
  withdraw: boolean;
  partnerEye: number;
  peer: V;
  stop: Placement;
  timing: ExchangeTake['timing'];
  withinReach: boolean;
};

export async function walker(id: string, k: number, walk: Walk, bodies: string, pack: string, late: boolean) {
  const body = await actor(resolve(bodies, id + '.glb'), pack);
  const { scene, skeleton, hands, keyed, driven, scale } = body;
  const wrap = new Group();
  wrap.add(scene);
  const bone = (s: string) => skeleton.getBoneByName(s)!;
  const head = bone('head'),
    restHead = world(head);
  const face = scene.getObjectByName('face') as SkinnedMesh;
  const eyes = ['eye.L', 'eye.R'].map((name) => ({
    b: bone(name),
    rest: bone(name).quaternion.clone(),
    values: [] as number[],
  }));
  const giver = k === 0;
  const { contact, fit, center, zones, band } = exchangeGrip(body, k);
  const gait = fitWalk(body, walk, giver ? 37 : late ? 5 : 32);
  const rest = handAngles({
    cup: 0.16,
    spread: -0.4,
    curl: { thumb: 0.12, index: 0.12, middle: 0.16, ring: 0.18, pinky: 0.24 },
  });
  const relaxed = hands.map((h) => ({ ...rest, thumb: restAngles(h).thumb }));
  const clearance = swingClearance(body);
  const onset = giver ? 0.9 : 1.19;
  const right = () => arm(bone('upperarm_r'), bone('lowerarm_r'), bone('hand_r'));
  const mountYaw = offerAngle - (giver ? 0 : gripAngle) - ((giver ? 1 : -1) * Math.PI) / 2;
  const mount = yaw(mountYaw);
  const shoulderPose = (amount: number, breath: number) => {
    for (const [i, w] of [0.42, 0.3, 0.18, 0.1].entries()) {
      const b = bone('spine_0' + (i + 1));
      turn(
        b,
        yaw(-0.045 * w * amount)
          .multiply(pitch((amount * 0.115 + breath) * w))
          .multiply(world(b)),
      );
    }
    const clav = bone('clavicle_r');
    turn(clav, yaw(0.196 * amount).multiply(world(clav)));
  };
  gait.sample(gait.arrive, Infinity);
  const eyeHeight = pos(eyes[0].b).y;
  shoulderPose(1, 0);
  const r = right();
  const reach = {
    shoulder: r.a,
    wristToProp: center.clone().applyQuaternion(mount),
    armLength: r.u + r.v,
    across: -0.406,
  };
  const channels = keyed.map((b) => ({
    b,
    q: [] as number[],
    p: b.name === 'pelvis' || driven.includes(b) ? ([] as number[]) : undefined,
  }));
  const morph: number[] = [];
  function prepare(t: number, decision?: number) {
    wrap.position.set(0, 0, 0);
    wrap.quaternion.identity();
    wrap.updateMatrixWorld(true);
    // Remain in double support until the exchange actually resolves.
    const leave = decision === undefined ? Infinity : decision + onset;
    return { ...gait.sample(t, leave), leave };
  }
  function pose(
    { time: t, offer, receive, decision, withdraw, partnerEye, peer, stop, timing, withinReach }: PassCue,
    base: ReturnType<typeof prepare>,
  ) {
    const { root, leave } = base,
      u = decision === undefined ? -1 : t - decision;
    const atRest = ramp(t, gait.arrive - 0.87, gait.arrive) * (1 - ramp(t - leave, 0, 0.82));
    const refuse = !giver && timing === 'decline';
    const missed = !giver && !withinReach;
    const approach = ramp(t, receive, receive + 0.82);
    const present = ramp(t, offer, offer + 0.86);
    const weight = giver
      ? withdraw
        ? 1
        : 1 - ramp(u, 0.17, 1.07)
      : refuse
        ? 0
        : approach * (withdraw ? 1 - ramp(u, 0.01, 0.87) : 1);
    const offerWeight = present * (1 - ramp(u, 0.38, 1.24));
    const cross = giver ? offerWeight : weight * (1 - ramp(u, 0.53, 1.41));
    shoulderPose(cross, 0.018 * Math.sin(2.67 * t + k));
    const partner = localPoint(peer, k, stop).sub(root);
    const toPartner = Math.atan2(partner.x, partner.z);
    const toCup = Math.atan2(-0.406, Math.max(0.2, Math.abs(stop.x) - root.z));
    const look = giver
      ? pulse(t, offer - 0.19, offer + 1.13) + 0.55 * pulse(u, 0.16, 1.22)
      : ramp(t, receive - 0.56, receive + 0.2) * (1 - ramp(u, 0.17, 0.85));
    const notice = ramp(t, 0.18 + 0.19 * k, 1.25 + 0.13 * k) * (1 - ramp(t - leave, -0.31, 0.71));
    const nod = giver
      ? 0.09 * pulse(t, offer - 0.63, offer + 0.02) + 0.087 * pulse(u, 0.25, 0.84)
      : 0.15 * pulse(u, 0.37, 1.02);
    const shake = refuse ? 0.31 * Math.sin((t - receive) * 11) * pulse(t, receive - 0.21, receive + 1.15) : 0;
    const faceYaw = (toPartner * (1 - look) + toCup * look) * notice + shake;
    const facePitch =
      notice *
      (Math.atan2(eyeHeight - partnerEye, Math.hypot(partner.x, partner.z)) * (1 - look) + look * 0.39 + nod);
    const target = yaw(faceYaw)
      .multiply(pitch(facePitch))
      .multiply(roll(0.023 * Math.sin(2.05 * t + k)))
      .multiply(restHead);
    target.slerp(world(head), 0.24 * (1 - notice));
    const neck = bone('neck_01');
    turn(neck, world(head).invert().premultiply(target).slerp(new Q(), 0.52).multiply(world(neck)));
    turn(head, target);
    const blink = (s: number) => ramp(t - s, -0.09, 0) * (1 - ramp(t - s, 0, 0.13));
    const lid = Math.max(
      blink(0.58 + k * 0.36),
      blink(offer - 0.14 + k * 0.26),
      blink(leave + 0.04 + k * 0.33),
      blink(leave + 2.2),
    );
    setExpression(face, [lid, lid, 0, 0, (refuse ? 0.08 : 0.37) * notice, 0.18 * notice]);
    for (const eye of eyes) eye.b.quaternion.copy(pitch(0.125 * look)).multiply(eye.rest);
    hands.forEach((hand, i) => hand.apply(relaxed[i]));
    // Keep the natural swing, but move the arm plane outside the vest.
    for (const [side, sign] of [
      ['l', 1],
      ['r', -1],
    ] as const) {
      const upper = bone('upperarm_' + side);
      const offset = sign * (0.076 + 0.083 * atRest) * (side === 'l' ? 1 : 1 - weight);
      const axisZ = Z.clone().applyQuaternion(yaw(-turnIn * atRest));
      turn(upper, new Q().setFromAxisAngle(axisZ, offset).multiply(world(upper)));
      // The SOMA wrist includes a pronounced inward bend on these
      // shorter palms. Ease the hanging hand toward its forearm.
      const wrist = bone('hand_' + side),
        w = pos(wrist);
      const n = w
        .clone()
        .sub(pos(bone('lowerarm_' + side)))
        .normalize();
      const palm = pos(bone('middle_01_' + side))
        .sub(w)
        .normalize();
      turn(wrist, new Q().slerp(new Q().setFromUnitVectors(palm, n), 0.68).multiply(world(wrist)));
    }
    const r = right();
    const carryYaw = 0.135 - 0.43 * atRest;
    const carrier = base.steadied
      .clone()
      .add(
        new V(-0.153 * scale, 0.205 * scale + 0.018 * Math.sin(t * 2.8 + k), 0.363 * scale).applyQuaternion(
          yaw(-turnIn * atRest),
        ),
      );
    const carry = { center: worldPoint(carrier, k, stop), q: yaw(stop.yaw + carryYaw + (giver ? 0 : gripAngle)) };
    const close = giver
      ? withdraw
        ? 1
        : 1 - ramp(u, 0.01, 0.3)
      : missed || refuse
        ? 0
        : ramp(t, receive + 0.63, receive + 1);
    function finish(cup: V, orientation: Q) {
      const local = yaw(-stop.yaw)
        .multiply(orientation)
        .multiply(yaw(giver ? 0 : -gripAngle));
      const target = localPoint(cup, k, stop).sub(center.clone().applyQuaternion(local));
      // Limit the destination, before blending from the relaxed arm.
      if (missed)
        target
          .sub(r.a)
          .clampLength(0, (r.u + r.v) * 0.86)
          .add(r.a);
      const arc = 4 * weight * (1 - weight);
      const dest = r.p
        .clone()
        .lerp(target, weight)
        .add(new V(-0.068, 0.09, -0.062).multiplyScalar(arc));
      if (!giver) dest.addScaledVector(new V(-1, 0, 0).applyQuaternion(local), 0.083 * arc);
      const open = giver
        ? withdraw
          ? 1
          : 1 - ramp(u, 0.3, 1.1)
        : refuse
          ? 0
          : ramp(t, receive - 0.09, receive + 0.66) * (withdraw ? 1 - ramp(u, 0.18, 0.94) : 1);
      const turnHand = r.q.clone().slerp(local.multiply(fit.toPalm), open);
      const angles = blendHandAngles(fit.free, fit.grip, () => close);
      const qs = contact.rotations(angles);
      contact.digits.forEach((d, i) => d.bone.quaternion.slerp(qs[i], open));
      // A declined offer has a small open-handed stop gesture.
      const decline = refuse ? pulse(t, receive - 0.16, receive + 1.58) : 0;
      if (decline) {
        dest.lerp(r.a.clone().add(new V(-0.066, -0.126, 0.316)), decline);
        turnHand.slerp(yaw(-1.98).multiply(pitch(-1.47)).multiply(fit.toPalm), decline);
      }

      const error =
        weight > 0 || decline > 0 ? placeArm(r, dest, turnHand, Math.max(weight, decline), 0.09 * cross) : 0;
      // While the fingers are clear of the beaker, let the hand
      // follow the forearm through the bend. Fade out before contact.
      if ((weight > 0 && weight < 1) || decline > 0) {
        const wrist = pos(r.wrist);
        const axis = wrist.clone().sub(pos(r.lower)).normalize();
        const palm = pos(bone('middle_01_r')).sub(wrist).normalize();
        const angle = axis.angleTo(palm);
        const freedom = decline > 0 ? 0.45 * decline : ramp(weight, 0, 0.23) * (1 - ramp(weight, 0.64, 0.92));
        if (angle > 0.44 && freedom > 0) {
          const adjust = new Q().slerp(new Q().setFromUnitVectors(palm, axis), (freedom * (angle - 0.44)) / angle);
          turn(r.wrist, adjust.multiply(world(r.wrist)));
        }
      }
      body.finishSkin();
      clearance.sample(atRest, 1 - ramp(Math.max(weight, decline), 0.1, 0.7));
      wrap.position.set(stop.x, 0, stop.z);
      wrap.quaternion.copy(yaw(stop.yaw));
      wrap.updateMatrixWorld(true);
      return error;
    }
    return { carry, close, finish };
  }
  function record() {
    for (const { b, q, p } of channels) {
      b.quaternion.toArray(q, q.length);
      if (p) b.position.toArray(p, p.length);
    }
    for (const e of eyes) e.b.quaternion.toArray(e.values, e.values.length);
    morph.push(...face.morphTargetInfluences!);
  }
  function clip(name: string) {
    wrap.position.set(0, 0, 0);
    wrap.quaternion.identity();
    wrap.updateMatrixWorld(true);
    clearance.bake(channels);
    const times = Float32Array.from({ length: channels[0].q.length / 4 }, (_, i) => i / frameRate);
    return new AnimationClip(name, -1, [
      ...channels.flatMap(({ b, q, p }) => [
        new QuaternionKeyframeTrack(b.name + '.quaternion', times, q),
        ...(p ? [new VectorKeyframeTrack(b.name + '.position', times, p)] : []),
      ]),
      ...eyes.map((e) => new QuaternionKeyframeTrack(e.b.name.replace('.', '') + '.quaternion', times, e.values)),
      new NumberKeyframeTrack('face.morphTargetInfluences', times, morph),
    ]);
  }
  return {
    prepare,
    pose,
    record,
    clip,
    reach,
    eyeHeight,
    id,
    body,
    zones,
    band,
    arrive: gait.arrive,
    marks: (t: number, end: number) => gait.marks(t + onset, end),
  };
}
