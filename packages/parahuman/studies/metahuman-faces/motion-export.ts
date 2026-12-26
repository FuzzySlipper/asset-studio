import {
  AnimationClip,
  BufferAttribute,
  Matrix4,
  Mesh,
  NumberKeyframeTrack,
  Quaternion,
  QuaternionKeyframeTrack,
  VectorKeyframeTrack,
  Vector3,
} from 'three';
import { smooth, vector } from '../gnm-anatomy/geometry';
import type { figure } from '../gnm-anatomy/model';
import { joined, type Body } from './character';
import type { Mesh as Shape } from './model';
import type { Animator } from './motion';
import { poses, sequence } from './performance';

// Bake a small set of samples from the fitted rig. Half closures keep the
// swept lid in front of the cornea between open and fully shut keys.
const samples = {
  ...poses,
  HalfBlink: { ...poses.Blink, blink: 0.5 },
  SmileHalfBlink: { ...poses.SmileBlink, blink: 0.5 },
};
type Key = keyof typeof samples;
type Timeline = [number, Key][];

export function clips(
  model: ReturnType<typeof figure>,
  body: Body,
  head: Shape,
  parts: Mesh[],
  rest: Float32Array,
  animate: Animator,
) {
  const { mesh, update } = model,
    geo = mesh.geometry;
  const shapes = new Map((Object.keys(samples) as Key[]).map((key) => [key, animate(rest, samples[key])]));
  const targets = [...shapes.keys()].filter((k) => k !== 'Rest');
  const neutral = joined(body, head, rest);
  const basePosition = geo.getAttribute('position').array.slice();
  const baseNormal = geo.getAttribute('normal').array.slice();
  const delta = (attr: string, base: ArrayLike<number>, name: Key) => {
    const values = geo.getAttribute(attr).array;
    const a = new BufferAttribute(
      Float32Array.from(values, (v, i) => v - base[i]),
      3,
    );
    a.name = name;
    return a;
  };
  geo.morphTargetsRelative = true;
  geo.morphAttributes.position = [];
  geo.morphAttributes.normal = [];
  for (const key of targets) {
    update(joined(body, head, shapes.get(key)!.points));
    geo.morphAttributes.position.push(delta('position', basePosition, key));
    geo.morphAttributes.normal.push(delta('normal', baseNormal, key));
  }
  update(neutral);
  mesh.updateMorphTargets();

  // The eyes stay rigid. Move their origins from model space to each
  // edited pivot. Track translations and rotations in head bone space.
  const basis = new Quaternion().setFromRotationMatrix(new Matrix4().extractRotation(body.world));
  const eyes = head.anatomy!.eyes.map(({ joint, mesh }) => {
    const part = parts[mesh - 1];
    const c = vector(rest, joint).applyMatrix4(body.world);
    part.geometry.translate(-c.x, -c.y, -c.z);
    const inverse = part.parent!.matrixWorld.clone().invert();
    part.position.copy(c).applyMatrix4(inverse);
    return { part, inverse };
  });

  function clip(name: string, keys: Timeline) {
    const times: number[] = [],
      weights: number[] = [];
    const tracks = eyes.map(() => ({ position: [] as number[], rotation: [] as number[] }));
    const sample = (time: number, a: Key, b: Key, w: number) => {
      times.push(time);
      for (const k of targets) weights.push((k === a ? 1 - w : 0) + (k === b ? w : 0));
      for (const [i, { part, inverse }] of eyes.entries()) {
        const l = shapes.get(a)!.turns[i],
          r = shapes.get(b)!.turns[i];
        const p = new Vector3().lerpVectors(l.center, r.center, w).applyMatrix4(body.world).applyMatrix4(inverse);
        const q = part.quaternion
          .clone()
          .multiply(basis)
          .multiply(new Quaternion().slerpQuaternions(l.rotation, r.rotation, w))
          .multiply(basis.clone().invert())
          .normalize();
        tracks[i].position.push(...p.toArray());
        tracks[i].rotation.push(...q.toArray());
      }
    };
    sample(keys[0][0], keys[0][1], keys[0][1], 0);
    for (let i = 1; i < keys.length; i++) {
      const [start, a] = keys[i - 1],
        [end, b] = keys[i];
      const steps = a === b ? 1 : 8;
      const half =
        a === 'Blink' || b === 'Blink'
          ? 'HalfBlink'
          : a === 'SmileBlink' || b === 'SmileBlink'
            ? 'SmileHalfBlink'
            : null;
      for (let j = 1; j <= steps; j++) {
        const t = j / steps,
          w = smooth(0, 1, t),
          time = start + (end - start) * t;
        if (half && a !== b) {
          if (w < 0.5) sample(time, a, half, w * 2);
          else sample(time, half, b, w * 2 - 1);
        } else sample(time, a, b, w);
      }
    }
    return new AnimationClip(name, -1, [
      new NumberKeyframeTrack(mesh.name + '.morphTargetInfluences', times, weights),
      ...eyes.flatMap(({ part }, i) => [
        new VectorKeyframeTrack(part.name + '.position', times, tracks[i].position),
        new QuaternionKeyframeTrack(part.name + '.quaternion', times, tracks[i].rotation),
      ]),
    ]);
  }
  return [
    clip('Face study', sequence),
    clip('Blink', [
      [0, 'Rest'],
      [0.13, 'Blink'],
      [0.2, 'Blink'],
      [0.41, 'Rest'],
      [1, 'Rest'],
    ]),
    clip('Gaze', [
      [0, 'Rest'],
      [0.18, 'Left'],
      [0.7, 'Left'],
      [0.94, 'Right'],
      [1.5, 'Right'],
      [1.7, 'Up'],
      [2.14, 'Up'],
      [2.38, 'Down'],
      [2.82, 'Down'],
      [3, 'Rest'],
    ]),
    clip('Smile', [
      [0, 'Rest'],
      [0.72, 'Smile'],
      [1.76, 'Smile'],
      [2.4, 'Rest'],
    ]),
    clip('Scowl', [
      [0, 'Rest'],
      [0.65, 'Scowl'],
      [1.54, 'Scowl'],
      [2.26, 'Rest'],
    ]),
  ];
}
