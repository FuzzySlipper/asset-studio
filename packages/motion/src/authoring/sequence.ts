/**
 * Stitches one or more `AnimationClip`s into a single continuous playback clip (`motion-sequence/1`
 * or N-cycle loop expansion) with crossfade blending and optional root XZ+yaw chaining.
 *
 * Used by `studio motion preview --video --sequence` / `--loop-cycles` and `studio motion critique --video`
 * so agents and blind video critics inspect actual multi-clip village behavior chains and loop seams.
 */
import {
  AnimationClip,
  type KeyframeTrack,
  Quaternion,
  QuaternionKeyframeTrack,
  Vector3,
  VectorKeyframeTrack,
} from 'three';
import { ensureQuaternionContinuity } from './mixamo-rig.js';
import type { MotionSequenceSpec } from './foundry-schemas.js';

interface TrackInterpolant {
  boneName: string;
  prop: 'quaternion' | 'position';
  evaluate: (t: number) => ArrayLike<number>;
}

const ROOT_POS_BONE_RE = /^(?:pelvis|Hips|mixamorig:?Hips|Root)$/i;

function buildClipInterpolants(clip: AnimationClip): {
  quats: Map<string, TrackInterpolant>;
  pos: Map<string, TrackInterpolant>;
} {
  const quats = new Map<string, TrackInterpolant>();
  const pos = new Map<string, TrackInterpolant>();
  for (const tr of clip.tracks) {
    const dot = tr.name.lastIndexOf('.');
    if (dot <= 0) continue;
    const boneName = tr.name.slice(0, dot);
    const prop = tr.name.slice(dot + 1);
    const interp = (
      tr as unknown as { createInterpolant: () => { evaluate: (t: number) => ArrayLike<number> } }
    ).createInterpolant();
    if (prop === 'quaternion') {
      quats.set(boneName, { boneName, prop: 'quaternion', evaluate: (t) => interp.evaluate(t) });
    } else if (prop === 'position') {
      pos.set(boneName, { boneName, prop: 'position', evaluate: (t) => interp.evaluate(t) });
    }
  }
  return { quats, pos };
}

/**
 * Repeats a single `AnimationClip` `cycles` times sequentially (e.g. `3` for blind loop-seam critique)
 * while preserving exact wrap boundary transitions (no artificial smoothing over the seam so real
 * velocity cliffs stay 100% visible!).
 */
export function repeatClipCycles(clip: AnimationClip, cycles: number, fps = 30): AnimationClip {
  const n = Math.max(1, Math.round(cycles));
  if (n <= 1 || clip.duration <= 1e-4) return clip.clone();
  return stitchClipsSequence(
    new Map([[clip.name, clip]]),
    {
      schema: 'motion-sequence/1',
      name: `${clip.name}_x${n}`,
      fps,
      segments: [{ clip: clip.name, loops: n, blendSec: 0, rootAlign: 'in_place' }],
    },
  );
}

/**
 * Stitches a `MotionSequenceSpec` (`motion-sequence/1`) into one continuous `AnimationClip`
 * sampled at `fps` with crossfade blending and optional horizontal root XZ chaining.
 */
export function stitchClipsSequence(
  clipsByName: ReadonlyMap<string, AnimationClip>,
  spec: MotionSequenceSpec,
): AnimationClip {
  const fps = spec.fps && spec.fps > 0 ? spec.fps : 30;
  const dt = 1 / fps;

  // Resolve clip lookup case-insensitively
  const lowerMap = new Map<string, AnimationClip>();
  for (const [k, v] of clipsByName.entries()) lowerMap.set(k.toLowerCase(), v);
  const findClip = (name: string): AnimationClip => {
    const exact = clipsByName.get(name) ?? lowerMap.get(name.toLowerCase());
    if (!exact) {
      throw new Error(`stitchClipsSequence: clip "${name}" not found (available: ${[...clipsByName.keys()].join(', ')})`);
    }
    return exact;
  };

  interface ExpandedSegment {
    clip: AnimationClip;
    interps: ReturnType<typeof buildClipInterpolants>;
    startSrc: number;
    endSrc: number;
    dur: number;
    blendSec: number;
    rootAlign: 'chain' | 'in_place';
    yawRad: number;
  }

  const expanded: ExpandedSegment[] = [];
  for (const seg of spec.segments) {
    const clip = findClip(seg.clip);
    const interps = buildClipInterpolants(clip);
    const startSrc = Math.max(0, seg.startSec ?? 0);
    const endSrc = Math.min(clip.duration, seg.endSec ?? clip.duration);
    const dur = Math.max(dt, endSrc - startSrc);
    const loops = Math.max(1, Math.round(seg.loops ?? 1));
    const yawRad = ((seg.yawOffsetDeg ?? 0) * Math.PI) / 180;
    for (let l = 0; l < loops; l++) {
      expanded.push({
        clip,
        interps,
        startSrc,
        endSrc,
        dur,
        // Never hide internal loop seams with crossfades; apply blendSec only when entering a new segment
        blendSec: l === 0 && expanded.length > 0 ? Math.max(0, Math.min(dur * 0.45, seg.blendSec ?? 0.18)) : 0,
        rootAlign: seg.rootAlign ?? 'in_place',
        yawRad,
      });
    }
  }

  if (expanded.length === 0) {
    return new AnimationClip(spec.name, 0, []);
  }

  // Collect union of all bone track names across segments
  const allQuatBones = new Set<string>();
  const allPosBones = new Set<string>();
  for (const seg of expanded) {
    for (const k of seg.interps.quats.keys()) allQuatBones.add(k);
    for (const k of seg.interps.pos.keys()) allPosBones.add(k);
  }

  // Compute timeline schedule (each segment starts at prevEnd - blendSec)
  interface ScheduledSegment extends ExpandedSegment {
    tStart: number;
    tEnd: number;
    rootOffsetXZ: [number, number];
  }

  const schedule: ScheduledSegment[] = [];
  let cursor = 0;
  let accumX = 0;
  let accumZ = 0;
  const rootPosName = [...allPosBones].find((b) => ROOT_POS_BONE_RE.test(b));

  for (const seg of expanded) {
    const tStart = Math.max(0, cursor - seg.blendSec);
    const tEnd = tStart + seg.dur;
    let offX = 0;
    let offZ = 0;
    if (seg.rootAlign === 'chain' && rootPosName) {
      const pInterp = seg.interps.pos.get(rootPosName);
      if (pInterp) {
        const p0 = pInterp.evaluate(seg.startSrc);
        const p0x = p0[0];
        const p0z = p0[2];
        const p1 = pInterp.evaluate(seg.endSrc);
        const p1x = p1[0];
        const p1z = p1[2];
        offX = accumX - p0x;
        offZ = accumZ - p0z;
        accumX = offX + p1x;
        accumZ = offZ + p1z;
      }
    }
    schedule.push({ ...seg, tStart, tEnd, rootOffsetXZ: [offX, offZ] });
    cursor = tEnd;
  }

  const totalDur = cursor;
  const frameCount = Math.max(2, Math.round(totalDur * fps) + 1);
  const times = Array.from({ length: frameCount }, (_, i) => (i / (frameCount - 1)) * totalDur);

  const quatBuffers = new Map<string, number[]>();
  const posBuffers = new Map<string, number[]>();
  for (const b of allQuatBones) quatBuffers.set(b, new Array<number>(frameCount * 4));
  for (const b of allPosBones) posBuffers.set(b, new Array<number>(frameCount * 3));

  const qA = new Quaternion();
  const qB = new Quaternion();
  const qYaw = new Quaternion();
  const pA = new Vector3();
  const pB = new Vector3();
  const yAxis = new Vector3(0, 1, 0);

  const evalSegmentQuat = (seg: ScheduledSegment, bone: string, tGlobal: number, out: Quaternion): boolean => {
    const interp = seg.interps.quats.get(bone);
    if (!interp) return false;
    const tLocal = Math.max(seg.startSrc, Math.min(seg.endSrc, seg.startSrc + (tGlobal - seg.tStart)));
    const v = interp.evaluate(tLocal);
    out.set(v[0], v[1], v[2], v[3]).normalize();
    if (seg.yawRad !== 0 && ROOT_POS_BONE_RE.test(bone)) {
      qYaw.setFromAxisAngle(yAxis, seg.yawRad);
      out.premultiply(qYaw).normalize();
    }
    return true;
  };

  const evalSegmentPos = (seg: ScheduledSegment, bone: string, tGlobal: number, out: Vector3): boolean => {
    const interp = seg.interps.pos.get(bone);
    if (!interp) return false;
    const tLocal = Math.max(seg.startSrc, Math.min(seg.endSrc, seg.startSrc + (tGlobal - seg.tStart)));
    const v = interp.evaluate(tLocal);
    out.set(v[0], v[1], v[2]);
    if (seg.rootAlign === 'chain' && bone === rootPosName) {
      out.x += seg.rootOffsetXZ[0];
      out.z += seg.rootOffsetXZ[1];
    }
    return true;
  };

  for (let f = 0; f < frameCount; f++) {
    const t = times[f];
    // Find latest active segment covering `t`, and previous overlapping segment if in crossfade window
    let curIdx = schedule.length - 1;
    for (let i = schedule.length - 1; i >= 0; i--) {
      if (t >= schedule[i].tStart - 1e-6) {
        curIdx = i;
        break;
      }
    }
    const curSeg = schedule[curIdx];
    const prevSeg = curIdx > 0 && t < schedule[curIdx - 1].tEnd && curSeg.blendSec > 1e-5 ? schedule[curIdx - 1] : null;
    const alpha = prevSeg ? Math.max(0, Math.min(1, (t - curSeg.tStart) / curSeg.blendSec)) : 1;
    // Smoothstep ease on crossfade alpha
    const smoothAlpha = alpha * alpha * (3 - 2 * alpha);

    for (const bone of allQuatBones) {
      const buf = quatBuffers.get(bone)!;
      const hasCur = evalSegmentQuat(curSeg, bone, t, qB);
      if (prevSeg && smoothAlpha < 0.9999) {
        const hasPrev = evalSegmentQuat(prevSeg, bone, t, qA);
        if (hasPrev && hasCur) {
          qA.slerp(qB, smoothAlpha).normalize();
          qB.copy(qA);
        } else if (hasPrev && !hasCur) {
          qB.copy(qA);
        }
      } else if (!hasCur) {
        qB.identity();
      }
      buf[f * 4] = qB.x;
      buf[f * 4 + 1] = qB.y;
      buf[f * 4 + 2] = qB.z;
      buf[f * 4 + 3] = qB.w;
    }

    for (const bone of allPosBones) {
      const buf = posBuffers.get(bone)!;
      const hasCur = evalSegmentPos(curSeg, bone, t, pB);
      if (prevSeg && smoothAlpha < 0.9999) {
        const hasPrev = evalSegmentPos(prevSeg, bone, t, pA);
        if (hasPrev && hasCur) {
          pB.lerpVectors(pA, pB, smoothAlpha);
        } else if (hasPrev && !hasCur) {
          pB.copy(pA);
        }
      } else if (!hasCur) {
        pB.set(0, 0, 0);
      }
      buf[f * 3] = pB.x;
      buf[f * 3 + 1] = pB.y;
      buf[f * 3 + 2] = pB.z;
    }
  }

  const outTracks: KeyframeTrack[] = [];
  for (const [b, vals] of posBuffers.entries()) {
    outTracks.push(new VectorKeyframeTrack(`${b}.position`, times, vals));
  }
  for (const [b, vals] of quatBuffers.entries()) {
    outTracks.push(new QuaternionKeyframeTrack(`${b}.quaternion`, times, vals));
  }

  return ensureQuaternionContinuity(new AnimationClip(spec.name, totalDur, outTracks));
}
