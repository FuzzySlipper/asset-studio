// Build a deliberately interruptible village action bank from one portable
// seated-drink GLB. The greeting is authored for empty hands. The sequence
// must be responsible for keeping the cup in the occupied hand.
import { readFileSync, writeFileSync } from 'node:fs';
import { AnimationClip, Bone, Matrix4, Quaternion as Q, Vector3 as V } from 'three';
import { loadGlbAsset } from '../../src/pack-loader.ts';
import { actor } from './fit.ts';
import { bindHandLayer, handAngles } from '../../src/authoring/hand-layer.ts';
import { writeSequenceClips } from '../../../../apps/node-worker/src/motion-sequence.ts';
import { arm, placeArm, pos, turn, world } from './arm.ts';
import { smooth } from './contacts.ts';

const [source, out, pack] = process.argv.slice(2);
const data = new Uint8Array(readFileSync(source)).buffer;
const {
  animations: [clip],
} = await loadGlbAsset(data);
const { scene, mesh, finishSkin } = await actor(source, pack);
for (const b of mesh.skeleton.bones) if (b.name.startsWith('eye.')) b.name = b.name.replace('.', '');
const skeleton = mesh.skeleton;
const bone = (name: string) => skeleton.getBoneByName(name)!;
const left = bindHandLayer(scene, skeleton, 'L');
const right = bindHandLayer(scene, skeleton, 'R');
const root = bone('pelvis'),
  head = bone('head');
const face = scene.getObjectByName('face') as typeof mesh;
const entry = 6.1,
  pause = 3.2;
const channels = clip.tracks.map((tr) => {
  const j = tr.name.lastIndexOf('.');
  const node = scene.getObjectByName(tr.name.slice(0, j))!;
  const key = tr.name.slice(j + 1);
  const field = key === 'position' ? node.position : node.quaternion;
  const morph = key === 'morphTargetInfluences' ? (node as typeof mesh).morphTargetInfluences! : undefined;
  const sampler = (
    tr as unknown as { createInterpolant: () => { evaluate: (t: number) => ArrayLike<number> } }
  ).createInterpolant();
  return {
    tr,
    node,
    sample: (t: number) => {
      const v = sampler.evaluate(t);
      if (morph) for (let i = 0; i < v.length; i++) morph[i] = v[i];
      else field.fromArray(v);
    },
    value: () => morph ?? field.toArray(),
  };
});
function sample(t: number) {
  for (const ch of channels) ch.sample(t);
  scene.updateMatrixWorld(true);
}
const X = new V(1, 0, 0),
  Y = new V(0, 1, 0),
  Z = new V(0, 0, 1);
const rot = (axis: V, angle: number) => new Q().setFromAxisAngle(axis, angle);
const armOn = (side: string) => arm(bone('upperarm_' + side), bone('lowerarm_' + side), bone('hand_' + side));
const eyeNames = ['eyeL', 'eyeR', 'eyeL_1', 'eyeR_1'];
const upperBody = (s: string) =>
  new RegExp(
    '^(upperarm|lowerarm|hand|thumb|index|middle|ring|pinky|h_(armtop|bicep|forearm|elbow|deltoid|deltfront|deltrear))_.*' +
      s +
      '$',
  );

sample(4);
const headRest = world(head);
const rightPose = channels.filter((ch) => upperBody('r').test(ch.node.name));
const { palmX, palmY, palmZ } = left.hand;
const palm = new Q().setFromRotationMatrix(new Matrix4().makeBasis(palmX, palmY, palmZ)).invert();
const faceOut = new Q()
  .setFromRotationMatrix(new Matrix4().makeBasis(Z.clone().negate(), X.clone().negate(), Y))
  .multiply(palm);
const rightRelaxed = handAngles({ spread: -0.58, tension: -0.25 });
const size = pos(head).distanceTo(pos(root)) / 0.68;
const gesture = (t: number) => {
  sample(entry);
  const base = armOn('l'),
    look = smooth(0.0, 0.73, t) * smooth(pause, 2.26, t);
  const shift = smooth(0.18, 1.1, t) * smooth(3.2, 2.03, t);
  const raise = smooth(0.42, 1.16, t) * smooth(2.95, 2.03, t);
  const wave = Math.sin((t - 1.2) * Math.PI * 2.23) * smooth(0.84, 1.29, t) * smooth(2.45, 2.0, t);
  const nod = 0.095 * Math.sin(2 * Math.PI * (t - 0.77)) * smooth(0.65, 1.02, t) * smooth(1.72, 1.51, t);
  // When played by itself the right arm is deliberately resting. No
  // knowledge of a prop, a second clip or a previous grip lives here.
  for (const ch of rightPose) ch.sample(4);
  right.apply(rightRelaxed);
  const original = world(head);
  for (const j of ['spine_01', 'spine_02', 'spine_03', 'spine_04']) {
    const spine = bone(j);
    turn(
      spine,
      rot(Y, 0.058 * shift)
        .multiply(rot(X, -0.036 * shift))
        .multiply(rot(Z, -0.015 * shift))
        .multiply(world(spine)),
    );
  }
  const target = rot(Y, 0.73)
    .multiply(rot(X, -0.18 + nod))
    .multiply(rot(Z, 0.05))
    .multiply(headRest);
  const neck = bone('neck_01');
  const gaze = original.slerp(target, look);
  turn(neck, world(head).invert().premultiply(gaze).slerp(new Q(), 0.53).multiply(world(neck)));
  turn(head, gaze);
  for (const name of eyeNames) {
    const eye = scene.getObjectByName(name);
    if (eye)
      eye.quaternion
        .premultiply(rot(Y, 0.2 * smooth(-0.01, 0.21, t) * smooth(pause, 2.46, t) - 0.16 * look))
        .premultiply(rot(X, -0.27 * look));
  }
  const morph = (s: string, v: number) => (face.morphTargetInfluences![face.morphTargetDictionary![s]] = v);
  const blink = (t: number) =>
    smooth(0.06, 0.16, t) * smooth(0.26, 0.16, t) + smooth(2.41, 2.49, t) * smooth(2.62, 2.49, t);
  for (const side of ['L', 'R']) morph('blink_' + side, blink(t));
  morph('mouth_smile', 0.46 * shift);
  morph('mouth_open', 0.14 * shift);
  morph('brow_up', 0.32 * look);

  const shoulder = bone('clavicle_l');
  turn(shoulder, rot(Z, 0.13 * raise).multiply(world(shoulder)));
  const arc = 4 * raise * (1 - raise);
  const destination = pos(bone('upperarm_l')).addScaledVector(
    new V(0.205 + 0.04 * wave, 0.094 + 0.018 * wave, 0.234),
    size,
  );
  const wrist = base.p.clone().lerp(destination, raise);
  wrist.x += 0.084 * arc * size;
  wrist.z += 0.18 * arc * size;
  wrist.y += 0.038 * arc * size;
  const q = rot(Y, 0.55)
    .multiply(rot(Z, -0.08 - 0.21 * wave))
    .multiply(rot(X, 0.2))
    .multiply(faceOut);
  const toward = smooth(0.39, 1.2, t) * smooth(2.94, 2.03, t);
  const pole = new V(0.5, -1, -0.16).lerp(new V(0.63, -1, 0.3), raise);
  placeArm(
    base,
    wrist,
    base.q.clone().slerp(q, toward),
    0,
    0,
    base.e.clone().sub(base.a).normalize().lerp(pole, raise),
  );
  const open = handAngles({
    spread: 0.15 + 0.17 * wave,
    cup: 0.08,
    opposition: 1,
    curl: { index: 0.045, middle: 0.066, ring: 0.1, pinky: 0.16, thumb: 0.02 },
  });
  open.thumb.flex[0] = -12;
  const digits = left.rotations(open);
  left.digits.forEach((d, j) => d.bone.quaternion.slerp(digits[j], smooth(0.35, 0.96, t) * smooth(2.96, 2.08, t)));
  finishSkin();
  scene.updateMatrixWorld(true);
};
function section(name: string, from: number, to: number, render: (time: number) => void) {
  const times = Array.from({ length: Math.round((to - from) * 30) + 1 }, (_, i) => i / 30);
  const dest = channels.map(() => [] as number[]);
  for (const t of times) {
    render(t + from);
    channels.forEach((ch, i) => dest[i].push(...ch.value()));
  }
  return new AnimationClip(
    name,
    -1,
    channels.map(({ tr }, i) => {
      const track = tr.clone();
      track.times = Float32Array.from(times);
      track.values = Float32Array.from(dest[i]);
      return track;
    }),
  );
}
// Ease into and out of a stop where the cup is below the mouth. Extra
// stationary samples at both ends are the sequence overlap handles.
const brake = (t: number) => (t < 0.4 ? (t * t) / 0.8 : t - 0.2);
const clips = [
  section('LiftCup', 0, 6.6, (t) => sample(entry - brake(Math.max(0, 6.3 - t)))),
  section('Notice', 0, 0.93, gesture),
  section('Wave', 0.7, 2.5, gesture),
  section('Settle', 2.3, pause, gesture),
  section('DrinkAndStand', 0, 7.9, (t) => sample(entry + brake(Math.max(0, t - 0.3)))),
];
sample(0);
writeFileSync(out, new Uint8Array(writeSequenceClips(data, clips)));
