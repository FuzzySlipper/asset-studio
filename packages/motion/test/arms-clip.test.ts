import { AnimationClip, AnimationMixer, type Bone, Euler, Group, Quaternion, QuaternionKeyframeTrack, Skeleton, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import {
  ArmsClip,
  buildCanonicalUe5Skeleton,
  createSpecRig,
  isWeaponIkLayer,
  loadControlProfile,
  matchWeaponKeys,
  offsetWeaponKeys,
  putWeaponKey,
  rekeyArmsClip,
  retimeWeaponKey,
  sampleWeaponLayer,
  type MotionSpec,
  type WeaponIkKey,
  type WeaponIkLayer,
  type WeaponRigSpec,
} from '../src/index.js';

const rig = createSpecRig(loadControlProfile('parahuman-mpfb-123-v1'));
const WEAPON = {
  schema: 'asset-studio.weapon-rig/1',
  id: 'blade',
  weapon: 'blade.glb',
  recipe: 'sword',
  side: 'R',
  handAxes: 'ue5',
  socket: { position: [-0.025, -0.025, -0.04], quaternion: [-0.6675, 0.7038, -0.0944, 0.224], scale: 0.8 },
  aim: { origin: [0, 0, 0], axis: [0, 0, -1], up: [0, 1, 0], muzzle: [0, 0, -1] },
  parts: { custom: { hand: { point: [0, 0, 0.3] } } },
} as unknown as WeaponRigSpec;

const key = (t: number, right: number, aimUp: number, more: object = {}) =>
  ({ t, pos: [right, -20, 0.45], aim: [-10, aimUp], edgeDir: [-0.5, 0, 0.85], forearm: [0.3, -0.6, -0.7], ...more }) as WeaponIkKey;
const specOf = (layer: Partial<WeaponIkLayer>): MotionSpec => ({
  schema: 'motion-spec/1',
  rig: 'parahuman-mpfb-123-v1',
  name: 'Cut',
  duration: 1,
  stance: 'relaxed',
  layers: [{ weaponIk: 'R', mode: 'set', curve: 'eased', leadWith: 'cuttingEdge', keys: [key(0, 20, 50), key(0.4, 5, 20), key(1, 20, 50)], ...layer } as WeaponIkLayer],
});
const layerOf = (spec: MotionSpec) => spec.layers.find(isWeaponIkLayer)!;
const withLayer = (spec: MotionSpec, layer: WeaponIkLayer): MotionSpec => ({ ...spec, layers: [layer] });

/** Arms in a model that stands somewhere else in the scene, with a clip that swings the right one unless `still`. */
function arms(spec: MotionSpec, still = false) {
  const built = buildCanonicalUe5Skeleton('fp-view-68');
  const root = new Group();
  root.position.set(0.3, 1.4, -0.2);
  root.rotation.y = 0.5;
  root.add(built.root);
  root.updateMatrixWorld(true);
  const bones = new Map<string, Bone>(built.skeleton.bones.map((b) => [b.name, b]));
  const track = (name: string, turns: Array<[number, number, number]>) =>
    new QuaternionKeyframeTrack(`${name}.quaternion`, [0, 0.4, 1], turns.flatMap((t) => bones.get(name)!.quaternion.clone().multiply(new Quaternion().setFromEuler(new Euler(...t))).toArray()));
  const clip = new AnimationClip('Cut', 1, still
    ? [track('upperarm_r', [[0, 0, 0], [0, 0, 0], [0, 0, 0]])]
    : [track('upperarm_r', [[0, 0, 0], [0.3, 0.5, 0.1], [0, 0, 0]]), track('lowerarm_r', [[0, 0, 0], [0, 0, 0.6], [0, 0, 0]])]);
  const skeleton = built.skeleton as Skeleton;
  return { root, skeleton, bones, clip, view: new ArmsClip({ root, skeleton, clip, spec, rig, weaponRig: WEAPON }) };
}
const at = (b: Bone) => b.getWorldPosition(new Vector3());
const mm = (a: Vector3, b: Vector3) => a.distanceTo(b) * 1000;

describe('editing weapon keys on arms that play a baked clip', () => {
  it('shows the bake itself until something changes', () => {
    const spec = specOf({});
    const { root, clip, bones, view } = arms(spec);
    for (const t of [0, 0.17, 0.4, 0.83, 1]) {
      view.pose(structuredClone(spec), t);
      const shown = [...bones.values()].map((b) => b.quaternion.clone());
      const mixer = new AnimationMixer(root);
      mixer.clipAction(clip).play().time = t === 1 ? 0.999999 : t;
      mixer.update(0);
      [...bones.values()].forEach((b, i) => expect(b.quaternion.angleTo(shown[i])).toBeLessThan(1e-3));
    }
  });

  it('moves the weapon by what a key changed, and leaves the other keys alone', () => {
    const spec = specOf({});
    const { view, bones } = arms(spec);
    const edited = withLayer(spec, offsetWeaponKeys(layerOf(spec), [1], { pos: [6, 5, 0.02], aim: [4, -8] }));
    const look = (s: MotionSpec, t: number) => {
      view.pose(s, t);
      return view.weaponNow();
    };
    for (const t of [0, 1]) expect(mm(look(edited, t).position, look(spec, t).position)).toBeLessThan(0.01);
    const moved = look(edited, 0.4).position.sub(look(spec, 0.4).position);
    const asked = view.weaponAsked(edited, 0.4)!.position.sub(view.weaponAsked(spec, 0.4)!.position);
    expect(asked.length()).toBeGreaterThan(0.04);
    expect(mm(moved, asked)).toBeLessThan(0.01);

    // The arm keeps its lengths, and stays joined to the hand that moved.
    const lengths = () => [at(bones.get('upperarm_r')!).distanceTo(at(bones.get('lowerarm_r')!)), at(bones.get('lowerarm_r')!).distanceTo(at(bones.get('hand_r')!))];
    view.pose(spec, 0.4);
    const before = lengths();
    view.pose(edited, 0.4);
    lengths().forEach((v, i) => expect(v).toBeCloseTo(before[i], 6));
  });

  it('takes the swing along when a key is retimed', () => {
    const spec = specOf({});
    const { view, bones } = arms(spec);
    view.pose(spec, 0.4);
    const was = at(bones.get('hand_r')!);
    view.pose(withLayer(spec, retimeWeaponKey(layerOf(spec), 1, 0.6, 1)), 0.6);
    expect(mm(at(bones.get('hand_r')!), was)).toBeLessThan(0.01);
  });

  it('puts the weapon right on a new key', () => {
    const spec = specOf({});
    const { view } = arms(spec);
    const edited = withLayer(spec, putWeaponKey(layerOf(spec), sampleWeaponLayer(layerOf(spec), 0.2, rig, spec)).layer);
    view.pose(edited, 0.2);
    const now = view.weaponNow();
    const asked = view.weaponAsked(edited, 0.2)!;
    expect(mm(now.position, asked.position)).toBeLessThan(0.01);
    expect(now.quaternion.angleTo(asked.quaternion)).toBeLessThan(1e-3);
  });

  it('keeps a support hand on the weapon, and a free one where the clip has it', () => {
    for (const lockOffHand of [true, false]) {
      const spec = specOf({ lockOffHand });
      const { root, view, bones } = arms(spec, true);
      const inWeapon = () => {
        const { position, quaternion } = view.weaponNow();
        return at(bones.get('hand_l')!).applyMatrix4(root.matrixWorld.clone().invert()).sub(position).applyQuaternion(quaternion.invert());
      };
      view.pose(spec, 0.4);
      const [held, hand] = [inWeapon(), at(bones.get('hand_l')!)];
      view.pose(withLayer(spec, offsetWeaponKeys(layerOf(spec), [1], { pos: [8, 0, 0], aim: [0, 10] })), 0.4);
      if (lockOffHand) expect(mm(inWeapon(), held)).toBeLessThan(0.01);
      else expect(mm(at(bones.get('hand_l')!), hand)).toBeLessThan(0.01);
    }
  });

  it('turns a weapon about the part its layer keys with posAt', () => {
    const spec = specOf({ posAt: 'hand' } as object);
    const { view } = arms(spec, true);
    const grip = (s: MotionSpec) => {
      view.pose(s, 0.4);
      const { position, quaternion } = view.weaponNow();
      return new Vector3(0, 0, 0.3 * 0.8).applyQuaternion(quaternion).add(position);
    };
    const aimed = withLayer(spec, offsetWeaponKeys(layerOf(spec), [1], { aim: [0, 30] }));
    const asked = view.weaponAsked(aimed, 0.4)!;
    expect(mm(asked.position, view.weaponAsked(spec, 0.4)!.position)).toBeGreaterThan(50);
    expect(mm(grip(aimed), grip(spec))).toBeLessThan(0.01 + mm(view.weaponNow().position, asked.position));
  });

  it('takes the weapon from its own joint, and both hands along wherever they are on it', () => {
    const spec = specOf({ lockOffHand: true });
    const { root, skeleton, clip, bones } = arms(spec);
    // The right hand swings along a weapon that stands still, and the left one is nowhere near it.
    const weaponRig = { ...WEAPON, handAxes: undefined, handBone: 'weapon_r', socket: { position: [0, 0, 0.1], quaternion: [0, 0, 0, 1] } } as unknown as WeaponRigSpec;
    const view = new ArmsClip({ root, skeleton, clip, spec, rig, weaponRig });
    const edited = withLayer(spec, offsetWeaponKeys(layerOf(spec), [1], { pos: [6, 5, 0.02], aim: [4, -8] }));
    const seen = (s: MotionSpec) => {
      view.pose(s, 0.4);
      const back = bones.get('weapon_r')!.matrixWorld.clone().invert();
      return { weapon: at(bones.get('weapon_r')!), hands: ['hand_r', 'hand_l'].map((n) => at(bones.get(n)!).applyMatrix4(back)) };
    };
    const [was, now] = [seen(spec), seen(edited)];
    expect(mm(was.weapon, now.weapon)).toBeGreaterThan(40);
    now.hands.forEach((h, i) => expect(mm(h, was.hands[i])).toBeLessThan(0.01));
    expect(() => new ArmsClip({ root, skeleton, clip, spec, rig, weaponRig, refit: WEAPON })).toThrow(/refitted/);
  });

  it('gives the forearm way before the wrist bends too far', () => {
    const spec = specOf({});
    const { view } = arms(spec);
    const forward = withLayer(spec, { ...layerOf(spec), keys: layerOf(spec).keys.map((k, i) => (i === 1 ? ({ ...k, forearm: [0, 0, 1] } as WeaponIkKey) : k)) });
    expect(view.pose(forward, 0.4).forearmGaveDeg).toBeGreaterThan(20);
  });

  it('says what is wrong with a spec it cannot show', () => {
    const spec = specOf({});
    const { view } = arms(spec);
    expect(() => view.pose(withLayer(spec, { ...layerOf(spec), curve: 'wavy' } as unknown as WeaponIkLayer), 0)).toThrow(/curve/);
  });
});

describe('matchWeaponKeys', () => {
  const keys = [key(0, 20, 50), key(0.4, 5, 20), key(1, 20, 50)];
  it('knows retimed, changed, added and removed keys', () => {
    expect(matchWeaponKeys(keys, keys)).toEqual([0, 1, 2]);
    expect(matchWeaponKeys([keys[0], { ...keys[1], t: 0.55 }, keys[2]], keys)).toEqual([0, 1, 2]);
    expect(matchWeaponKeys([keys[0], key(0.4, 30, 0), keys[2]], keys)).toEqual([0, 1, 2]);
    expect(matchWeaponKeys([keys[0], key(0.2, 12, 35), keys[1], keys[2]], keys)).toEqual([0, -1, 1, 2]);
    expect(matchWeaponKeys([keys[0], keys[2]], keys)).toEqual([0, 2]);
  });
});

describe('baking edited weapon keys', () => {
  const lookAt = (view: ArmsClip, s: MotionSpec, t: number) => (view.pose(s, t), view.weaponNow());

  it('gives the source clip back while the spec asks for nothing new', () => {
    const spec = specOf({});
    const { root, skeleton, clip } = arms(spec);
    const { clip: baked, report } = rekeyArmsClip({ root, skeleton, clip, spec, rig, weaponRig: WEAPON }, { ...structuredClone(spec), description: 'Other words' });
    expect(report.changed).toBe(false);
    expect(baked.tracks.map((t) => [t.name, [...t.times], [...t.values]])).toEqual(clip.tracks.map((t) => [t.name, [...t.times], [...t.values]]));
  });

  it('bakes what the edited view shows, retimed and moved', () => {
    const spec = specOf({});
    const { root, skeleton, clip, view } = arms(spec);
    const edited = { ...withLayer(spec, retimeWeaponKey(offsetWeaponKeys(layerOf(spec), [1], { pos: [6, 5, 0.02], aim: [4, -8] }), 1, 0.55, 1.2)), duration: 1.2 };
    const { clip: baked, report } = rekeyArmsClip({ root, skeleton, clip, spec, rig, weaponRig: WEAPON }, edited);
    expect(baked.duration).toBe(1.2);
    expect(report.weaponMovedMm).toBeGreaterThan(30);
    const after = new ArmsClip({ root, skeleton, clip: baked, spec: edited, rig, weaponRig: WEAPON });
    for (const t of [0, 0.123, 0.4, 0.55, 0.9, 1.2]) {
      const [shown, got] = [lookAt(view, edited, t), lookAt(after, edited, t)];
      expect(mm(shown.position, got.position)).toBeLessThan(0.5);
      expect(shown.quaternion.angleTo(got.quaternion)).toBeLessThan(0.005);
    }
  });

  it('puts another weapon in the hand, pointing where the first did with its grip in the same place', () => {
    const spec = specOf({});
    const { root, skeleton, clip, view } = arms(spec);
    const turned = new Quaternion(...WEAPON.socket.quaternion).multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.2));
    const other = { ...WEAPON, socket: { ...WEAPON.socket, quaternion: turned.toArray() as [number, number, number, number] } };
    const { clip: baked, report } = rekeyArmsClip({ root, skeleton, clip, spec, rig, weaponRig: WEAPON, refit: other }, spec);
    expect(report.changed).toBe(true);
    const after = new ArmsClip({ root, skeleton, clip: baked, spec, rig, weaponRig: other });
    for (const t of [0, 0.3, 1]) {
      const [shown, got] = [lookAt(view, spec, t), lookAt(after, spec, t)];
      expect(shown.quaternion.angleTo(got.quaternion)).toBeLessThan(0.005);
      const grip = (w: typeof shown, r: WeaponRigSpec) => new Vector3(...(r.parts?.primaryGrip?.point ?? [0, 0, 0])).applyQuaternion(w.quaternion).add(w.position);
      expect(mm(grip(shown, WEAPON), grip(got, other))).toBeLessThan(0.5);
    }
  });
});
