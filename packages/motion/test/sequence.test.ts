import { describe, expect, it } from 'vitest';
import { AnimationClip, Quaternion, QuaternionKeyframeTrack, Vector3, VectorKeyframeTrack } from 'three';
import { repeatClipCycles, stitchClipsSequence } from '../src/authoring/index.js';
import { validateMotionSequenceSpec } from '../src/authoring/foundry-schemas.js';

describe('Step 1D sequence stitching & loop cycle repetition', () => {
  it('repeats a clip N times sequentially without hiding seam discontinuities', () => {
    const q0 = new Quaternion();
    const q1 = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.4);
    const clip = new AnimationClip('Walk', 1.0, [
      new QuaternionKeyframeTrack(
        'thigh_l.quaternion',
        [0, 0.5, 1.0],
        [q0.x, q0.y, q0.z, q0.w, q1.x, q1.y, q1.z, q1.w, q0.x, q0.y, q0.z, q0.w],
      ),
    ]);
    const tripled = repeatClipCycles(clip, 3, 30);
    expect(tripled.duration).toBeCloseTo(3.0, 3);
    expect(tripled.tracks).toHaveLength(1);
    expect(tripled.tracks[0].times.length).toBe(91);
  });

  it('stitches multi-clip village sequences with crossfades and chained horizontal root alignment', () => {
    const walk = new AnimationClip('Walk', 1.0, [
      new VectorKeyframeTrack('pelvis.position', [0, 1.0], [0, 0.96, 0, 0, 0.96, 1.2]),
      new QuaternionKeyframeTrack('spine_01.quaternion', [0, 1.0], [0, 0, 0, 1, 0, 0, 0, 1]),
    ]);
    const qLean = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.35);
    const hammer = new AnimationClip('Hammer', 1.0, [
      new VectorKeyframeTrack('pelvis.position', [0, 1.0], [0, 0.94, 0, 0, 0.94, 0]),
      new QuaternionKeyframeTrack(
        'spine_01.quaternion',
        [0, 1.0],
        [qLean.x, qLean.y, qLean.z, qLean.w, qLean.x, qLean.y, qLean.z, qLean.w],
      ),
    ]);

    const stitched = stitchClipsSequence(
      new Map([
        ['Walk', walk],
        ['Hammer', hammer],
      ]),
      {
        schema: 'motion-sequence/1',
        name: 'Walk_To_Hammer',
        fps: 30,
        segments: [
          { clip: 'Walk', loops: 2, rootAlign: 'chain' },
          { clip: 'Hammer', loops: 1, blendSec: 0.2, rootAlign: 'chain' },
        ],
      },
    );

    // 2.0s walk + 1.0s hammer - 0.2s blend = 2.8s total
    expect(stitched.duration).toBeCloseTo(2.8, 3);
    const pTrack = stitched.tracks.find((t) => t.name === 'pelvis.position')!;
    // After 2 chained walks (1.2m each) + stationary hammer, final Z stays near 2.4m!
    expect(pTrack.values[pTrack.values.length - 1]).toBeCloseTo(2.4, 1);
  });
});

describe('hand continuity between actions', () => {
  it('requires a known hand and times on both sides of the overlap', () => {
    const valid = (handTransition: unknown) =>
      validateMotionSequenceSpec({
        schema: 'motion-sequence/1',
        name: 'carry',
        segments: [{ clip: 'walk' }, { clip: 'turn', handTransition }],
      }).ok;
    expect(valid({ R: { beforeSec: 0, afterSec: 0.2 } })).toBe(true);
    expect(valid({ L: { beforeSec: -1, afterSec: 0 } })).toBe(false);
    expect(valid({ right: { beforeSec: 0, afterSec: 0.2 } })).toBe(false);
    expect(valid({ L: { beforeSec: 0 } })).toBe(false);
  });
  const q = (angle: number) => new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), angle);
  const make = (clip: string, ...tracks: (VectorKeyframeTrack | QuaternionKeyframeTrack)[]) =>
    new AnimationClip(clip, 1, tracks);
  const rot = (joint: string, angle: number) =>
    new QuaternionKeyframeTrack(joint + '.quaternion', [0, 1], [...q(angle).toArray(), ...q(angle).toArray()]);
  const angleAt = (clip: AnimationClip, bone: string, t: number) => {
    const track = clip.tracks.find((c) => c.name === bone + '.quaternion')!;
    return new Quaternion()
      .fromArray(track.values, Math.round(t * 30) * 4)
      .normalize()
      .angleTo(q(0));
  };
  it('holds sparse channels across consecutive gaps and blends out toward the next owner', () => {
    const a = make(
      'take',
      rot('hand_r', 0.6),
      new VectorKeyframeTrack('hand_r.position', [0, 1], [0.12, 0.2, 0.3, 0.22, 0.2, 0.3]),
    );
    const b = make('walk', rot('hand_l', 1.5), rot('spine_01', 0.3));
    const c = make(
      'give',
      rot('hand_r', 1),
      new VectorKeyframeTrack('hand_r.position', [0, 1], [0.62, 0.2, 0.3, 0.72, 0.2, 0.3]),
    );
    const result = stitchClipsSequence(
      new Map([
        [a.name, a],
        [b.name, b],
        [c.name, c],
      ]),
      {
        name: 'exchange',
        schema: 'motion-sequence/1',
        fps: 30,
        segments: [{ clip: a.name }, { clip: b.name, blendSec: 0.2, loops: 2 }, { clip: c.name, blendSec: 0.2 }],
      },
    );
    for (const t of [0.9, 1, 1.3, 1.9, 2.6]) expect(angleAt(result, 'hand_r', t)).toBeCloseTo(0.6);
    expect(angleAt(result, 'hand_r', 2.7)).toBeCloseTo(0.8);
    expect(angleAt(result, 'hand_l', 0.1)).toBeCloseTo(1.5);
    const hand = result.tracks.find((tr) => tr.name === 'hand_r.position')!;
    expect(hand.values[60 * 3]).toBeCloseTo(0.22);
    expect(hand.values[81 * 3]).toBeCloseTo(0.425);
    expect(hand.values[27 * 3]).toBeCloseTo(0.21);
  });
  it('does not leak an adjacent track into a gap when neither overlapping clip keys the hand', () => {
    const a = make('carry', rot('upperarm_r', 0.9), rot('index_01_l', 0.56));
    const b = make('look', rot('upperarm_r', 0.88));
    const c = make('pause', rot('upperarm_r', 0.15));
    const clip = stitchClipsSequence(
      new Map([
        [a.name, a],
        [b.name, b],
        [c.name, c],
      ]),
      {
        schema: 'motion-sequence/1',
        name: 'carry while looking',
        segments: [{ clip: a.name }, { clip: b.name, blendSec: 0.2 }, { clip: c.name, blendSec: 0.2 }],
      },
    );
    expect(angleAt(clip, 'index_01_l', 1.7)).toBeCloseTo(0.56);
    expect(angleAt(clip, 'index_01_l', 2.5)).toBeCloseTo(0.56);
  });
  it('bridges keyed idle tails on one side and leaves every unselected track and the timeline intact', () => {
    const gesture = (name: string, values: number[]) =>
      new QuaternionKeyframeTrack(
        name + '.quaternion',
        [0, 0.25, 0.75, 1],
        values.flatMap((v) => q(v).toArray()),
      );
    const parts = ['hand_r', 'upperarm_r', 'index_01_r', 'index_01_l', 'spine_01', 'RightHandThumb1'];
    const from = make('leave', ...parts.map((n) => gesture(n, [0.6, 0.6, 0.6, 0])));
    const to = make('arrive', ...parts.map((n) => gesture(n, [0, 1, 1, 1])));
    const clips = new Map([
      [from.name, from],
      [to.name, to],
    ]);
    const render = (bridge: boolean, includeArm = false) =>
      stitchClipsSequence(clips, {
        schema: 'motion-sequence/1',
        name: 'test',
        fps: 30,
        segments: [
          { clip: from.name },
          {
            clip: to.name,
            blendSec: 0,
            handTransition: bridge ? { R: { beforeSec: 0.3, afterSec: 0.3, includeArm } } : undefined,
          },
        ],
      });
    const raw = render(false),
      smooth = render(true);
    expect(raw.duration).toBe(smooth.duration);
    expect(angleAt(raw, 'hand_r', 1)).toBeCloseTo(0);
    for (const name of ['hand_r', 'index_01_r', 'RightHandThumb1']) {
      expect(angleAt(smooth, name, 1)).toBeCloseTo(0.8, 2);
      expect(angleAt(smooth, name, 1.4)).toBeCloseTo(1);
    }
    for (const name of ['upperarm_r', 'index_01_l', 'spine_01'])
      expect(smooth.tracks.find((tr) => tr.name === name + '.quaternion')!.values).toEqual(
        raw.tracks.find((tr) => tr.name === name + '.quaternion')!.values,
      );
    expect(angleAt(render(true, true), 'upperarm_r', 1)).toBeCloseTo(0.8, 2);
  });
});
