import {
  Quaternion as Q,
  Vector3 as V,
  type SkinnedMesh,
  type AnimationClip,
  type Group,
  type KeyframeTrack,
} from 'three';
import { angleDelta, type GroundPose } from '../../src/authoring/rendezvous.ts';
import { pos, world, turn } from './arm.ts';
import { yaw, Y, ramp, type Role } from './exchange.ts';
import type { Stride } from './live-stride.ts';

const X = new V(1, 0, 0);
export const entry = 2.12,
  exit = 5.26;
const lerp = (x: number, y: number, t: number) => x + (y - x) * t;
export function reader(t: KeyframeTrack) {
  return (
    t as unknown as { createInterpolant(): { evaluate(time: number): ArrayLike<number> } }
  ).createInterpolant();
}

export function liveRig(scene: Group, source: AnimationClip, role: Role) {
  const prefix = role + '_',
    group = scene.getObjectByName(role)!;
  const mesh = scene.getObjectByName(prefix + 'bodyskin') as SkinnedMesh;
  const skeleton = mesh.skeleton;
  const channels = source.tracks
    .filter((t) => t.name.startsWith(prefix))
    .map((t) => {
      const [name, field] = t.name.split('.');
      const node = scene.getObjectByName(name)!;
      const sample = reader(t);
      // Two opposite arm swings from the fitted walk. Blend by foot
      // phase so the gait can change cadence without time-reversing a step.
      const endpoints = [0.299, 0.871, 6.569, 7.141].map((s) => Array.from(sample.evaluate(s)));
      const q = new Q(),
        v = new V(),
        q1 = new Q(),
        v1 = new V();
      function apply(t: number, swing: number, weight: number, after = false) {
        const a = after ? 2 : 0;
        const raw = sample.evaluate(t);
        if (field === 'quaternion') {
          node.quaternion.fromArray(raw);
          if (weight > 0)
            node.quaternion.slerp(q.fromArray(endpoints[a]).slerp(q1.fromArray(endpoints[a + 1]), swing), weight);
        } else if (field === 'position') {
          node.position.fromArray(raw);
          if (weight > 0)
            node.position.lerp(v.fromArray(endpoints[a]).lerp(v1.fromArray(endpoints[a + 1]), swing), weight);
        } else (node as SkinnedMesh).morphTargetInfluences!.splice(0, raw.length, ...Array.from(raw));
      }
      return { node, field, apply, name: t.name };
    });
  // The exported scene uses per-role names. The hand layer operates on
  // each skeleton independently and expects its original joint names.
  for (const bone of skeleton.bones) bone.name = bone.name.slice(prefix.length);
  const bone = (name: string) => skeleton.getBoneByName(name)!;
  const pelvis = bone('pelvis'),
    wrist = bone('hand_r');
  const ref = { p: group.position.clone(), q: group.quaternion.clone() };
  const zones = [...new Set(mesh.geometry.index!.array)].flatMap((i) => {
    const name = skeleton.bones[mesh.geometry.attributes.skinIndex.getX(i)].name;
    return /^(hand|index|middle|ring|thumb|pinky)(_[0-9]+)?_r$/.test(name) ? [{ i, name }] : [];
  });
  const legs = ['l', 'r'].map((s) => ({
    thigh: bone('thigh_' + s),
    calf: bone('calf_' + s),
    foot: bone('foot_' + s),
    toe: bone('ball_' + s),
  }));
  const hand = { body: { mesh }, zones };
  const size = pos(legs[0].thigh).distanceTo(pos(legs[0].calf)) + pos(legs[0].calf).distanceTo(pos(legs[0].foot));
  const giver = role === 'giver';
  function place(t: number, frame: GroundPose) {
    group.position
      .copy(ref.p)
      .applyQuaternion(yaw(frame.yaw))
      .add(new V(frame.x, 0, frame.z));
    group.quaternion.copy(yaw(frame.yaw)).multiply(ref.q);
    for (const c of channels) c.apply(t, 0, 0);
    group.updateMatrixWorld(true);
  }
  function capture(time: number) {
    place(time, { x: 0, z: 0, yaw: 0 });
    const across = pos(legs[0].thigh).sub(pos(legs[1].thigh));
    const p = pos(pelvis),
      angle = Math.atan2(-across.z, across.x);
    const base = { x: p.x, z: p.z, yaw: angle };
    const inv = yaw(-angle);
    const feet = legs.map(({ thigh, calf, foot, toe }) => {
      const hip = pos(thigh),
        knee = pos(calf),
        ankle = pos(foot);
      const dir = ankle.clone().sub(hip).normalize();
      const pole = knee.clone().sub(hip).projectOnPlane(dir).normalize().applyQuaternion(inv);
      const local = ankle.clone().sub(p).applyQuaternion(inv);
      const q = inv.clone().multiply(world(foot));
      const tip = inv.clone().multiply(world(toe));
      const thighQ = inv.clone().multiply(world(thigh)),
        calfQ = inv.clone().multiply(world(calf));
      const upper = knee.clone().sub(hip).applyQuaternion(inv),
        lower = ankle.clone().sub(knee).applyQuaternion(inv);
      return {
        local,
        y: ankle.y,
        q,
        tip,
        pole,
        thighQ,
        calfQ,
        upper,
        lower,
        a: upper.length(),
        b: lower.length(),
      };
    });
    return { base, feet, y: p.y, time };
  }
  const start = capture(entry),
    end = capture(exit);
  const facing = giver ? Math.PI / 2 : -Math.PI / 2;

  const reference = (after: boolean) => (after ? end : start);
  function walk(step: Stride, after: boolean) {
    const refPose = reference(after);
    const { root, sway, drive, progress: u } = step;
    const sign = step.swing === 0 ? 1 : -1;
    const swing = (giver ? 1 : -1) * (after ? -1 : 1) * sign * Math.cos(Math.PI * u);
    for (const ch of channels) ch.apply(refPose.time, 0.5 + 0.5 * swing, drive, after);
    const basis = yaw(root.yaw);
    const heading = root.yaw - refPose.base.yaw - angleDelta(refPose.base.yaw, facing) * drive;
    group.quaternion.copy(yaw(heading)).multiply(ref.q);
    group.position.set(0, 0, 0);
    group.updateMatrixWorld(true);
    const centre = new V(root.x, 0, root.z).addScaledVector(X.clone().applyQuaternion(basis), sway * 0.032);
    const hip = pos(pelvis);
    const targets = legs.map(({ thigh }, k) => {
      const pose = refPose.feet[k],
        plant = step.feet[k];
      const rot = yaw(plant.yaw);
      const pitch = k === step.swing ? step.pitch : 0;
      const footQ = rot.clone().multiply(new Q().setFromAxisAngle(X, pitch));
      const at = pose.local.clone();
      at.x *= plant.width;
      at.z *= ramp(plant.width, 0.64, 1);
      at.applyQuaternion(rot);
      at.x += plant.x;
      at.z += plant.z;
      // Toe-down rotation lowers the front of the boot relative
      // to the ankle. Give the swing the corresponding clearance.
      at.y =
        pose.y +
        (k === step.swing ? step.lift : 0) +
        size * (0.175 * Math.max(pitch, 0) + 0.045 * Math.max(-pitch, 0));
      const from = pos(thigh).sub(hip).add(centre);
      const reach = pose.a + pose.b - 0.003;
      const ceiling =
        at.y + Math.sqrt(Math.max(0, reach ** 2 - (at.x - from.x) ** 2 - (at.z - from.z) ** 2)) - from.y;
      return { pose, rot, at, footQ, ceiling };
    });
    // A small weight shift and vertical rise over the supporting leg.
    // Keep enough knee flexion to hit the actual heel position.
    const y = refPose.y + drive * (-0.052 + 0.035 * sway * sway) * size;
    const soft = (a: number, b: number) =>
      Math.min(a, b) - (Math.max(0, 0.017 - Math.abs(a - b)) ** 2 / 0.068) * drive;
    centre.y = soft(soft(y, targets[0].ceiling), targets[1].ceiling);
    group.position.copy(centre).sub(hip);
    group.updateMatrixWorld(true);
    legs.forEach(({ thigh, calf, foot, toe }, k) => {
      const { at, pose, rot, footQ } = targets[k];
      const origin = pos(thigh),
        ray = at.clone().sub(origin);
      const d = ray.length();
      ray.normalize();
      const hinge = (pose.a ** 2 - pose.b ** 2 + d * d) / (2 * d);
      const hint = pose.pole.clone().applyQuaternion(basis.clone().slerp(rot, 0.42));
      const bend = hint
        .projectOnPlane(ray)
        .normalize()
        .multiplyScalar(Math.sqrt(Math.max(0, pose.a ** 2 - hinge ** 2)));
      const upper = ray.clone().multiplyScalar(hinge).add(bend);
      const lower = at.clone().sub(origin).sub(upper);
      turn(
        thigh,
        new Q()
          .setFromUnitVectors(pose.upper.clone().applyQuaternion(basis).normalize(), upper.normalize())
          .multiply(basis)
          .multiply(pose.thighQ),
      );
      turn(
        calf,
        new Q()
          .setFromUnitVectors(pose.lower.clone().applyQuaternion(basis).normalize(), lower.normalize())
          .multiply(basis)
          .multiply(pose.calfQ),
      );
      turn(foot, footQ.clone().multiply(pose.q));
      turn(toe, footQ.clone().multiply(pose.tip));
    });
    group.updateMatrixWorld(true);
  }
  function level(mount: Q) {
    const rotation = world(wrist);
    const normal = Y.clone().applyQuaternion(rotation.clone().multiply(mount));
    turn(wrist, new Q().setFromUnitVectors(normal, Y).multiply(rotation));
    group.updateMatrixWorld(true);
  }

  return {
    mesh,
    hand,
    legs,
    group,
    skeleton,
    role,
    wrist,
    walk,
    place,
    level,
    channels,
    pelvis,
    start,
    end,
    scale: size / 0.9,
  };
}
