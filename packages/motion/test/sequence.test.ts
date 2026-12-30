import { describe, expect, it } from 'vitest';
import { AnimationClip, Quaternion, QuaternionKeyframeTrack, Vector3, VectorKeyframeTrack } from 'three';
import { repeatClipCycles, stitchClipsSequence } from '../src/authoring/index.js';

describe('Step 1D sequence stitching & loop cycle repetition', () => {
  it('repeats a clip N times sequentially without hiding seam discontinuities', () => {
    const q0 = new Quaternion();
    const q1 = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.4);
    const clip = new AnimationClip('Walk', 1.0, [
      new QuaternionKeyframeTrack('thigh_l.quaternion', [0, 0.5, 1.0], [
        q0.x, q0.y, q0.z, q0.w,
        q1.x, q1.y, q1.z, q1.w,
        q0.x, q0.y, q0.z, q0.w,
      ]),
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
      new QuaternionKeyframeTrack('spine_01.quaternion', [0, 1.0], [
        qLean.x, qLean.y, qLean.z, qLean.w,
        qLean.x, qLean.y, qLean.z, qLean.w,
      ]),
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
