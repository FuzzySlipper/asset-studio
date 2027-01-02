import { AnimationClip, Quaternion, QuaternionKeyframeTrack, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import {
  buildCanonicalUe5Skeleton,
  checkWrists,
  easedForearm,
  forearmForBend,
  handTurnToEase,
  wristBendOf,
  wristEase,
  wristLevel,
  WristProbe,
  wristSpells,
  wristStrain,
  type ElbowView,
  type WristBend,
  type WristPose,
} from '../src/index.js';

const VIEW: ElbowView = { eye: new Vector3(), right: new Vector3(1, 0, 0), up: new Vector3(0, 1, 0), forward: new Vector3(0, 0, -1) };
const level = (flexion: number, ulnar: number) => wristLevel(wristStrain({ flexion, ulnar }));

/** A hand in front of the player whose forearm runs `way` (right, up, ahead) while it is bent like `bend`. */
function hand(side: 'l' | 'r', way: [number, number, number], bend: WristBend): WristPose {
  const at = new Vector3(side === 'r' ? 0.22 : -0.22, -0.2, -0.38);
  const wanted = new Vector3(way[0], way[1], -way[2]).normalize().negate();
  const frame = new Quaternion().setFromUnitVectors(forearmForBend(side, new Quaternion(), bend), wanted);
  return { bend, at, frame, forearm: 0.26 };
}

describe('how hard a bend is on a wrist', () => {
  it('lets it go far to the palm, less far back and hardly sideways', () => {
    expect([level(40, 0), level(-40, 0), level(0, 15), level(0, -15)]).toEqual(['easy', 'tense', 'easy', 'tense']);
    expect([level(60, 0), level(-60, 0), level(0, 40), level(0, -40)]).toEqual(['tense', 'painful', 'painful', 'painful']);
  });

  it('adds bends in two directions', () => {
    expect(level(-25, 0)).toBe('easy');
    expect(level(0, 17)).toBe('easy');
    expect(level(-25, 17)).toBe('tense');
  });

  it('reaches 1 and 2 where the limits are', () => {
    expect(wristStrain({ flexion: -30, ulnar: 0 })).toBeCloseTo(1);
    expect(wristStrain({ flexion: -50, ulnar: 0 })).toBeCloseTo(2);
    expect(wristStrain({ flexion: 0, ulnar: -22 })).toBeCloseTo(2);
  });

  it.each(['l', 'r'] as const)('reads back the bend a forearm was made for (%s)', (side) => {
    const frame = new Quaternion(0.2, -0.4, 0.1, 0.88).normalize();
    for (const bend of [{ flexion: 50, ulnar: 10 }, { flexion: -70, ulnar: -20 }]) {
      const got = wristBendOf(side, frame, forearmForBend(side, frame, bend));
      expect(got.flexion).toBeCloseTo(bend.flexion);
      expect(got.ulnar).toBeCloseTo(bend.ulnar);
    }
  });
});

describe('strained stretches', () => {
  const samples = (strains: number[], step: number) => strains.map((strain, i) => ({ t: i * step, bend: { flexion: 0, ulnar: 0 }, strain, seen: true }));

  it('lets a wrist pass through pain but not stay in it', () => {
    expect(wristSpells(samples([0, 3, 3, 0, 0], 0.1))).toMatchObject([{ level: 'painful', held: false }]);
    expect(wristSpells(samples([0, 3, 3, 3, 3, 0], 0.1))).toMatchObject([{ level: 'painful', held: true }]);
  });

  it('allows tension for longer', () => {
    expect(wristSpells(samples([0, 1.5, 1.5, 1.5, 1.5, 0], 0.1))).toMatchObject([{ level: 'tense', held: false }]);
    expect(wristSpells(samples([0, 1.5, 1.5, 1.5, 1.5, 1.5, 1.5, 1.5, 0], 0.1))).toMatchObject([{ level: 'tense', held: true }]);
  });

  it('takes a short clip that is strained all through for a pose', () => {
    expect(wristSpells(samples([1.5, 1.5], 0.01))).toMatchObject([{ held: true }]);
  });
});

describe('where the elbow would have to be', () => {
  it.each(['l', 'r'] as const)('leaves an easy wrist about where it is (%s)', (side) => {
    const way: [number, number, number] = [side === 'r' ? 0.45 : -0.45, -0.6, -0.66];
    const got = easedForearm(side, hand(side, way, { flexion: 10, ulnar: 0 }), VIEW);
    expect(got.strain).toBeLessThanOrEqual(1);
    expect(got.way.angleTo(new Vector3(...way).normalize())).toBeLessThan(0.1);
  });

  it('eases a wrist bent back, with the elbow low and behind', () => {
    const got = easedForearm('r', hand('r', [0.45, -0.6, -0.66], { flexion: -55, ulnar: 0 }), VIEW);
    expect(got.strain).toBeLessThanOrEqual(1);
    expect(got.way.y).toBeLessThan(0.2);
    expect(got.way.z).toBeLessThan(0);
  });

  it('asks for the hand to turn when no elbow will do', () => {
    const back = hand('r', [0.45, -0.6, -0.66], { flexion: -120, ulnar: 0 });
    expect(easedForearm('r', back, VIEW).strain).toBeGreaterThan(1);
    expect(handTurnToEase('r', back, VIEW)).toBeGreaterThan(20);
    expect(wristEase('r', back, VIEW).says).toMatch(/turn the hand \d+° toward its palm/);
    expect(handTurnToEase('r', hand('r', [0.45, -0.6, -0.66], { flexion: 0, ulnar: 0 }), VIEW)).toBeNull();
  });
});

describe('a clip on a first-person rig', () => {
  const play = (degrees: number[]) => {
    const { root, skeleton } = buildCanonicalUe5Skeleton('fp-view-68');
    root.updateMatrixWorld(true);
    const probe = new WristProbe(root, skeleton);
    const bone = skeleton.bones.find((b) => b.name === 'hand_r')!;
    const inBone = (v: Vector3) => v.applyQuaternion(probe.read('r').frame).applyQuaternion(bone.getWorldQuaternion(new Quaternion()).invert());
    const across = inBone(new Vector3(1, 0, 0));
    const rest = bone.quaternion.clone();
    const start = probe.read('r').bend.flexion;
    const turns = degrees.flatMap((d) => rest.clone().multiply(new Quaternion().setFromAxisAngle(across, ((start - d) * Math.PI) / 180)).toArray());
    const clip = new AnimationClip('Bend', 1, [new QuaternionKeyframeTrack('hand_r.quaternion', degrees.map((_, i) => i / (degrees.length - 1)), turns)]);
    return { report: checkWrists(root, skeleton, clip, { camera: { fovDeg: 75, aspect: 16 / 9 } }).find((w) => w.side === 'R')!, bone, rest };
  };

  it('tells a hand that stays bent back from one that only passes through it', () => {
    const held = play([-60, -60]).report;
    expect(held).toMatchObject({ clip: 'Bend', verdict: 'painful' });
    expect(held.spells[0]).toMatchObject({ held: true });
    expect(held.spells[0].bend.flexion).toBeCloseTo(-60, 0);
    expect(held.spells[0].eased?.says).toBeTruthy();
    expect(play([0, 0, 0, 0, 0, -60, 0, 0, 0, 0, 0]).report.verdict).toBe('passing');
  });

  it('puts the skeleton back as it was', () => {
    const { bone, rest } = play([-60, -60]);
    expect(bone.quaternion.angleTo(rest)).toBeCloseTo(0);
  });
});
