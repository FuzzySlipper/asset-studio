import { describe, it, expect } from 'vitest';
import {
  AnimationClip,
  Bone,
  BufferGeometry,
  Float32BufferAttribute,
  Uint16BufferAttribute,
  SkinnedMesh,
  Group,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  Vector3,
  VectorKeyframeTrack,
} from 'three';
import { bindHandLayer, handAngles, animateHandLayer, blendHandAngles } from '../src/authoring/hand-layer.js';
import { GRIP_FINGER_NAMES, ANATOMICAL_JOINT_LIMITS } from '../src/authoring/grip-reference.js';
import { lapSurface } from '../studies/motionbricks/lap-surface.ts';
import { handPhase, handPose, restAngles, smoothLift } from '../studies/motionbricks/lap.ts';

function fixture(intermediate = false) {
  const root = new Group(),
    wrist = new Bone(),
    bones = [wrist];
  wrist.name = 'hand_r';
  root.add(wrist);
  for (const [j, digit] of GRIP_FINGER_NAMES.entries()) {
    let parent = wrist;
    if (intermediate) {
      const palm = new Bone();
      palm.name = 'palm_0' + j + '_r';
      palm.rotation.set(0.02, 0.15, -0.07);
      wrist.add(palm);
      parent = palm;
      bones.push(palm);
    }
    for (let k = 1; k <= 3; k++) {
      const b = new Bone();
      b.name = digit + '_0' + k + '_r';
      b.position.set(0, k === 1 ? (2 - j) * 0.022 : 0, k === 1 ? 0.087 : 0.033);
      b.rotation.y = 0.015 * j;
      parent.add(b);
      bones.push(b);
      parent = b;
    }
  }
  root.updateMatrixWorld(true);
  const skeleton = new Skeleton(bones);
  const layer = bindHandLayer(root, skeleton, 'R');
  const times = [0, 0.177, 0.84, 1];
  const q = (name: string) =>
    new QuaternionKeyframeTrack(
      name + '.quaternion',
      times,
      times.flatMap((t) => [0, 0, Math.sin(t), Math.cos(t)]),
    );
  const clip = new AnimationClip('fps', 1, [
    q('index_01_r'),
    q('thumb_01_r'),
    q('hand_r'),
    q('index_02_l'),
    q('lowerarm_r'),
    q('tool'),
    new VectorKeyframeTrack('camera.position', [0, 1], [0, 0, 0, 1, 2, 3]),
  ]);
  return { root, wrist, skeleton, layer, clip };
}

describe('fitted hand animation', () => {
  it('clamps continuous shapes and blends fingers independently', () => {
    const full = handAngles({ curl: { index: 1.8 }, spread: 4, cup: 1, opposition: 41 });
    const rest = handAngles();
    expect(full.index.flex).toEqual(ANATOMICAL_JOINT_LIMITS.index.maxFlex);
    expect(full.index.spread).toBe(20);
    expect(full.thumb.oppose).toBe(41);
    expect(full.pinky.flex[0]).toBeGreaterThan(rest.pinky.flex[0]);
    const mixed = blendHandAngles(full, rest, (d) => (d === 'index' ? 0 : 1));
    expect(mixed.index).toEqual(full.index);
    expect(mixed.thumb).toEqual(rest.thumb);
    expect(handAngles({ tension: -1 }).ring.flex[1]).toBeLessThan(rest.ring.flex[1]);
  });
  it.each([true, false])('roundtrips straight finger binds with intermediate palm = %s', (intermediate) => {
    const { layer, wrist } = fixture(intermediate);
    const straight = handAngles({
      curl: { thumb: 0, index: 0, middle: 0, ring: 0, pinky: 0 },
      opposition: 0,
      spread: 0,
    });
    const original = layer.digits.map((d) => d.bone.quaternion.clone());
    layer.apply(straight);
    expect(layer.digits).toHaveLength(15);
    layer.digits.forEach((d, i) => expect(d.bone.quaternion.angleTo(original[i])).toBeLessThan(1e-6));
    layer.apply(handAngles({ curl: { index: 0.67 } }));
    expect(layer.hand.byFinger.index[0].bone.quaternion.angleTo(original[3])).toBeGreaterThan(0.5);
    expect(wrist.quaternion.toArray()).toEqual([0, 0, 0, 1]);
  });
  it('leaves the FPS camera, wrists, tool, opposite hand and masked fingers byte-identical', () => {
    const { clip, layer } = fixture();
    const locked = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.83);
    const output = animateHandLayer(clip, layer, {
      digits: ['index'],
      keys: [
        { time: 1, weight: 0 },
        { time: 0, weight: 0 },
        { time: 0.42, shape: { curl: { index: 0 } } },
        { time: 0.42, shape: { curl: { index: 1 } }, grip: { index_01_r: locked.toArray() } },
      ],
    });
    expect(clip.tracks).toHaveLength(7);
    expect(output.duration).toBe(clip.duration);
    for (const src of clip.tracks.slice(1)) {
      const dst = output.tracks.find((t) => t.name === src.name)!;
      expect(dst).not.toBe(src);
      expect(dst.times).toEqual(src.times);
      expect(dst.values).toEqual(src.values);
    }
    const joint = output.tracks.find((t) => t.name === 'index_01_r.quaternion')!;
    const read = (t: number) =>
      new Quaternion().fromArray(joint.values, 4 * joint.times.indexOf(Math.fround(t))).normalize();
    expect(joint.times).toContain(Math.fround(0.177));
    expect(joint.times.length).toBe(new Set(joint.times).size);
    expect(read(0).angleTo(new Quaternion())).toBeLessThan(1e-6);
    expect(read(1).angleTo(new Quaternion().fromArray(clip.tracks[0].values, 12).normalize())).toBeLessThan(1e-6);
    expect(read(0.42).angleTo(locked)).toBeLessThan(1e-6);
  });
  it('hands off from free motion to the fitted lap before rise, with independent clocks', () => {
    const { layer } = fixture();
    const target = restAngles(layer);
    const marks = { seated: 90, rise: 147 };
    const prior = Array.from({ length: 2 }, () => Array.from({ length: 19 }, () => [0, 0, 0.92]));
    expect(handPhase(86, marks, 1).reach).toBe(1);
    expect(handPhase(86, marks, 0).reach).toBeLessThan(1);
    expect(handPhase(148, marks, 0).reach).toBe(1);
    expect(handPhase(148, marks, 1).reach).toBeLessThan(1);
    expect(handPose(30, marks, 1, target, prior).index.flex).not.toEqual(
      handPose(30, marks, 1, target).index.flex,
    );
    expect(handPose(100, marks, 1, target, prior).index.flex[0]).toBeCloseTo(target.index.flex[0], 8);
  });
  it('measures a raised fold between palm vertices even with both edge endpoints clear', () => {
    const geometry = new BufferGeometry();
    // A thin lap triangle centered under an edge of a larger palm triangle.
    geometry.setAttribute(
      'position',
      new Float32BufferAttribute(
        [-0.004, 0.59, 0.2, 0.004, 0.59, 0.2, 0, 0.63, 0.22, -0.05, 0.6, 0.21, 0.05, 0.6, 0.21, 0, 0.6, 0.27],
        3,
      ),
    );
    geometry.setAttribute(
      'skinIndex',
      new Uint16BufferAttribute(
        [0, 0, 0, 1, 1, 1].flatMap((i) => [i, 0, 0, 0]),
        4,
      ),
    );
    geometry.setAttribute(
      'skinWeight',
      new Float32BufferAttribute(Array.from({ length: 6 }, () => [1, 0, 0, 0]).flat(), 4),
    );
    geometry.setIndex([0, 1, 2, 3, 4, 5]);
    const mesh = new SkinnedMesh(geometry);
    const thigh = new Bone(),
      palm = new Bone();
    thigh.name = 'thigh_l';
    palm.name = 'hand_l';
    mesh.add(thigh, palm);
    mesh.bind(new Skeleton([thigh, palm]));
    const surface = lapSurface(mesh);
    surface.refresh();
    expect(surface.gaps(0).palm).toBe(Infinity);
    expect(surface.minimumGap(0)).toBeCloseTo(-0.01, 5);
    palm.position.y = 0.013;
    mesh.updateMatrixWorld(true);
    expect(surface.minimumGap(0)).toBeCloseTo(0.003, 5);
  });
  it('anticipates folds and never smooths a hand below its clearance constraint', () => {
    const path = new Array(40).fill(0);
    path[20] = 0.025;
    const out = smoothLift(path);
    expect(out[18]).toBeGreaterThan(0);
    expect(out[22]).toBeGreaterThan(0);
    expect(out[0]).toBe(0);
    expect(out.every((v, i) => v >= path[i])).toBe(true);
  });
});
