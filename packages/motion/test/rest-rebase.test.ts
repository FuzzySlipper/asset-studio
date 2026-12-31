/**
 * A clip carried over to a body with the same bones that lie differently at rest (`rebaseClipOntoRest`), and how
 * straight a pinned leg may stay (`finishHumanoidClip`).
 */
import { describe, expect, it } from 'vitest';
import { AnimationClip, Bone, Group, Quaternion, QuaternionKeyframeTrack, Skeleton, Vector3, VectorKeyframeTrack } from 'three';
import { finishHumanoidClip, rebaseClipOntoRest } from '../src/index.js';

const JOINTS: Record<string, [string | null, [number, number, number]]> = {
  Root: [null, [0, 0, 0]],
  pelvis: ['Root', [0, 0.9, 0]],
  spine_01: ['pelvis', [0, 1.0, 0]],
  neck_01: ['spine_01', [0, 1.4, 0]],
  thigh_l: ['pelvis', [0.1, 0.86, 0]],
  calf_l: ['thigh_l', [0.1, 0.46, 0]],
  foot_l: ['calf_l', [0.1, 0.07, 0]],
  ball_l: ['foot_l', [0.1, 0.02, 0.12]],
  thigh_r: ['pelvis', [-0.1, 0.86, 0]],
  calf_r: ['thigh_r', [-0.1, 0.46, 0]],
  foot_r: ['calf_r', [-0.1, 0.07, 0]],
  ball_r: ['foot_r', [-0.1, 0.02, 0.12]],
};

/** The same person standing the same way, whose bones have their axes turned by `tilt` degrees, `size` times as large. */
function body(tilt: Record<string, number>, size = 1): { root: Group; skeleton: Skeleton; bones: Map<string, Bone> } {
  const root = new Group();
  const bones = new Map<string, Bone>();
  const world = new Map<string, Quaternion>();
  for (const [name, [above, at]] of Object.entries(JOINTS)) {
    const bone = new Bone();
    bone.name = name;
    const q = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), ((tilt[name] ?? 0) * Math.PI) / 180);
    const up = above ? world.get(above)!.clone().invert() : new Quaternion();
    bone.quaternion.copy(up.clone().multiply(q));
    bone.position.fromArray(at).sub(new Vector3().fromArray(above ? JOINTS[above][1] : [0, 0, 0])).multiplyScalar(size).applyQuaternion(up);
    (above ? bones.get(above)! : root).add(bone);
    bones.set(name, bone);
    world.set(name, q);
  }
  root.updateMatrixWorld(true);
  const skeleton = new Skeleton([...bones.values()]);
  skeleton.calculateInverses();
  return { root, skeleton, bones };
}

function pose(who: ReturnType<typeof body>, clip: AnimationClip, t: number): Map<string, Vector3> {
  const rest = [...who.bones.values()].map((b) => ({ b, q: b.quaternion.clone(), p: b.position.clone() }));
  for (const track of clip.tracks) {
    const [name, property] = track.name.split('.');
    const v = (track as unknown as { createInterpolant: () => { evaluate: (t: number) => ArrayLike<number> } }).createInterpolant().evaluate(t);
    if (property === 'quaternion') who.bones.get(name)!.quaternion.set(v[0], v[1], v[2], v[3]).normalize();
    else who.bones.get(name)!.position.set(v[0], v[1], v[2]);
  }
  who.root.updateMatrixWorld(true);
  const out = new Map([...who.bones].map(([name, b]) => [name, b.getWorldPosition(new Vector3())]));
  for (const { b, q, p } of rest) {
    b.quaternion.copy(q);
    b.position.copy(p);
  }
  who.root.updateMatrixWorld(true);
  return out;
}

/** They bend a knee and lean ahead a little, as local rotations of `who`. */
function leans(who: ReturnType<typeof body>): AnimationClip {
  const turn = (name: string, degrees: number): QuaternionKeyframeTrack => {
    const local = who.bones.get(name)!.quaternion;
    const to = local.clone().multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), (degrees * Math.PI) / 180));
    return new QuaternionKeyframeTrack(`${name}.quaternion`, [0, 1], [...local.toArray(), ...to.toArray()]);
  };
  const at = who.bones.get('pelvis')!.position;
  const lower = new Vector3(0, -0.05, 0.02).applyQuaternion(who.bones.get('Root')!.quaternion.clone().invert());
  return new AnimationClip('leans', 1, [
    turn('spine_01', 12),
    turn('thigh_l', -20),
    turn('calf_l', 35),
    new VectorKeyframeTrack('pelvis.position', [0, 1], [...at.toArray(), ...at.clone().add(lower).toArray()]),
  ]);
}

describe('rebaseClipOntoRest', () => {
  const studio = { Root: -91.8, pelvis: -6, spine_01: 4, thigh_l: 170, calf_l: 172, thigh_r: 170, calf_r: 172 };
  const fitted = { Root: -90, pelvis: -20, spine_01: -3, thigh_l: 178, calf_l: 175, thigh_r: 178, calf_r: 175 };

  it('has every joint in the same place on a body whose bones lie differently at rest', () => {
    const [a, b] = [body(studio), body(fitted)];
    const clip = leans(a);
    const over = rebaseClipOntoRest(clip, a.skeleton, b.skeleton);
    for (const t of [0, 0.4, 1]) {
      const [was, is] = [pose(a, clip, t), pose(b, over, t)];
      for (const name of was.keys()) expect(was.get(name)!.distanceTo(is.get(name)!), `${name} at ${t}`).toBeLessThan(0.002);
    }
    // Copied as it is, the clip would tip them over.
    expect(pose(a, clip, 0).get('neck_01')!.distanceTo(pose(b, clip, 0).get('neck_01')!)).toBeGreaterThan(0.015);
  });

  it('scales how far the pelvis goes to a smaller body', () => {
    const [a, b] = [body(studio), body(fitted, 0.8)];
    const clip = leans(a);
    const over = rebaseClipOntoRest(clip, a.skeleton, b.skeleton);
    const [was, is] = [pose(a, clip, 1), pose(b, over, 1)];
    for (const name of was.keys()) expect(was.get(name)!.clone().multiplyScalar(0.8).distanceTo(is.get(name)!), name).toBeLessThan(0.002);
  });

  it('has the legs point the same way on a body that stands differently at rest', () => {
    const [a, b] = [body(studio), body(fitted)];
    // The other one's rest pose has its legs back and its knees bent.
    for (const side of ['l', 'r']) {
      b.bones.get(`thigh_${side}`)!.rotateX(0.14);
      b.bones.get(`calf_${side}`)!.rotateX(0.2);
      b.bones.get(`foot_${side}`)!.rotateX(-0.34);
    }
    b.root.updateMatrixWorld(true);
    const clip = leans(a);
    const over = rebaseClipOntoRest(clip, a.skeleton, b.skeleton);
    for (const t of [0, 1]) {
      const [was, is] = [pose(a, clip, t), pose(b, over, t)];
      for (const name of was.keys()) expect(was.get(name)!.distanceTo(is.get(name)!), `${name} at ${t}`).toBeLessThan(0.002);
    }
  });

  it('leaves a clip alone when both lie the same at rest', () => {
    const [a, b] = [body(fitted), body(fitted, 0.9)];
    const clip = leans(a);
    expect(rebaseClipOntoRest(clip, a.skeleton, b.skeleton)).toBe(clip);
  });
});

describe('pinned legs', () => {
  const knee = (at: Map<string, Vector3>, side: string): number => {
    const [h, k, f] = [`thigh_${side}`, `calf_${side}`, `foot_${side}`].map((n) => at.get(n)!);
    return 180 - (h.clone().sub(k).angleTo(f.clone().sub(k)) * 180) / Math.PI;
  };

  it('keep the bend a pack asks for', () => {
    const who = body({});
    const still = new AnimationClip('stands', 1, [new VectorKeyframeTrack('pelvis.position', [0, 1], [0, 0.9, 0, 0, 0.9, 0])]);
    const { clip } = finishHumanoidClip(who.root, who.skeleton, still, { pinFeet: true, legStretch: 0.985 });
    for (const side of ['l', 'r']) expect(knee(pose(who, clip, 0.5), side), side).toBeGreaterThan(17);
  });

  it('stay as straight as the motion has them, and bend no straighter than it does', () => {
    for (const bends of [4, 12, 30]) {
      const who = body({});
      const tracks = ['l', 'r'].flatMap((side) =>
        ([['thigh', -bends / 2], ['calf', bends], ['foot', -bends / 2]] as const).map(([joint, degrees]) => {
          const q = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), (degrees * Math.PI) / 180).toArray();
          return new QuaternionKeyframeTrack(`${joint}_${side}.quaternion`, [0, 1], [...q, ...q]);
        }),
      );
      const drop = 0.79 * (1 - Math.cos((bends * Math.PI) / 360));
      tracks.push(new VectorKeyframeTrack('pelvis.position', [0, 1], [0, 0.9 - drop, 0, 0, 0.9 - drop, 0]) as never);
      const { clip } = finishHumanoidClip(who.root, who.skeleton, new AnimationClip('stands', 1, tracks), { pinFeet: true });
      for (const side of ['l', 'r']) expect(Math.abs(knee(pose(who, clip, 0.5), side) - bends), `${bends} degrees, ${side}`).toBeLessThan(3);
    }
  });
});
