import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { buildCanonicalUe5Skeleton, isWeaponIkLayer, offsetWeaponKeys, type MotionSpec, type WeaponRigSpec } from '@asset-studio/motion';
import { ArmsSpecSession } from '../src/motion-arms-session.js';
import { armWayAngles, turnedArmWay } from '../src/motion-weapon-keys.js';

const SPEC = {
  schema: 'motion-spec/1',
  rig: 'parahuman-mpfb-123-v1',
  name: 'Cut',
  duration: 1,
  layers: [{ weaponIk: 'R', keys: [0, 0.5, 1].map((t) => ({ t, pos: [20 - 10 * t, -20, 0.45], aim: [-10, 40], edgeDir: [-0.5, 0, 0.85] })) }],
} as unknown as MotionSpec;
const WEAPON = {
  recipe: 'sword',
  side: 'R',
  socket: { position: [0, 0, 0], quaternion: [0, 0, 0, 1] },
  aim: { origin: [0, 0, 0], axis: [0, 0, -1], up: [0, 1, 0], muzzle: [0, 0, -1] },
} as unknown as WeaponRigSpec;
const moved = (spec: MotionSpec, by: number): MotionSpec => ({ ...spec, layers: spec.layers.map((l) => (isWeaponIkLayer(l) ? offsetWeaponKeys(l, [1], { pos: [by, 0, 0] }) : l)) });

function open(more: Partial<ConstructorParameters<typeof ArmsSpecSession>[0]> = {}) {
  const { root, skeleton } = buildCanonicalUe5Skeleton('fp-view-68');
  const clip = new THREE.AnimationClip('Cut', 1, [new THREE.QuaternionKeyframeTrack('hand_r.quaternion', [0, 1], [0, 0, 0, 1, 0, 0, 0, 1])]);
  const told: string[] = [];
  const edits: Array<MotionSpec | null> = [];
  const saved: MotionSpec[] = [];
  const session = new ArmsSpecSession({
    clipId: 'a', root, skeleton, clip, spec: SPEC, weaponRig: WEAPON, camera: {},
    save: async (s) => (saved.push(s), 'arms.glb'),
    reload: async () => clip,
    setStatus: (m) => told.push(m),
    onEdited: (s) => edits.push(s),
    ...more,
  });
  return { session, told, edits, saved };
}

describe('the spec of a clip on imported arms', () => {
  it('makes a drag one undo step and tells when nothing is left to save', () => {
    const { session, edits } = open();
    for (const by of [1, 2, 3]) session.previewSpec(moved(SPEC, by));
    expect(edits).toEqual([]);
    session.replaceSpec(session.peekSpec());
    expect(edits.at(-1)).toBe(session.peekSpec());
    expect(session.undo()).toBe(true);
    expect(edits.at(-1)).toBeNull();
    expect(session.canUndo).toBe(false);
    expect(session.redo()).toBe(true);
  });

  it('saves only what changed, and goes on from the new bake', async () => {
    const { session, edits, saved, told } = open();
    await session.save();
    expect(saved).toEqual([]);
    session.replaceSpec(moved(SPEC, 4));
    await session.save();
    expect(saved).toEqual([moved(SPEC, 4)]);
    expect(edits.at(-1)).toBeNull();
    expect(told.at(-1)).toContain('Saved Cut');
  });

  it('keeps the edit when saving fails, and when it is opened again', async () => {
    const { session, edits, told } = open({ save: async () => Promise.reject(new Error('the bake failed')) });
    session.replaceSpec(moved(SPEC, 4));
    await session.save();
    expect(told.at(-1)).toBe('Not saved: the bake failed');
    const again = open({ edited: edits.at(-1)! }).session;
    expect(again.peekSpec()).toEqual(moved(SPEC, 4));
    expect(again.undo()).toBe(true);
    expect(again.peekSpec()).toEqual(SPEC);
  });

  it('plays over and over until told not to', () => {
    const { session } = open();
    session.setPlaying(true);
    session.tick(1.25);
    expect(session.getCurrentTime()).toBeCloseTo(0.25);
    session.repeat = false;
    session.tick(2);
    expect([session.getCurrentTime(), session.isPlaying()]).toEqual([1, false]);
  });
});

it('turns a forearm by degrees right and down', () => {
  const [right, down] = armWayAngles([0.25, -0.6, -0.76]);
  expect(right).toBeCloseTo(18.2, 1);
  expect(down).toBeCloseTo(36.9, 1);
  const turned = armWayAngles(turnedArmWay([0.25, -0.6, -0.76], 10, -20));
  expect(turned[0]).toBeCloseTo(right + 10, 0);
  expect(turned[1]).toBeCloseTo(down - 20, 0);
});
