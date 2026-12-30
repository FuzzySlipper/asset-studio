import { readFileSync } from 'node:fs';
import {
  AnimationClip,
  Bone,
  Matrix4,
  Quaternion as Q,
  QuaternionKeyframeTrack,
  Vector3 as V,
  VectorKeyframeTrack,
} from 'three';
import { loadGlbAsset } from '../../src/pack-loader.ts';
import { loadMpfbSkeleton, registerMpfbPack } from '../../../parahuman/src/kernel/pack-reader.ts';
import { compileRulesForRest, solveTwistAndHelpers } from '../../../parahuman/src/kernel/rules-solver.ts';
import { bindHandLayer } from '../../src/authoring/hand-layer.ts';
import { lapSurface } from './lap-surface.ts';
import {
  handPose,
  handPhase,
  smoothLift,
  fitRest,
  supportCost,
  settleFingers,
  restAngles,
  type RestFit,
  type PriorFrame,
} from './lap.ts';
import { delta, smooth, smoothPath, sole, footPath, plant } from './contacts.ts';
import { flat, fps, type Pose } from './soma.ts';
import type { Sequence } from './chair.ts';

const point = (b: Bone) => b.getWorldPosition(new V());
const turn = (b: Bone, q: Q) => b.quaternion.copy(b.parent!.getWorldQuaternion(new Q()).invert().multiply(q));
const setPosition = (b: Bone, v: V) => b.position.copy(b.parent!.worldToLocal(v.clone()));
const direction = (a: V, b: V) => b.clone().sub(a).normalize();

export async function actor(file: string, pack: string) {
  registerMpfbPack('skeleton', new Uint8Array(readFileSync(pack)));
  const { skinnedMeshes, scene } = await loadGlbAsset(new Uint8Array(readFileSync(file)).buffer);
  const mesh = skinnedMeshes[0],
    skeleton = mesh.skeleton,
    bones = skeleton.bones;
  const bone = (s: string) => skeleton.getBoneByName(s)!;
  // GLTFLoader sanitizes dots out of eye names. Keep the GLB's exact
  // joint names and authored locals. Skeleton.pose() rebuilds them from
  // float inverse binds and introduces enough drift to change rig identity.
  const locals = bones.map((b) => {
    b.name = b.userData.name ?? b.name;
    return { p: b.position.clone(), q: b.quaternion.clone(), s: b.scale.clone() };
  });
  const root = bone('Root'),
    hip = bone('pelvis');
  root.updateWorldMatrix(true, true);
  const rest = new Map(bones.map((b) => [b.name, Array.from(b.matrixWorld.elements)]));
  const restQ = new Map(bones.map((b) => [b, b.getWorldQuaternion(new Q())]));
  const restPos = new Map(bones.map((b) => [b, point(b)]));
  const axis = (b: Bone, child: Bone) => direction(restPos.get(b)!, restPos.get(child)!);
  const scale = point(hip).y / 0.998;
  const rules = compileRulesForRest(loadMpfbSkeleton().rules, rest);
  const height = mesh.geometry.boundingBox!.max.y;
  const hands = [bindHandLayer(scene, skeleton, 'L'), bindHandLayer(scene, skeleton, 'R')];
  const contact = lapSurface(mesh);
  const fingers = hands.flatMap((h) => h.digits.map((d) => d.bone));
  const driven = bones.filter((b) => b.userData.kind === 'helper' || b.userData.kind === 'twist');
  function finishSkin() {
    root.updateMatrixWorld(true);
    const posed = new Map(
      bones.filter((b) => b.userData.kind === 'main').map((b) => [b.name, b.matrixWorld.elements]),
    );
    const solved = solveTwistAndHelpers(rules, posed, height);
    for (const b of driven) {
      const mat = solved.get(b.name);
      if (!mat) continue;
      const local = b.parent!.matrixWorld.clone().invert().multiply(new Matrix4().fromArray(mat));
      local.decompose(b.position, b.quaternion, b.scale);
      b.updateMatrixWorld(true);
    }
  }
  const sides = ['l', 'r'].map((s, k) => {
    const thigh = bone('thigh_' + s),
      calf = bone('calf_' + s),
      foot = bone('foot_' + s),
      ball = bone('ball_' + s);
    const arm = bone('upperarm_' + s),
      elbow = bone('lowerarm_' + s),
      hand = bone('hand_' + s);
    const leg = 22 + k * 4,
      shoulder = 10 + k * 6;
    const surface = sole(mesh, s);
    const upper = point(thigh).distanceTo(point(calf)),
      lower = point(calf).distanceTo(point(foot));
    return {
      thigh,
      calf,
      foot,
      ball,
      arm,
      elbow,
      hand,
      leg,
      shoulder,
      clavicle: bone('clavicle_' + s),
      surface,
      upper,
      lower,
    };
  });
  const { position: positions, skinIndex } = mesh.geometry.attributes;
  const seatArea: number[] = [];
  for (let i = 0; i < positions.count; i++) {
    const p = new V().fromBufferAttribute(positions, i);
    if (bones[skinIndex.getX(i)].name === 'pelvis' && p.y < scale && Math.abs(p.x) < 0.17) seatArea.push(i);
  }
  function seatedY() {
    const p = new V();
    let bottom = Infinity;
    for (const i of seatArea) {
      mesh.getVertexPosition(i, p);
      if (Math.abs(p.x) < 0.2 && Math.abs(p.z) < 0.2) bottom = Math.min(bottom, p.y);
    }
    return bottom;
  }
  // Copy world rotations relative to the source bind. Point the long bones
  // down the measured segment too, since the two A poses differ at the elbows.
  function rotate(b: Bone, d: Q) {
    turn(b, d.multiply(restQ.get(b)!));
  }
  function aim(b: Bone, child: Bone, d: Q, target: V) {
    d.premultiply(new Q().setFromUnitVectors(axis(b, child).applyQuaternion(d), target));
    rotate(b, d);
  }
  // Preserve the captured pelvic roll, but keep a seated actor's gaze
  // nearer the horizon when transferring the pose onto a taller spine.
  function seatedBlend(f: Pose) {
    return smooth(0.96, 0.58, f.p[0].y);
  }
  function level(f: Pose, j: number, radians: number) {
    return delta(f, j).premultiply(new Q().setFromAxisAngle(new V(1, 0, 0), radians * seatedBlend(f)));
  }
  function torso(f: Pose, p: V) {
    setPosition(hip, p);
    rotate(hip, delta(f, 0));
    rotate(bone('spine_01'), level(f, 1, 0.15));
    rotate(bone('spine_02'), level(f, 2, 0.08));
    rotate(bone('spine_03'), delta(f, 2).slerp(delta(f, 3), 0.6));
    rotate(bone('spine_04'), delta(f, 3));
    rotate(bone('neck_01'), delta(f, 4).slerp(delta(f, 5), 0.5));
    const gaze = new V(0, 0, 1).applyQuaternion(delta(f, 6));
    rotate(bone('head'), level(f, 6, 0.75 * Math.max(0, gaze.y - 0.065)));
    for (const { arm, elbow, hand, clavicle, shoulder: j } of sides) {
      rotate(clavicle, delta(f, j));
      aim(arm, elbow, delta(f, j + 1), direction(f.p[j + 1], f.p[j + 2]));
      aim(elbow, hand, delta(f, j + 2), direction(f.p[j + 2], f.p[j + 3]));
      rotate(hand, delta(f, j + 3));
    }
  }
  function legPose(f: Pose, k: number, target: V, shoe: { foot: Q; toe: Q }) {
    const { thigh, calf, foot, ball, upper, lower, leg: j } = sides[k];
    const a = point(thigh),
      dir = direction(a, target);
    const length = Math.min(upper + lower - 0.0005, a.distanceTo(target));
    const t = (upper * upper - lower * lower + length * length) / (2 * length);
    // Blend toward the transported bind forward vector when the captured
    // knee is nearly straight, avoiding an ill-defined bend plane.
    const hint = new V(0, 0, 1).applyQuaternion(delta(f, j));
    const measured = f.p[j + 1].clone().sub(f.p[j].clone().lerp(f.p[j + 2], 0.5));
    const pole = measured.addScaledVector(hint, 0.09);
    pole.addScaledVector(dir, -pole.dot(dir)).normalize();
    const knee = a
      .clone()
      .addScaledVector(dir, t)
      .addScaledVector(pole, Math.sqrt(Math.max(0, upper * upper - t * t)));
    aim(thigh, calf, delta(f, j), direction(a, knee));
    aim(calf, foot, delta(f, j + 1), direction(knee, target));
    rotate(foot, shoe.foot.clone());
    rotate(ball, shoe.toe.clone());
  }
  // Anchor each relaxed palm just above its own thigh. Fade the task in
  // as the torso settles, and release before leaning forward to stand.
  function lap(f: Pose, k: number, w: number, fit: RestFit, clearance: number) {
    if (w <= 0) return;
    const { thigh, calf, arm, elbow, hand, shoulder: j } = sides[k];
    const sign = k === 0 ? 1 : -1;
    const a = point(arm),
      c = point(elbow),
      p = point(hand);
    const u = a.distanceTo(c),
      v = p.distanceTo(c);
    const wrist = point(thigh)
      .lerp(point(calf), 0.47)
      .add(new V(0.028 * sign + fit.sideOffset, 0.116 * scale + fit.lift, 0));
    const goal = p.lerp(wrist, w);
    // Arc over the lap before settling and lift before retracting. A
    // straight sweep can cross a cloth fold between adjacent 30 Hz keys.
    const arc = 4 * w * (1 - w);
    goal.y += clearance + 0.025 * scale * arc * arc;
    const n = direction(a, goal);
    const d = Math.min(u + v - 0.002, a.distanceTo(goal));
    const t = (u * u - v * v + d * d) / (2 * d);
    const pole = c.sub(a).addScaledVector(new V(0.08 * sign, 0, -0.1), w);
    pole.addScaledVector(n, -pole.dot(n)).normalize();
    const joint = a.addScaledVector(n, t).addScaledVector(pole, Math.sqrt(Math.max(0, u * u - t * t)));
    aim(arm, elbow, delta(f, j + 1), direction(point(arm), joint));
    aim(elbow, hand, delta(f, j + 2), direction(joint, goal));
    const middle = bone(k === 0 ? 'middle_01_l' : 'middle_01_r');
    const index = bone(k === 0 ? 'index_01_l' : 'index_01_r');
    const pinky = bone(k === 0 ? 'pinky_01_l' : 'pinky_01_r');
    function palm(forward: V, across: V) {
      const up = forward.clone().cross(across).normalize();
      return new Q().setFromRotationMatrix(new Matrix4().makeBasis(up.clone().cross(forward), up, forward));
    }
    const from = palm(axis(hand, middle), axis(index, pinky));
    const forward = new V(0.16 * sign, -0.16, 1).normalize();
    const dest = palm(forward, new V(sign, 0, 0))
      .multiply(from.invert())
      .premultiply(fit.rotation);
    rotate(hand, delta(f, j + 3).slerp(dest, w));
  }
  const keyed = bones.filter(
    (b) =>
      !b.name.includes('eye.') &&
      (b === hip ||
        driven.includes(b) ||
        fingers.includes(b) ||
        b.name.match(/^(spine|neck|head|clavicle|upperarm|lowerarm|hand|thigh|calf|foot|ball)/)),
  );

  function bake(sequence: Sequence, name: string, seatHeight: number, prior?: PriorFrame[]) {
    const { frames, marks } = sequence;
    const paths = sides.map((s) => footPath(frames, s.leg + 2, scale, s.surface));
    // Leave room for the haunches behind the hips and for the shins
    // ahead of the seat pan, even on a short-legged fitted body.
    const shift = new V(0, 0, 0.118);
    const roots = frames.map((f) => f.p[0].clone().multiplyScalar(scale).add(shift));
    // When the legs have room, allow a deeper seat. A shorter shin calls
    // for sitting nearer the front edge to keep the boot on the ground.
    const depth = 0.045 * smooth(0.9, 1.0, (scale * 0.45) / seatHeight);
    for (let i = 0; i < frames.length; i++) roots[i].z -= depth * seatedBlend(frames[i]);
    const feet = plant(paths, roots);
    for (const foot of feet) for (const v of foot.targets) v.add(shift);
    const clearance = hands.map(() => frames.map(() => 0));
    const fits: RestFit[] = hands.map((layer) => ({
      angles: restAngles(layer),
      rotation: new Q(),
      lift: 0,
      sideOffset: 0,
    }));
    function poseAt(i: number) {
      torso(frames[i], roots[i]);
      for (let k = 0; k < 2; k++) legPose(frames[i], k, feet[k].targets[i], feet[k].samples[i]);
      hands.forEach((layer, k) => {
        const { reach } = handPhase(i, marks, k);
        lap(frames[i], k, reach, fits[k], clearance[k][i]);
        layer.apply(handPose(i, marks, k, fits[k].angles, prior?.[i]));
      });
      finishSkin();
    }
    // Align to the loaded body, not an assumed fixed offset below the pelvis.
    // Blend the adjustment in over the descent and out as the body stands.
    const middle = marks.seated + Math.round((marks.rise - marks.seated) / 2);
    let lift = 0;
    for (let pass = 0; pass < 3; pass++) {
      poseAt(middle);
      const adjust = seatHeight + 0.001 - seatedY();
      lift += adjust;
      roots.forEach((p, i) => {
        p.y += adjust * smooth(0.96, 0.56, frames[i].p[0].y);
      });
    }
    // Lower the pelvis if a planted ankle would otherwise be out of reach.
    const correction = roots.map((p, i) => {
      setPosition(hip, p);
      rotate(hip, delta(frames[i], 0));
      return Math.min(
        0,
        ...sides.map(({ thigh, upper, lower }, k) => {
          const d = point(thigh).sub(feet[k].targets[i]);
          const reach = upper + lower - 0.002;
          return Math.sqrt(Math.max(0, reach * reach - flat(d).lengthSq())) - d.y;
        }),
      );
    });
    const filtered = smoothPath(correction, 2);
    roots.forEach((p, i) => {
      p.y += Math.min(filtered[i], correction[i]);
    });
    poseAt(middle);
    contact.refresh();
    const candidates = [-0.035, -0.0175, 0, 0.0175, 0.035].map((offset) =>
      hands.map((layer, k) => fitRest(contact, k, point(sides[k].hand), restAngles(layer), offset)),
    );
    const costs = [Infinity, Infinity];
    const chosen = fits.slice();
    for (const pair of candidates) {
      fits.splice(0, 2, ...pair);
      poseAt(middle);
      contact.refresh();
      for (let k = 0; k < 2; k++) settleFingers(hands[k], contact, k, fits[k]);
      const scores = pair.map((f) => 0.08 * f.sideOffset ** 2 + 0.0003 * f.rotation.angleTo(new Q()) ** 2);
      for (const i of [marks.seated, middle, marks.rise]) {
        poseAt(i);
        contact.refresh();
        for (let k = 0; k < 2; k++) scores[k] += supportCost(contact, k) / 3;
      }
      for (let k = 0; k < 2; k++)
        if (scores[k] < costs[k]) {
          chosen[k] = pair[k];
          costs[k] = scores[k];
        }
    }
    fits.splice(0, 2, ...chosen);
    // Guard the entry and release against the moving lap, including thumbs.
    // Preserve the rest of the performance outside the contact interval.
    const start = Math.max(0, marks.seated - 28),
      end = Math.min(frames.length - 1, marks.rise + 21);
    const snapshot = () => bones.map((b) => ({ p: b.position.clone(), q: b.quaternion.clone() }));
    // After a first lift, recheck the actual deformed skin. Test the
    // moving hands between frames too, interpolating local transforms
    // exactly as a linear GLB player does. Clear both ends of a bad span.
    for (let pass = 0; pass < 2; pass++) {
      const liftBounds = hands.map(() => frames.map(() => 0));
      let previous: ReturnType<typeof snapshot> | undefined;
      for (let i = start; i <= end; i++) {
        poseAt(i);
        const moving = i <= marks.seated || i >= marks.rise;
        const current = pass === 1 && moving ? snapshot() : undefined;
        const steps = current && previous ? 4 : 1;
        for (let step = 1; step <= steps; step++) {
          if (current && previous) {
            for (let j = 0; j < bones.length; j++) {
              bones[j].quaternion.slerpQuaternions(previous[j].q, current[j].q, step / steps);
              bones[j].position.lerpVectors(previous[j].p, current[j].p, step / steps);
            }
            root.updateMatrixWorld(true);
          }
          contact.refresh();
          for (let k = 0; k < 2; k++) {
            const { reach } = handPhase(i - 1 + step / steps, marks, k);
            if (reach <= 0.05) continue;
            const gap = contact.minimumGap(k);
            if (!Number.isFinite(gap)) continue;
            const dy = 0.002 - gap;
            const bounds = liftBounds[k];
            if (pass === 0) bounds[i] = Math.max(-0.02 * smooth(0.88, 1, reach), dy);
            else {
              bounds[i] = Math.max(bounds[i], dy);
              if (step < steps) bounds[i - 1] = Math.max(bounds[i - 1], dy);
            }
          }
        }
        previous = current;
      }
      for (let k = 0; k < 2; k++) {
        const extra = smoothLift(liftBounds[k]);
        clearance[k] = clearance[k].map((v, i) => v + extra[i]);
      }
    }
    const time = frames.map((_, i) => i / fps);
    const data = keyed.map((b) => ({
      b,
      rotations: [] as number[],
      translations: b === hip || driven.includes(b) ? ([] as number[]) : null,
    }));
    const gap: number[] = [];
    const reach: number[] = [];
    for (let i = 0; i < frames.length; i++) {
      poseAt(i);
      if (i >= marks.seated && i <= marks.rise) gap.push(seatedY() - seatHeight);
      sides.forEach((s, k) => reach.push(point(s.foot).distanceTo(feet[k].targets[i])));
      for (const { b, rotations, translations } of data) {
        rotations.push(...b.quaternion.toArray());
        translations?.push(...b.position.toArray());
      }
    }
    const tracks = data.flatMap(({ b, rotations, translations }) => [
      new QuaternionKeyframeTrack(b.name + '.quaternion', time, rotations),
      ...(translations ? [new VectorKeyframeTrack(b.name + '.position', time, translations)] : []),
    ]);
    bones.forEach((b, i) => {
      b.position.copy(locals[i].p);
      b.quaternion.copy(locals[i].q);
      b.scale.copy(locals[i].s);
    });
    root.updateWorldMatrix(true, true);
    return { clip: new AnimationClip(name, -1, tracks), lift, gap, reach, feet, roots };
  }
  return { bake, skeleton, mesh, scene, hands, finishSkin, scale, sides, torso, legPose, keyed, driven };
}
