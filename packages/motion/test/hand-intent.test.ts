import { describe, expect, it } from 'vitest';
import {
  AnimationClip,
  AnimationMixer,
  Bone,
  Group,
  LoopOnce,
  NumberKeyframeTrack,
  Object3D,
  Quaternion as Q,
  QuaternionKeyframeTrack,
  Skeleton,
  Vector3 as V,
  VectorKeyframeTrack,
} from 'three';
import { GRIP_FINGER_NAMES } from '../src/authoring/grip-reference.js';
import { stitchClipsSequence } from '../src/authoring/sequence.js';
import { auditHandIntents } from '../src/authoring/hand-intent-audit.js';
import {
  bakeHandIntents,
  createHandIntentController,
  createHandIntentGroup,
  type HandIntentReport,
} from '../src/authoring/hand-intent.js';
import { createPropHandoff, planPassingStops } from '../src/authoring/prop-handoff.js';
import { type MotionSequenceSpec, validateMotionSequenceSpec } from '../src/authoring/foundry-schemas.js';

function fixture() {
  const root = new Group(),
    bones: Bone[] = [];
  function bone(name: string, parent: Object3D, x: number, y: number, z: number) {
    const b = new Bone();
    b.name = name;
    b.position.set(x, y, z);
    parent.add(b);
    bones.push(b);
    return b;
  }
  const body = bone('pelvis', root, 0, 0, 0);
  for (const [s, sign] of [
    ['l', 1],
    ['r', -1],
  ] as const) {
    const upper = bone('upperarm_' + s, body, 0.19 * sign, 1.34, 0);
    const fore = bone('lowerarm_' + s, upper, 0.056 * sign, -0.25, 0.08);
    const wrist = bone('hand_' + s, fore, 0, -0.05, 0.25);
    bone('lowerarm_twist_01_' + s, fore, 0, 0, 0.08);
    for (const [i, d] of GRIP_FINGER_NAMES.entries()) {
      let parent = wrist;
      for (let k = 1; k <= 3; k++)
        parent = bone(d + '_0' + k + '_' + s, parent, 0, k === 1 ? 0.018 * (2 - i) : 0, k === 1 ? 0.082 : 0.033);
    }
  }
  const cup = new Group();
  cup.name = 'Cup';
  cup.position.set(-0.18, 1.03, 0.39);
  root.add(cup);
  const target = new Group();
  target.name = 'Counter';
  target.position.set(0.04, 0.05, 0);
  root.add(target);
  root.updateMatrixWorld(true);
  return { root, skeleton: new Skeleton(bones), cup, target, body };
}
const z = (angle: number) => new Q().setFromAxisAngle(new V(0, 0, 1), angle);
function rotate(bone: string, a: number, b = a) {
  return new QuaternionKeyframeTrack(bone + '.quaternion', [0, 1], [...z(a).toArray(), ...z(b).toArray()]);
}
function move(name: string, from: number[], to: number[]) {
  return new VectorKeyframeTrack(name + '.position', [0, 1], [...from, ...to]);
}
const clips = new Map([
  [
    'Pickup',
    new AnimationClip('Pickup', 1, [
      rotate('index_01_r', 0.91),
      rotate('thumb_02_r', 0.68),
      rotate('lowerarm_twist_01_r', 0.15),
      rotate('index_01_l', 0.07),
    ]),
  ],
  [
    'Talk',
    new AnimationClip('Talk', 1, [
      rotate('index_01_r', 0),
      rotate('thumb_02_r', -0.2),
      rotate('lowerarm_r', 0.19, 0.75),
      rotate('lowerarm_twist_01_r', -0.7),
      rotate('index_01_l', 0.48),
      move('pelvis', [0, 0, 0], [0.03, 0, 0]),
    ]),
  ],
  [
    'Exit',
    new AnimationClip('Exit', 1, [
      rotate('index_01_r', 0.1),
      rotate('index_01_l', 0.23),
      move('pelvis', [0.03, 0, 0], [0.1, 0, 0.1]),
    ]),
  ],
]);
function player(rig: ReturnType<typeof fixture>, clip: AnimationClip) {
  const mixer = new AnimationMixer(rig.root),
    act = mixer.clipAction(clip).setLoop(LoopOnce, 1);
  act.clampWhenFinished = true;
  act.play();
  const bone = (n: string) => rig.root.getObjectByName(n)!;
  return {
    bone,
    p: (n: string) => bone(n).getWorldPosition(new V()),
    at: (t: number) => {
      mixer.setTime(t);
      rig.root.updateMatrixWorld(true);
    },
  };
}
describe('persistent hand intent', () => {
  it('takes live commands at arbitrary times without cumulative pose drift and can reset to the mixer', () => {
    const rig = fixture(),
      driver = createHandIntentController(rig);
    const current = player(rig, clips.get('Talk')!);
    const joint = rig.skeleton.getBoneByName('index_01_r')!;
    const close = { index_01_r: z(0.95).toArray() };
    driver.update(83.17, () => current.at(0.17), [
      { side: 'R', mode: 'hold', prop: 'Cup', anchor: 'world', grip: close },
    ]);
    const location = current.p('hand_r');
    for (const t of [0.21, 0.37, 0.64, 0.93]) {
      driver.update(83 + t, () => current.at(t));
      expect(driver.current('R')?.mode).toBe('hold');
      expect(driver.current('L')).toBeUndefined();
      expect(current.p('hand_r').distanceTo(location)).toBeLessThan(0.00001);
      expect(joint.quaternion.angleTo(z(0.95))).toBeLessThan(0.0001);
    }
    driver.update(84, () => current.at(0.01), [{ mode: 'free', side: 'R', blendSec: 0.12 }]);
    driver.update(84.07, () => current.at(0.08));
    expect(joint.quaternion.angleTo(z(0))).toBeGreaterThan(0.01);
    driver.update(84.14, () => current.at(0.15));
    expect(driver.current('R')).toBeUndefined();
    expect(joint.quaternion.angleTo(z(0))).toBeLessThan(0.0001);
    driver.update(84.3, () => current.at(0.31), [{ side: 'L', mode: 'rest', blendSec: 0 }]);
    driver.reset();
    expect(driver.current('L')).toBeUndefined();
    expect(current.bone('index_01_l').quaternion.normalize().angleTo(z(0.48))).toBeLessThan(0.0001);
  });
  it('measures a slipped prop independently of the solver and ignores pre-grip motion', () => {
    const rig = fixture();
    const test = new AnimationClip('broken', 1, [move('Cup', [0, 1, 0], [0.2, 1, 0])]);
    const [v] = auditHandIntents(
      rig.root,
      test,
      [{ side: 'R', mode: 'hold', startSec: 0, endSec: 1, blendSec: 0.5, prop: 'Cup', maxTargetErrorMm: 0 }],
      120,
    );
    expect(v.samples).toBe(60);
    expect(v.maxPropDriftMm).toBeCloseTo(98.333, 2);
    expect(rig.cup.position.x).toBeCloseTo(-0.18);
  });
  it('does not double keys when a stitched clock has a float32 duration', () => {
    const rig = fixture();
    const result = stitchClipsSequence(
      clips,
      {
        name: 'mixed',
        schema: 'motion-sequence/1',
        fps: 60,
        segments: [
          { clip: 'Pickup', handIntents: [{ mode: 'hold', timeSec: 0.5, side: 'L' }] },
          { clip: 'Talk', blendSec: 0.10000004 },
        ],
      },
      rig,
    );
    const times = result.tracks.find((t) => t.name === 'index_01_l.quaternion')!.times;
    for (let k = 1; k < times.length; k++) expect(times[k] - times[k - 1]).toBeGreaterThan(0.016);
  });
  it('keeps a loaded hand through keyed idle, a loop and a crossfade, and releases without moving the parked object', () => {
    const rig = fixture(),
      reports: HandIntentReport[] = [];
    const spec: MotionSequenceSpec = {
      name: 'interrupt',
      schema: 'motion-sequence/1',
      fps: 60,
      segments: [
        {
          clip: 'Pickup',
          handIntents: [{ side: 'R', mode: 'hold', prop: 'Cup', anchor: 'pelvis', timeSec: 0.69 }],
        },
        { clip: 'Talk', blendSec: 0.2, loops: 2 },
        {
          clip: 'Exit',
          blendSec: 0.2,
          handIntents: [{ side: 'R', timeSec: 0.31, mode: 'release', blendSec: 0.12 }],
        },
      ],
    };
    const before = rig.cup.position.clone();
    const result = stitchClipsSequence(clips, spec, { ...rig, onReport: (r) => reports.push(...r) });
    expect(rig.cup.position.equals(before)).toBe(true);
    expect(rig.body.position.length()).toBe(0);
    expect(reports).toHaveLength(2);
    expect(reports[0].endSec).toBeCloseTo(2.91);
    const { bone, p, at } = player(rig, result);
    at(0.7);
    const offset = p('Cup').sub(p('hand_r')),
      anchor = p('hand_r').sub(p('pelvis'));
    for (const t of [1.25, 1.74, 2.35, 2.74, 2.9]) {
      at(t);
      expect(p('hand_r').sub(p('pelvis')).distanceTo(anchor)).toBeLessThan(1e-5);
      expect(p('Cup').sub(p('hand_r')).distanceTo(offset)).toBeLessThan(1e-5);
      expect(bone('index_01_r').quaternion.normalize().angleTo(z(0.91))).toBeLessThan(0.0001);
      expect(bone('lowerarm_twist_01_r').quaternion.normalize().angleTo(z(0.15))).toBeLessThan(0.0001);
    }
    at(1.5);
    expect(bone('index_01_l').quaternion.normalize().angleTo(z(0.48))).toBeLessThan(0.0001);
    at(3.05);
    const placed = p('Cup');
    at(3.57);
    expect(p('Cup').distanceTo(placed)).toBeLessThan(1e-6);
    expect(bone('index_01_r').quaternion.normalize().angleTo(z(0.1))).toBeLessThan(0.0001);
  });
  it('tracks a moving reference and a world support independently with a moving torso', () => {
    const rig = fixture(),
      reports: HandIntentReport[] = [];
    const clip = new AnimationClip('move', 1, [
      move('pelvis', [0, 0, 0], [0.12, 0.02, 0]),
      move('Counter', [0, 0, 0], [0.1, 0, 0.02]),
      rotate('Counter', 0, 0.24),
    ]);
    const dest = new V(0.22, 1.1, 0.29);
    const out = bakeHandIntents(
      clip,
      [
        { side: 'R', timeSec: 0, mode: 'support' },
        {
          side: 'L',
          timeSec: 0,
          mode: 'reach',
          position: dest.toArray(),
          anchor: 'Counter',
          rotation: [0, 0, 0, 1],
          blendSec: 0.3,
        },
      ],
      { ...rig, onReport: (r) => reports.push(...r) },
    );
    const { p, at, bone } = player(rig, out);
    at(0);
    const right = p('hand_r');
    for (const t of [0.32, 0.63, 0.89, 1]) {
      at(t);
      expect(p('hand_r').distanceTo(right)).toBeLessThan(0.0001);
      expect(bone('Counter').worldToLocal(p('hand_l')).distanceTo(dest)).toBeLessThan(0.0001);
      expect(
        bone('hand_l').getWorldQuaternion(new Q()).angleTo(bone('Counter').getWorldQuaternion(new Q())),
      ).toBeLessThan(0.0001);
    }
    expect(reports.every((r) => r.maxTargetErrorMm < 0.01)).toBe(true);
  });
  it('keeps the current partial grasp on interruption and permits explicit free movement again', () => {
    const rig = fixture();
    const clip = new AnimationClip('interrupt', 1, [rotate('thumb_01_l', 0, 0.75), rotate('index_01_l', 0, 0.8)]);
    const out = bakeHandIntents(
      clip,
      [
        { side: 'L', timeSec: 0, mode: 'rest', grip: { index_01_l: z(1.2).toArray() }, blendSec: 0.6 },
        { side: 'L', timeSec: 0.3, mode: 'hold' },
        { side: 'L', timeSec: 0.7, mode: 'free', blendSec: 0.2 },
      ],
      rig,
    );
    const { at, bone } = player(rig, out);
    for (const t of [0.3, 0.43, 0.67]) {
      at(t);
      expect(bone('index_01_l').quaternion.normalize().angleTo(z(0.6))).toBeLessThan(0.001);
    }
    at(0.96);
    expect(bone('index_01_l').quaternion.normalize().angleTo(z(0.768))).toBeLessThan(0.001);
    expect(out.tracks.some((t) => t.name === 'upperarm_l.quaternion')).toBe(false);
  });
  it('evaluates the carrying hand before a support attached to the same moving prop', () => {
    const rig = fixture();
    const clip = new AnimationClip('carry', 1, [
      move('pelvis', [0, 0, 0], [0.1, 0, 0]),
      rotate('lowerarm_r', 0, -0.25),
    ]);
    const out = bakeHandIntents(
      clip,
      [
        { side: 'L', timeSec: 0, mode: 'support', anchor: 'Cup' },
        { side: 'R', timeSec: 0, mode: 'hold', prop: 'Cup' },
      ],
      rig,
    );
    const { at, bone, p } = player(rig, out);
    at(0);
    const anchor = bone('Cup').worldToLocal(p('hand_l'));
    at(0.85);
    expect(bone('Cup').worldToLocal(p('hand_l')).distanceTo(anchor)).toBeLessThan(0.0001);
  });
  it('transfers a prop at one instant, even if the receiver is listed first', () => {
    const rig = fixture();
    const out = bakeHandIntents(
      new AnimationClip('pass', 1, [move('pelvis', [0, 0, 0], [0.1, 0, 0])]),
      [
        { side: 'R', mode: 'hold', prop: 'Cup', timeSec: 0, anchor: 'world' },
        { side: 'L', mode: 'hold', prop: 'Cup', timeSec: 0.5 },
        { side: 'R', mode: 'release', timeSec: 0.5 },
      ],
      rig,
    );
    const { p, at } = player(rig, out);
    at(0.48);
    const a = p('Cup');
    at(0.5);
    expect(p('Cup').distanceTo(a)).toBeLessThan(0.0001);
    const delta = p('Cup').sub(p('hand_l'));
    at(1);
    expect(p('Cup').sub(p('hand_l')).distanceTo(delta)).toBeLessThan(0.0001);
    expect(p('Cup').x - a.x).toBeCloseTo(0.05);
  });
  it('reports an unreachable goal, and restores the input rig even when a named anchor is missing', () => {
    const rig = fixture(),
      report: HandIntentReport[] = [];
    const clip = clips.get('Talk')!;
    bakeHandIntents(clip, [{ mode: 'reach', side: 'R', timeSec: 0, position: [0, 1.3, 3] }], {
      ...rig,
      onReport: (r) => report.push(...r),
    });
    expect(report[0].maxTargetErrorMm).toBeGreaterThan(2000);
    expect(() =>
      bakeHandIntents(clip, [{ mode: 'support', side: 'R', timeSec: 0.6, anchor: 'missing' }], rig),
    ).toThrow(/missing/);
    expect(rig.body.position.x).toBe(0);
    expect(rig.skeleton.getBoneByName('lowerarm_r')!.quaternion.equals(new Q())).toBe(true);
  });
  it('carries morph and scale tracks and rejects unknown modes or invalid cue times', () => {
    const clip = new AnimationClip('talk', 1, [
      new NumberKeyframeTrack('face.morphTargetInfluences', [0, 1], [0, 0.1, 0.3, 0.8]),
      new VectorKeyframeTrack('Cup.scale', [0, 1], [1, 1, 1, 0.9, 0.9, 0.9]),
    ]);
    const spec: MotionSequenceSpec = {
      schema: 'motion-sequence/1',
      name: 'repeat',
      segments: [{ clip: 'talk', loops: 2 }],
    };
    const out = stitchClipsSequence(new Map([['talk', clip]]), spec);
    expect(out.tracks[0].values[90]).toBeCloseTo(0.15);
    expect(out.tracks[1].values[135]).toBeCloseTo(0.95);
    for (const cue of [
      { mode: 'support', timeSec: -1 },
      { mode: 'oops', timeSec: 0 },
      { mode: 'reach', timeSec: 0 },
    ]) {
      expect(
        validateMotionSequenceSpec({ ...spec, segments: [{ clip: 'talk', handIntents: [{ side: 'R', ...cue }] }] })
          .ok,
      ).toBe(false);
    }
  });
});

describe('standing handoff planning', () => {
  const tall = {
    shoulder: new V(-0.19, 1.52, -0.015),
    wristToProp: new V(0.05, -0.01, 0.1),
    armLength: 0.56,
    across: -0.41,
  };
  const short = {
    shoulder: new V(-0.16, 1.26, 0),
    wristToProp: new V(0.045, 0.045, 0.09),
    armLength: 0.47,
    across: -0.41,
  };
  it('places each walker from their own grip and stature, preserving the requested elbow reserve', () => {
    const people = [tall, short] as const;
    const { reachable, stops, height } = planPassingStops(people, 1.23, 0.84);
    expect(reachable).toBe(true);
    expect(stops[0].forward).not.toBeCloseTo(stops[1].forward, 3);
    for (const [k, p] of people.entries()) {
      const arm = (z: number) => new V(p.across, height, z).sub(p.wristToProp).distanceTo(p.shoulder);
      expect(arm(stops[k].forward)).toBeCloseTo(p.armLength * 0.84, 7);
      expect(arm(stops[k].maxForward)).toBeCloseTo(p.armLength, 7);
      expect(arm(stops[k].forward + 0.34)).toBeGreaterThan(p.armLength);
    }
  });
  it('marks a lane outside the reach envelope and does not move the reachable partner', () => {
    const normal = planPassingStops([tall, short], 1.23);
    for (const other of [
      { ...short, across: -0.8 },
      { ...short, armLength: 0.06 },
    ]) {
      const blocked = planPassingStops([tall, other], 1.23);
      expect(blocked.reachable).toBe(false);
      expect(blocked.stops[1].reachable).toBe(false);
      expect(blocked.stops[0]).toEqual(normal.stops[0]);
    }
  });
});

describe('two actors sharing one prop', () => {
  const from = { actor: 'giver', side: 'R' } as const;
  const to = { actor: 'receiver', side: 'R' } as const;
  const prop = 'Cup';
  const plan = { from, to, prop, secureSec: 0.2, deadlineSec: 2 };
  function pair() {
    const giver = fixture(),
      receiver = fixture();
    const table = new Group();
    table.rotation.y = -0.4;
    table.position.set(-0.25, 0, 0.11);
    const cup = new Group();
    cup.name = prop;
    cup.position.set(0, 1.04, 0.34);
    cup.rotation.y = 0.63;
    table.add(cup);
    receiver.root.rotation.y = Math.PI;
    receiver.root.position.set(-0.48, 0, 0.78);
    const start = cup.getWorldPosition(new V());
    const group = createHandIntentGroup({ receiver, giver }, { Cup: cup });
    const handoff = createPropHandoff(plan);
    const wrist = receiver.skeleton.getBoneByName('hand_r')!;
    const where = () => cup.getWorldPosition(new V());
    const support = () => cup.worldToLocal(wrist.getWorldPosition(new V()));
    const sample = (ready: boolean, cancel = false) => ({ owner: group.owner(cup), ready, cancel });
    group.update(0, () => {}, [{ ...from, mode: 'hold', prop }]);
    return { group, handoff, giver, receiver, cup, sample, start, where, support };
  }
  it('moves one cup between two right hands on transformed rigs, even with the receiver listed first', () => {
    const { group, handoff, giver, receiver, cup, sample, start, where, support } = pair();
    expect(group.owner(giver.cup)).toBeUndefined();
    expect(group.owner(receiver.cup)).toBeUndefined();
    const parent = cup.parent;
    const update = (t: number) =>
      group.update(
        t,
        () => {
          giver.body.position.x = 0.05 * t;
          // An incoming clip with a different pose must not steal the held cup.
          receiver.body.position.x = -0.02 * t;
          cup.position.x = 0.25;
        },
        () => {
          expect(where().x).toBeCloseTo(start.x + 0.05 * t, 6);
          return handoff.advance(t, sample(true)).reverse();
        },
      );
    update(0.3);
    const anchor = support(),
      before = cup.getWorldQuaternion(new Q());
    expect(group.current(to.actor, to.side)?.mode).toBe('support');
    update(0.42);
    expect(group.owner(cup)).toEqual(from);
    expect(support().distanceTo(anchor)).toBeLessThan(0.00001);
    update(0.5);
    expect(group.owner(cup)).toEqual(to);
    expect(handoff.decidedAt).toBe(0.5);
    expect(cup.parent).toBe(parent);
    expect(where().distanceTo(start.clone().add(new V(0.025, 0, 0)))).toBeLessThan(0.00001);
    expect(cup.getWorldQuaternion(new Q()).angleTo(before)).toBeLessThan(0.00001);
    expect(support().distanceTo(anchor)).toBeLessThan(0.00001);
    group.update(0.75, () => {});
    const loaded = where();
    group.update(0.8, () => {
      giver.body.position.y = 0.4;
      receiver.body.position.y = 0.07;
    });
    expect(
      where()
        .sub(loaded)
        .distanceTo(new V(0, 0.07, 0)),
    ).toBeLessThan(0.00001);
    expect(handoff.advance(0.8, sample(false, true))).toEqual([]);
    group.update(0.9, () => {}, [{ ...to, mode: 'release', blendSec: 0 }]);
    const parked = where();
    group.update(1, () => {
      receiver.body.position.y = 0.19;
      cup.position.x = 0.8;
    });
    expect(group.owner(cup)).toBeUndefined();
    expect(where().distanceTo(parked)).toBeLessThan(0.00001);
    group.reset();
    expect(group.current('receiver', 'R')).toBeUndefined();
    expect(cup.position.x).toBe(0.8);
  });
  it('requires uninterrupted contact after a missed grip and transfers just once', () => {
    const { group, handoff, cup, sample } = pair();
    for (const [time, ready] of [
      [0.15, true],
      [0.34, false],
      [0.4, true],
      [0.59, true],
    ] as const) {
      group.update(
        time,
        () => {},
        () => handoff.advance(time, sample(ready)),
      );
      expect(group.owner(cup)).toEqual(from);
      expect(handoff.phase).toBe(ready ? 'shared' : 'offered');
    }
    group.update(
      0.6,
      () => {},
      () => handoff.advance(0.6, sample(true)),
    );
    expect(group.owner(cup)).toEqual(to);
    expect(handoff.phase).toBe('transferred');
    expect(handoff.advance(0.7, sample(true))).toEqual([]);
  });
  it.each([
    ['withdrawal', 0.36, true],
    ['timeout', 2, false],
  ] as const)('leaves the giver in charge on %s', (_, end, cancel) => {
    const { group, handoff, giver, cup, sample, start, where } = pair();
    group.update(
      0.2,
      () => {},
      () => handoff.advance(0.2, sample(true)),
    );
    group.update(
      end,
      () => {},
      () => handoff.advance(end, sample(true, cancel)),
    );
    expect(handoff.phase).toBe('withdrawn');
    expect(group.owner(cup)).toEqual(from);
    group.update(
      end + 0.3,
      () => {
        giver.body.position.y = 0.15;
      },
      () => handoff.advance(end + 0.3, sample(true)),
    );
    expect(where().y - start.y).toBeCloseTo(0.15);
    expect(group.current(to.actor, to.side)).toBeUndefined();
  });
  it('cannot transfer an unowned prop, or independently attach the same prop to two right hands', () => {
    const { group, cup } = pair();
    const handoff = createPropHandoff(plan);
    expect(handoff.advance(0.2, { ready: true })).toEqual([]);
    expect(handoff.phase).toBe('withdrawn');
    expect(() => group.update(0.2, () => {}, [{ ...to, mode: 'hold', prop }])).toThrow(/Release Cup/);
    expect(group.owner(cup)).toEqual(from);
  });
});
