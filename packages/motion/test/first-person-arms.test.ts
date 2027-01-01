import { describe, expect, it } from 'vitest';
import { AnimationClip, AnimationMixer, Bone, Group, Quaternion, QuaternionKeyframeTrack, Skeleton, Vector3, VectorKeyframeTrack } from 'three';
import { knuckleFrame, retargetFirstPersonArms, supportPalmFromClip, type ArmSide } from '../src/retarget/first-person-arms.js';

/** Arms of a given size, facing `forward` (1 is +Z, -1 is -Z), each joint's own axes turned by `twist`. */
function arms(forward: 1 | -1, scale: number, hand: number, twist: Quaternion) {
  const root = new Group();
  const bones: Bone[] = [];
  const at = new Map<string, Vector3>();
  const add = (name: string, parent: string | null, p: Vector3) => {
    const bone = new Bone();
    bone.name = name;
    at.set(name, p);
    const from = parent ? bones.find((b) => b.name === parent)! : null;
    bone.position.copy(p).sub(parent ? at.get(parent)! : new Vector3());
    if (from) bone.position.applyQuaternion(twist.clone().invert());
    else bone.quaternion.copy(twist);
    (from ?? root).add(bone);
    bones.push(bone);
  };
  add('spine_04', null, new Vector3(0, 1.4 * scale, 0));
  for (const side of ['l', 'r'] as ArmSide[]) {
    // Facing +Z, the left arm is on +X.
    const out = (side === 'l' ? 1 : -1) * forward;
    const p = (x: number, y: number, z: number) => new Vector3(x * out * scale, y * scale, z * forward * scale);
    add(`upperarm_${side}`, 'spine_04', p(0.18, 1.4, 0));
    add(`lowerarm_${side}`, `upperarm_${side}`, p(0.3, 1.16, 0.02));
    add(`hand_${side}`, `lowerarm_${side}`, p(0.38, 1.0, 0.2));
    const wrist = at.get(`hand_${side}`)!;
    ['index', 'middle', 'ring', 'pinky', 'thumb'].forEach((digit, f) => {
      let parent = `hand_${side}`;
      for (const j of [1, 2, 3]) {
        const thumb = digit === 'thumb';
        const x = (thumb ? -0.03 - 0.01 * j : (f - 1) * 0.02) * out * hand;
        const reach = (thumb ? 0.03 * j : 0.09 + 0.035 * (j - 1)) * hand;
        add(`${digit}_0${j}_${side}`, parent, wrist.clone().add(new Vector3(x, -reach * 0.3 - 0.006 * (j - 1), reach * forward)));
        parent = `${digit}_0${j}_${side}`;
      }
    });
  }
  root.updateMatrixWorld(true);
  return { root, skeleton: new Skeleton(bones) };
}

const world = (s: Skeleton, name: string) => s.bones.find((b) => b.name === name)!.getWorldPosition(new Vector3());
const frameOf = (s: Skeleton, side: ArmSide) =>
  knuckleFrame(world(s, `hand_${side}`), world(s, `index_01_${side}`), world(s, `middle_01_${side}`), world(s, `pinky_01_${side}`), side);

describe('retargetFirstPersonArms', () => {
  it('carries the source weapon through a fitted socket and uses trigger travel instead of a generic curl', () => {
    const source = arms(1, 1, 1, new Quaternion());
    const target = arms(1, 1.2, 0.85, new Quaternion());
    const turn = new Quaternion().setFromAxisAngle(new Vector3(1,0,0), 0.6);
    const clip = new AnimationClip('Fire', 1, [
      new QuaternionKeyframeTrack('hand_r.quaternion', [0,1], [0,0,0,1, ...turn.toArray()]),
      new QuaternionKeyframeTrack('index_02_r.quaternion', [0,1], [0,0,0,1, ...turn.toArray()]),
    ]);
    const result = retargetFirstPersonArms(source.root, source.skeleton, [clip], target.skeleton, {
      sourceForward: '+Z', targetEye: [0,0,0], fps: 30,
      weapon: {
        sourceSocket: { position: [0,0.02,0.09], quaternion: [0,0,0,1], scale: 1.4 },
        grip: {
          schema: 'asset-studio.grip/1', side: 'R', handBone: 'hand_r', recipe: 'pistol',
          handLocal: { position: [0.03,-0.02,0.06], quaternion: [0,0.6,0,0.8], scale: 1.4 },
          palmFrame: { gripOffset: [0,0,0], gripRotationDeg: [0,0,0], offHandSocket: [0,0,0], tipOffset: [0,0,0] },
          controls: {}, fit: { score: 100, touchingCount: 5, missedFingers: [], maxPenetrationMm: 0, repairsTried: 0 },
          fingerQuaternions: { index_02_r: [0,0,0,1] },
          squeeze: { index_02_r: [0,0.6,0,0.8] },
        },
        triggerPhase: () => 1,
      },
    });
    const sample = (root: Group, c: AnimationClip) => {
      const m = new AnimationMixer(root);
      m.clipAction(c).play();
      m.update(0.5);
      root.updateMatrixWorld(true);
    };
    sample(source.root, clip);
    sample(target.root, result.clips[0]);
    const a = source.skeleton.getBoneByName('hand_r')!, b = target.skeleton.getBoneByName('hand_r')!;
    const p = a.localToWorld(new Vector3(0,0.02,0.09));
    expect(p.distanceTo(b.localToWorld(new Vector3(0.03,-0.02,0.06)))).toBeLessThan(0.0001);
    const aim = b.getWorldQuaternion(new Quaternion()).multiply(new Quaternion(0,0.6,0,0.8));
    expect(a.getWorldQuaternion(new Quaternion()).angleTo(aim)).toBeLessThan(0.001);
    expect(target.skeleton.getBoneByName('index_02_r')!.quaternion.y).toBeCloseTo(0.6);
  });

  it('releases and regrips the support hand only on the selected clip while preserving the weapon path', () => {
    const source = arms(1, 1, 1, new Quaternion());
    const target = arms(1, 1, 1, new Quaternion());
    const clips = ['Idle','Reload'].map(name => new AnimationClip(name, 2, [
      new VectorKeyframeTrack('upperarm_r.position', [0, 1, 2],
        [-0.18, 0, 0, -0.16, 0.02, 0, -0.18, 0, 0]),
    ]));
    const result = retargetFirstPersonArms(source.root, source.skeleton, clips, target.skeleton, {
      sourceForward: '+Z', targetEye: [0, 0, 0], fps: 60,
      weapon: {
        sourceSocket: { position: [0, 0, 0], quaternion: [0, 0, 0, 1] },
        grip: {
          schema: 'asset-studio.grip/1', side: 'R', handBone: 'hand_r', recipe: 'longarm',
          handLocal: { position: [0, 0, 0], quaternion: [0, 0, 0, 1] },
          palmFrame: { gripOffset: [0,0,0], gripRotationDeg: [0,0,0], offHandSocket: [0,0,0], tipOffset: [0,0,0] },
          controls: {}, fit: { score: 100, touchingCount: 5, missedFingers: [], maxPenetrationMm: 0, repairsTried: 0 },
          fingerQuaternions: {},
          support: {
            side: 'L', maxPenetrationMm: 0,
            handLocal: { position: [-0.76, 0, 0], quaternion: [0, 0, 0, 1] },
            fingerQuaternions: { index_02_l: [0,0.6,0,0.8], thumb_01_l: [0.6,0,0,0.8] },
          },
        },
        supportRelease: {
          clip: 'Reload', start: 0.3, end: 1.7,
          forend: { center: [0,0,0], surfacePoint: [0,0,-0.03], normal: [0,0,-1],
            axis: [0,1,0], mode: 'cradle', halfHeightM: 0.03, halfWidthM: 0.025 },
        },
      },
    });
    const mixer = new AnimationMixer(target.root);
    const { skeleton } = target;
    const sample = (time: number) => {
      mixer.setTime(time);
      target.root.updateMatrixWorld(true);
      const right = world(skeleton, 'hand_r');
      const left = world(skeleton, 'hand_l');
      return { right, offset: left.clone().sub(right), forearm: left.distanceTo(world(skeleton, 'lowerarm_l')),
        curl: skeleton.getBoneByName('index_02_l')!.quaternion.y,
        thumb: skeleton.getBoneByName('thumb_01_l')!.quaternion.clone() };
    };
    mixer.clipAction(result.clips[0]).play();
    const idle = sample(1);
    mixer.stopAllAction();
    mixer.clipAction(result.clips[1]).play();
    const start = sample(0.3), free = sample(1), end = sample(1.7);
    expect(idle.curl).toBeCloseTo(0.6);
    expect(free.curl).toBeLessThan(0.25);
    expect(free.thumb.angleTo(idle.thumb)).toBeGreaterThan(0.3);
    expect(free.offset.distanceTo(idle.offset)).toBeGreaterThan(0.1);
    expect(free.right.distanceTo(idle.right)).toBeLessThan(0.0001);
    expect(free.forearm).toBeCloseTo(idle.forearm, 5);
    for (const seated of [start, end]) {
      expect(seated.offset.distanceTo(idle.offset)).toBeLessThan(0.0001);
      expect(seated.curl).toBeCloseTo(idle.curl, 4);
    }
  });

  it('plays the fitted finger pose exactly in the reference clip when a palm bone sits between wrist and finger', () => {
    const source = arms(1, 1, 1, new Quaternion());
    const target = arms(1, 1.1, 0.9, new Quaternion());
    const palm = new Bone();
    palm.name = 'index_metacarpal_r';
    palm.quaternion.setFromAxisAngle(new Vector3(0.3, 1, 0.2).normalize(), 0.4);
    target.skeleton.getBoneByName('hand_r')!.add(palm);
    palm.attach(target.skeleton.getBoneByName('index_01_r')!);
    target.root.updateMatrixWorld(true);
    target.skeleton = new Skeleton([...target.skeleton.bones, palm]);
    const still = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.5).toArray();
    const idle = new AnimationClip('Idle', 1, [new QuaternionKeyframeTrack('index_01_r.quaternion', [0, 1], [...still, ...still])]);
    const fitted = new Quaternion().setFromAxisAngle(new Vector3(1, 0.2, 0).normalize(), 0.9);
    const result = retargetFirstPersonArms(source.root, source.skeleton, [idle], target.skeleton, {
      sourceForward: '+Z', targetEye: [0, 0, 0], fps: 30,
      weapon: {
        sourceSocket: { position: [0, 0.02, 0.09], quaternion: [0, 0, 0, 1] }, referenceClip: idle,
        grip: {
          schema: 'asset-studio.grip/1', side: 'R', handBone: 'hand_r', recipe: 'sword',
          handLocal: { position: [0.03, -0.02, 0.06], quaternion: [0, 0.6, 0, 0.8] },
          palmFrame: { gripOffset: [0, 0, 0], gripRotationDeg: [0, 0, 0], offHandSocket: [0, 0, 0], tipOffset: [0, 0, 0] },
          controls: {}, fit: { score: 100, touchingCount: 5, missedFingers: [], maxPenetrationMm: 0, repairsTried: 0 },
          fingerQuaternions: { index_01_r: fitted.toArray() as [number, number, number, number] },
        },
      },
    });
    const track = result.clips[0]!.tracks.find((t) => t.name === 'index_01_r.quaternion')!;
    expect(new Quaternion().fromArray(track.values).angleTo(fitted)).toBeLessThan(0.002);
  });

  it('reads which side of the weapon the other palm is on from a clip', () => {
    const source = arms(1, 1, 1, new Quaternion());
    const idle = new AnimationClip('Idle', 1, []);
    const socket = { position: [0, 0, 0] as [number, number, number], quaternion: [0, 0, 0, 1] as [number, number, number, number] };
    const a = supportPalmFromClip(source.root, source.skeleton, idle, socket, 'R');
    // Turning the weapon in the hand turns the answer the other way, because it is in the weapon's space.
    const turn = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), Math.PI / 2);
    const b = supportPalmFromClip(source.root, source.skeleton, idle, { ...socket, quaternion: turn.toArray() as typeof socket.quaternion }, 'R');
    expect(new Vector3(...b.normal).applyQuaternion(turn).distanceTo(new Vector3(...a.normal))).toBeLessThan(1e-6);
    expect(new Vector3(...a.normal).dot(new Vector3(...a.up))).toBeCloseTo(0, 6);
    expect(new Vector3(...a.normal).length()).toBeCloseTo(1, 6);
  });

  it('keeps knuckles, hand frames, finger and forearm directions in the view whatever the proportions and joint axes', async () => {
    const source = arms(-1, 1, 1.2, new Quaternion().setFromAxisAngle(new Vector3(1, 2, 3).normalize(), 1.1));
    const target = arms(1, 1.25, 0.8, new Quaternion());
    const palm = new Bone();
    palm.name = 'index_metacarpal_r';
    palm.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), 0.25);
    target.skeleton.getBoneByName('hand_r')!.add(palm);
    palm.attach(target.skeleton.getBoneByName('index_01_r')!);
    target.root.updateMatrixWorld(true);
    target.skeleton = new Skeleton([...target.skeleton.bones, palm]);
    const turn = (name: string, axis: Vector3, angles: number[]) => {
      const bone = source.skeleton.bones.find((b) => b.name === name)!;
      return new QuaternionKeyframeTrack(
        `${name}.quaternion`,
        angles.map((_, i) => i * 0.25),
        angles.flatMap((a) => bone.quaternion.clone().multiply(new Quaternion().setFromAxisAngle(axis, a)).toArray()),
      );
    };
    const clip = new AnimationClip('swing', 0.5, [
      turn('upperarm_r', new Vector3(1, 0, 0), [0, 0.7, 1.2]),
      turn('lowerarm_r', new Vector3(0, 1, 0), [0, -0.5, 0.4]),
      turn('hand_r', new Vector3(0, 0, 1), [0, 0.6, -0.5]),
      turn('index_02_r', new Vector3(1, 0, 0), [0, 0.8, 1.1]),
      turn('upperarm_l', new Vector3(0, 0, 1), [0, 0.4, 0.2]),
    ]);
    const eyeS = new Vector3(0, 1.6, -0.1);
    const eyeT = new Vector3(0, 2, 0.15);
    const result = retargetFirstPersonArms(source.root, source.skeleton, [clip], target.skeleton, {
      sourceEye: eyeS.toArray() as [number, number, number],
      targetEye: eyeT.toArray() as [number, number, number],
      tolerance: 0.001,
    });
    expect(result.reports[0]!.knuckleErrorMm).toBeLessThan(0.001);

    const play = (root: Group, c: AnimationClip, t: number) => {
      const mixer = new AnimationMixer(root);
      mixer.clipAction(c).play();
      mixer.setTime(t);
      root.updateMatrixWorld(true);
    };
    const about = new Quaternion(0, 1, 0, 0);
    const across = (p: Vector3) => p.clone().sub(eyeS).applyQuaternion(about).add(eyeT);
    for (const t of [0, 0.2, 0.25, 0.45]) {
      play(source.root, clip, t);
      play(target.root, result.clips[0]!, t);
      for (const side of ['l', 'r'] as ArmSide[]) {
        const line = (s: Skeleton, a: string, b: string) => world(s, `${b}_${side}`).sub(world(s, `${a}_${side}`)).normalize();
        expect(world(target.skeleton, `middle_01_${side}`).distanceTo(across(world(source.skeleton, `middle_01_${side}`)))).toBeLessThan(1e-4);
        expect(frameOf(target.skeleton, side).angleTo(about.clone().multiply(frameOf(source.skeleton, side)))).toBeLessThan(2e-3);
        for (const [a, b] of [['lowerarm', 'hand'], ['upperarm', 'lowerarm'], ['index_01', 'index_02'], ['index_02', 'index_03'], ['thumb_01', 'thumb_02']] as const) {
          expect(line(target.skeleton, a, b).angleTo(line(source.skeleton, a, b).applyQuaternion(about))).toBeLessThan(2e-3);
        }
      }
    }
    // Bones keep their own lengths: only the shoulders move.
    expect(world(target.skeleton, 'lowerarm_r').distanceTo(world(target.skeleton, 'hand_r'))).toBeCloseTo(1.25 * Math.hypot(0.08, 0.16, 0.18), 5);
    // What a game seats on the source hand lands in the same place on the target's.
    const seat = new Vector3(0.05, -0.02, 0.08);
    const hand = (s: Skeleton) => s.bones.find((b) => b.name === 'hand_l')!;
    const fit = result.hands.l.sourceHandInTarget;
    const moved = seat.clone().applyQuaternion(new Quaternion(...fit.quaternion)).add(new Vector3(...fit.position));
    expect(hand(target.skeleton).localToWorld(moved).distanceTo(across(hand(source.skeleton).localToWorld(seat.clone())))).toBeLessThan(1e-4);
  });

  it('keeps the shape of a hand the source shrinks to a point, and says so', () => {
    const source = arms(-1, 1, 1, new Quaternion());
    const target = arms(1, 1, 1, new Quaternion());
    const clip = new AnimationClip('hidden', 0.5, [new VectorKeyframeTrack('hand_l.scale', [0, 0.5], [1e-6, 1e-6, 1e-6, 1e-6, 1e-6, 1e-6])]);
    const result = retargetFirstPersonArms(source.root, source.skeleton, [clip], target.skeleton, { targetEye: [0, 0, 0] });
    expect(result.reports[0]!.collapsed.filter((n) => n.endsWith('_r'))).toEqual([]);
    expect(result.reports[0]!.collapsed).toContain('middle_01_l');
    const rest = target.skeleton.bones.map((b) => b.quaternion.clone());
    const mixer = new AnimationMixer(target.root);
    mixer.clipAction(result.clips[0]!).play();
    mixer.setTime(0.25);
    target.skeleton.bones.forEach((bone, i) => expect(bone.quaternion.angleTo(rest[i]!)).toBeLessThan(2e-3));
  });

  it('names the joints a skeleton lacks', () => {
    const source = arms(-1, 1, 1, new Quaternion());
    const bad = arms(1, 1, 1, new Quaternion());
    bad.skeleton.bones.find((b) => b.name === 'thumb_03_r')!.name = 'thumb_tip';
    expect(() => retargetFirstPersonArms(source.root, source.skeleton, [], bad.skeleton, { targetEye: [0, 0, 0] })).toThrow(/target skeleton has no thumb_03_r/);
  });
});
