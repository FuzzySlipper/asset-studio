import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  AnimationClip,
  Group,
  NumberKeyframeTrack,
  Quaternion as Q,
  QuaternionKeyframeTrack,
  Vector3 as V,
  type SkinnedMesh,
} from 'three';
import { loadGlbAsset } from '../../src/pack-loader.ts';
import { blendHandAngles } from '../../src/authoring/hand-layer.ts';
import { actor } from './fit.ts';
import { arm, placeArm, pos, turn, world } from './arm.ts';
import { fitCup } from './cup-grip.ts';
import { lipLandmark } from './drink.ts';
import { setExpression } from './cup-track.ts';
import {
  clock,
  layout,
  ramp,
  pulse,
  placements,
  yaw,
  angleBetween,
  frameRate,
  localPoint,
  type Timing,
} from './exchange.ts';

const X = new V(1, 0, 0),
  Z = new V(0, 0, 1);
const pitch = (v: number) => new Q().setFromAxisAngle(X, v);
const roll = (v: number) => new Q().setFromAxisAngle(Z, v);

export async function participant(
  id: string,
  k: number,
  timing: Timing,
  bodies: string,
  bank: string,
  pack: string,
) {
  const body = await actor(resolve(bodies, id + '.glb'), pack);
  const { mesh, scene, skeleton, hands } = body;
  const wrapper = new Group();
  wrapper.add(scene);
  const { animations } = await loadGlbAsset(
    new Uint8Array(readFileSync(resolve(bank, id + '.motions.glb'))).buffer,
  );
  const source = animations.find((c) => c.name === 'Drink_55_slow_L')!;
  const bone = (s: string) => skeleton.getBoneByName(s)!;
  const head = bone('head'),
    restHead = world(head);
  const face = scene.getObjectByName('face') as SkinnedMesh;
  const lip = lipLandmark(face, head);
  const contact = hands[1];
  const fit = fitCup(mesh, contact, layout);
  // Reserve clear bands above and below each grip. Check the actual
  // hand envelope in the cup frame, including the thumb and little finger.
  contact.apply(fit.grip);
  scene.updateMatrixWorld(true);
  const inverse = contact.hand.handBone.matrixWorld.clone().invert();
  const zones = [...new Set(mesh.geometry.index!.array)].flatMap((i) => {
    const name = skeleton.bones[mesh.geometry.attributes.skinIndex.getX(i)].name;
    return /^(hand|index|middle|ring|thumb|pinky)(_\d+)?_r$/.test(name) ? [{ i, name }] : [];
  });
  const heights = zones.map(
    ({ i }) =>
      mesh.getVertexPosition(i, new V()).applyMatrix4(inverse).applyQuaternion(fit.toPalm).sub(fit.center).y,
  );
  const band =
    k === 0
      ? layout.cupHeight / 2 - 0.009 - Math.max(...heights)
      : 0.009 - layout.cupHeight / 2 - Math.min(...heights);
  const center = fit.center.clone();
  center.y -= band;
  const seat = placements[k];
  const asLocal = yaw(-seat.yaw);
  const channels = source.tracks.map((tr) => {
    const [name, key] = tr.name.split('.');
    const joint = bone(name);
    const prop = key === 'position' ? joint.position : joint.quaternion;
    const sampler = (
      tr as unknown as { createInterpolant: () => { evaluate: (t: number) => ArrayLike<number> } }
    ).createInterpolant();
    return { tr, prop, sampler, values: [] as number[] };
  });
  const eyes = ['eye.L', 'eye.R'].map((name) => ({
    b: bone(name),
    rest: bone(name).quaternion.clone(),
    values: [] as number[],
  }));
  const morph: number[] = [];
  const armAt = (s: string) => arm(bone('upperarm_' + s), bone('lowerarm_' + s), bone('hand_' + s));
  const giver = k === 0;
  const delay = timing === 'late' ? 0.82 : 0;
  // Stature changes which way the partner has to look, independently
  // of who is offering the drink. Use the seated pose as the reference.
  for (const { prop, sampler } of channels) prop.fromArray(sampler.evaluate(3.94));
  scene.updateMatrixWorld(true);
  const eyeHeight = pos(eyes[0].b).y;
  const accept = timing !== 'decline';

  const short = Math.max(
    0,
    (0.563 -
      pos(bone('upperarm_r')).distanceTo(pos(bone('lowerarm_r'))) -
      pos(bone('lowerarm_r')).distanceTo(pos(bone('hand_r')))) /
      0.1,
  );
  function pose(t: number, transfer?: number, withdrawn = false, partnerHeight = eyeHeight) {
    // Solve in each participant's own station frame. Root placement is
    // applied exactly once, after the fitted twist and skin helper pass.
    wrapper.position.set(0, 0, 0);
    wrapper.quaternion.identity();
    const u = transfer === undefined ? -1 : t - transfer;
    const offered = ramp(t, clock.lift, clock.offer);
    const request = ramp(t, 2.06 + delay, 3.23 + delay);
    const draw = ramp(u, 0.47, 1.91);
    const down = ramp(u, 3.02, clock.put);
    const sip = giver || !accept ? 0 : ramp(u, 1.92, 2.8) * ramp(u, 3.59, 3.05);
    const retract = withdrawn ? ramp(u, clock.return + 0.13, clock.return + 1.28) : ramp(u, 0.17, 1.31);
    const returnToSeat = ramp(u, clock.put + 0.1, clock.put + 1.23);
    const reaching = giver ? ramp(t, 0.42, 1.5) * (1 - retract) : accept ? request * (1 - returnToSeat) : 0;
    const closed = giver
      ? ramp(t, 1.26, clock.pick) *
        (1 - (withdrawn ? ramp(u, clock.return + 0.04, clock.return + 0.39) : ramp(u, 0.025, 0.36)))
      : accept
        ? ramp(t, 3.04 + delay, clock.close + delay) * (1 - ramp(u, clock.put + 0.04, clock.put + 0.34))
        : 0;
    const pickup = ramp(t, 0.21, 1.32) * (1 - ramp(t, 2.69, 3.18));
    const crossing = giver
      ? offered * (1 - ramp(u, 0.14, 1.41))
      : accept
        ? ramp(t, 1.96 + delay, 3.12 + delay) * (1 - ramp(u, 0.52, 1.96))
        : 0;
    const placing = withdrawn
      ? pulse(u, 0.41, clock.return + 1.75)
      : down * (1 - ramp(u, clock.put + 0.14, clock.put + 1.48));
    const atDesk = giver ? pickup + (withdrawn ? placing : 0) : accept ? placing : 0;
    const restT = 3.94 + 0.066 * Math.sin(t * 1.56 + k * 0.72);
    for (const { prop, sampler } of channels) prop.fromArray(sampler.evaluate(restT));
    wrapper.updateMatrixWorld(true);
    const l = armAt('l'),
      r = armAt('r');
    const reachLean = 0.24 + 0.14 * short;
    const bend =
      0.019 * Math.sin(t * 2.7 + 0.86 * k) + atDesk * (0.225 + 0.083 * short) + crossing * (reachLean + 0.088);
    const sideLean = atDesk * 0.094 + crossing * (giver ? -0.065 : 0.095);
    for (const [i, weight] of [0.42, 0.3, 0.18, 0.1].entries()) {
      const spine = bone('spine_0' + (i + 1));
      turn(
        spine,
        yaw((crossing * (giver ? 0.15 : -0.036) - atDesk * 0.075) * weight)
          .multiply(pitch(bend * weight))
          .multiply(roll(sideLean * weight))
          .multiply(world(spine)),
      );
    }
    const glance = giver
      ? ramp(t, 0.03, 0.64) * (1 - ramp(t, 2.27, 3.14)) + 0.53 * pulse(u, 0.07, 1.46)
      : ramp(t, 1.09, 1.84) * (1 - ramp(u, accept ? clock.put + 0.47 : 0.2, accept ? clock.put + 1.17 : 1.1));
    const toPartner = ((giver ? 1 : -1) * Math.PI) / 2 - seat.yaw;
    const nod = giver ? pulse(t, 0.16, 0.72) + pulse(u, 0.53, 1.23) : pulse(t, 0.7, 1.34) + pulse(u, 4.91, 5.64);
    const shake = !accept && !giver ? 0.23 * Math.sin(10.6 * (t - 2.51)) * pulse(t, 2.45, 3.94) : 0;
    const lookCup = giver ? -0.204 + 0.3 * offered : -0.3;
    const nearFace = !giver && accept ? draw * (1 - down) : 0;
    const returnLook = giver && withdrawn ? placing : 0;
    const faceYaw = toPartner * (1 - glance) + lookCup * glance + shake + 0.2 * nearFace - 0.38 * returnLook;
    const facePitch =
      Math.atan2(eyeHeight - partnerHeight, 1.09) * (1 - glance) +
      glance * (0.395 + (giver ? 0.12 * (1 - offered) : 0)) -
      0.3 * nearFace -
      0.295 * sip +
      nod * 0.13 +
      0.35 * returnLook;
    const target = yaw(faceYaw)
      .multiply(pitch(facePitch))
      .multiply(roll(0.034 * Math.sin(1.7 * t + k)))
      .multiply(restHead);
    const neck = bone('neck_01');
    turn(neck, world(head).invert().premultiply(target).slerp(new Q(), 0.55).multiply(world(neck)));
    turn(head, target);
    const blink = (s: number) => ramp(t, s - 0.092, s) * (1 - ramp(t, s, s + 0.13));
    const lid = Math.max(
      blink(0.39 + 0.53 * k),
      blink(2.28 + 0.38 * k),
      blink(4.86 + 0.56 * k),
      blink(7.18 + 0.76 * k),
      0.33 * sip,
    );
    setExpression(face, [
      lid,
      lid,
      0.155 * nearFace,
      0.12 * nearFace,
      0.29 * (1 - glance) * (1 - nearFace),
      0.18 * nod,
    ]);
    for (const eye of eyes) eye.b.quaternion.copy(pitch(0.19 * glance - 0.025)).multiply(eye.rest);
    const clav = bone('clavicle_r');
    turn(
      clav,
      yaw(0.245 * reaching)
        .multiply(roll(-0.07 * nearFace))
        .multiply(world(clav)),
    );
    placeArm(l, l.p, l.q, 0);
    head.updateWorldMatrix(true, true);
    const mouth = face.getVertexPosition(lip, new V());
    const finish = (cup: V, q: Q) => {
      const rotation = asLocal
        .clone()
        .multiply(q)
        .multiply(yaw(giver ? 0 : -angleBetween));
      const dest = localPoint(cup, k).sub(center.clone().applyQuaternion(rotation));
      const arc = 4 * reaching * (1 - reaching);
      const wrist = r.p.clone().lerp(dest, reaching);
      wrist.x -= 0.09 * arc;
      wrist.y += 0.133 * arc;
      const qHand = rotation.multiply(fit.toPalm);
      const open = giver
        ? ramp(t, 0.31, 1.23) *
          (1 - (withdrawn ? ramp(u, clock.return + 0.34, clock.return + 1.36) : ramp(u, 0.34, 1.46)))
        : accept
          ? ramp(t, 1.98 + delay, 3.03 + delay) * (1 - ramp(u, clock.put + 0.25, clock.put + 1.28))
          : 0;
      // Pull the palm out of the lap before it arcs over the table rim.
      const clear = 4 * open * (1 - open);
      wrist.z -= 0.119 * clear * (1 + 0.26 * (1 - 2 * open));
      // Carry the elbow out and back through the near-vertical part
      // of the reach, where the unassisted IK plane can turn abruptly.
      const pole = r.e
        .clone()
        .sub(r.a)
        .normalize()
        .lerp(new V(-0.66, -1, -0.12), reaching)
        .addScaledVector(new V(-0.34, 0, -0.56), clear);
      const handQ = r.q
        .clone()
        .premultiply(yaw(-0.29 * arc))
        .slerp(qHand, open);
      const grip = blendHandAngles(fit.free, fit.grip, () => closed);
      const qs = contact.rotations(grip);
      contact.digits.forEach((d, i) => d.bone.quaternion.slerp(qs[i], open));
      const error = placeArm(r, wrist, handQ, reaching, -0.53 * nearFace + 0.25 * sip, pole);
      body.finishSkin();
      wrapper.position.set(seat.x, 0, seat.z);
      wrapper.quaternion.copy(yaw(seat.yaw));
      wrapper.updateMatrixWorld(true);
      return error;
    };
    return { mouth, finish, closed };
  }
  function record() {
    for (const ch of channels) ch.prop.toArray(ch.values, ch.values.length);
    for (const e of eyes) e.b.quaternion.toArray(e.values, e.values.length);
    morph.push(...face.morphTargetInfluences!);
  }
  function clip(name: string) {
    const times = Float32Array.from(
      { length: morph.length / face.morphTargetInfluences!.length },
      (_, i) => i / frameRate,
    );
    return new AnimationClip(name, -1, [
      ...channels.map(({ tr, values }) => {
        const out = tr.clone();
        out.times = times;
        out.values = Float32Array.from(values);
        return out;
      }),
      ...eyes.map(
        (eye) => new QuaternionKeyframeTrack(eye.b.name.replace('.', '') + '.quaternion', times, eye.values),
      ),
      new NumberKeyframeTrack('face.morphTargetInfluences', times, morph),
    ]);
  }
  return { id, pose, record, clip, body, eyeHeight, band, lip, zones };
}
