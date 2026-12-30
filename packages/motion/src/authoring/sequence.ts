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
  NumberKeyframeTrack,
  Quaternion,
  QuaternionKeyframeTrack,
  Vector3,
  VectorKeyframeTrack,
} from 'three';
import { ensureQuaternionContinuity } from './mixamo-rig.js';
import type { MotionSequenceSegment, MotionSequenceSpec } from './foundry-schemas.js';
import { validateMotionSequenceSpec } from './foundry-schemas.js';
import { bakeHandIntents, type HandIntent, type HandIntentRig } from './hand-intent.js';

interface TrackInterpolant {
  boneName: string;
  prop: 'quaternion' | 'position';
  evaluate: (t: number) => ArrayLike<number>;
}

const ROOT_POS_BONE_RE = /^(?:pelvis|Hips|mixamorig:?Hips|Root)$/i;

function matchesHand(name: string, side: 'L' | 'R', arm: boolean) {
  const suffix = side.toLowerCase();
  if (name.endsWith('_' + suffix)) {
    if (/^(hand|palm|index|middle|ring|pinky|thumb)_/.test(name)) return true;
    return (
      arm && /^(upperarm|lowerarm|clavicle|h_(armtop|bicep|forearm|elbow|deltoid|deltfront|deltrear))_/.test(name)
    );
  }
  const local = name.replace(/^mixamorig:?/, '');
  const prefix = side === 'L' ? 'Left' : 'Right';
  if (!local.startsWith(prefix)) return false;
  const joint = local.slice(prefix.length);
  return joint.startsWith('Hand') || (arm && /^(Arm|ForeArm|Shoulder)$/.test(joint));
}

// Replace only a marked transition, using the two trusted endpoints
// and velocities immediately outside them. Bound tangents to prevent
// a fast outgoing gesture from overshooting the next grip.
function bridgeTrack(track: KeyframeTrack, a: number, b: number) {
  if (b - a < 2) return;
  const n = track.getValueSize(),
    values = track.values;
  const sample = (i: number) => Array.from(values.subarray(i * n, (i + 1) * n));
  const from = sample(a),
    to = sample(b);
  const prev = sample(Math.max(0, a - 1)),
    next = sample(Math.min(track.times.length - 1, b + 1));
  if (n === 4 && from.reduce((sum, v, k) => sum + v * to[k], 0) < 0) {
    for (let i = b * n; i < values.length; i++) values[i] *= -1;
    for (let k = 0; k < n; k++) {
      to[k] *= -1;
      next[k] *= -1;
    }
  }
  const chord = Math.hypot(...from.map((v, k) => v - to[k]));
  function tangent(left: number[], right: number[]) {
    const delta = left.map((v, k) => right[k] - v);
    const scale = Math.min(b - a, (1.5 * chord) / Math.max(1e-9, Math.hypot(...delta)));
    return delta.map((v) => v * scale);
  }
  const m0 = tangent(prev, from),
    m1 = tangent(to, next);
  const q = new Quaternion();
  for (let i = a + 1; i < b; i++) {
    const s = (i - a) / (b - a),
      u = 1 - s;
    for (let k = 0; k < n; k++) {
      values[i * n + k] = u * u * ((1 + 2 * s) * from[k] + s * m0[k]) + s * s * ((1 + 2 * u) * to[k] - u * m1[k]);
    }
    if (n === 4)
      q.fromArray(values, i * n)
        .normalize()
        .toArray(values, i * n);
  }
}

function buildClipInterpolants(clip: AnimationClip): {
  quats: Map<string, TrackInterpolant>;
  pos: Map<string, TrackInterpolant>;
  extras: Map<string, { evaluate: (t: number) => ArrayLike<number> }>;
} {
  const quats = new Map<string, TrackInterpolant>();
  const pos = new Map<string, TrackInterpolant>();
  const extras = new Map<string, { evaluate: (t: number) => ArrayLike<number> }>();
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
    } else if (prop === 'scale' || prop === 'morphTargetInfluences') {
      extras.set(tr.name, interp);
    }
  }
  return { quats, pos, extras };
}

/**
 * Repeats a single `AnimationClip` `cycles` times sequentially (e.g. `3` for blind loop-seam critique)
 * while preserving exact wrap boundary transitions (no artificial smoothing over the seam so real
 * velocity cliffs stay 100% visible!).
 */
export function repeatClipCycles(clip: AnimationClip, cycles: number, fps = 30): AnimationClip {
  const n = Math.max(1, Math.round(cycles));
  if (n <= 1 || clip.duration <= 1e-4) return clip.clone();
  return stitchClipsSequence(new Map([[clip.name, clip]]), {
    schema: 'motion-sequence/1',
    name: `${clip.name}_x${n}`,
    fps,
    segments: [{ clip: clip.name, loops: n, blendSec: 0, rootAlign: 'in_place' }],
  });
}

/**
 * Stitches a `MotionSequenceSpec` (`motion-sequence/1`) into one continuous `AnimationClip`
 * sampled at `fps` with crossfade blending and optional horizontal root XZ chaining.
 */
export function stitchClipsSequence(
  clipsByName: ReadonlyMap<string, AnimationClip>,
  spec: MotionSequenceSpec,
  rig?: HandIntentRig,
): AnimationClip {
  if (spec.segments.some((s) => s.handIntents?.length)) {
    const checked = validateMotionSequenceSpec(spec);
    // Silently ignoring these cues could drop an object in the middle of a gesture.
    if (!checked.ok) throw new Error(checked.errors.join(', '));
    if (!rig) throw new Error('Hand intents require the playback rig to solve wrist contacts');
  }
  const fps = spec.fps && spec.fps > 0 ? spec.fps : 30;
  const dt = 1 / fps;

  // Resolve clip lookup case-insensitively
  const lowerMap = new Map<string, AnimationClip>();
  for (const [k, v] of clipsByName.entries()) lowerMap.set(k.toLowerCase(), v);
  const findClip = (name: string): AnimationClip => {
    const exact = clipsByName.get(name) ?? lowerMap.get(name.toLowerCase());
    if (!exact) {
      throw new Error(
        `stitchClipsSequence: clip "${name}" not found (available: ${[...clipsByName.keys()].join(', ')})`,
      );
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
    handTransition?: MotionSequenceSegment['handTransition'];
    handIntents?: HandIntent[];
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
        handTransition: l === 0 && expanded.length > 0 ? seg.handTransition : undefined,
        handIntents: l === 0 ? seg.handIntents : undefined,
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

  // Each channel has its own author. If a segment omits it, follow the
  // last clip that actually keyed it and clamp at its end. For a missing
  // prefix, use the first authored sample. Never borrow another joint's
  // temporary value or introduce an identity pose during a gap.
  function channelOwners(bones: Set<string>, kind: 'pos' | 'quats' | 'extras') {
    const owners = new Map<string, ScheduledSegment[]>();
    for (const name of bones) {
      let source = schedule.find((s) => s.interps[kind].has(name))!;
      owners.set(
        name,
        schedule.map((s) => {
          if (s.interps[kind].has(name)) source = s;
          return source;
        }),
      );
    }
    return owners;
  }
  const quatOwners = channelOwners(allQuatBones, 'quats');
  const posOwners = channelOwners(allPosBones, 'pos');
  const extras = channelOwners(new Set(schedule.flatMap((s) => [...s.interps.extras.keys()])), 'extras');
  const extraBuffers = new Map<string, number[]>();
  for (const name of extras.keys()) extraBuffers.set(name, []);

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
    const prevSeg =
      curIdx > 0 && t < schedule[curIdx - 1].tEnd && curSeg.blendSec > 1e-5 ? schedule[curIdx - 1] : null;
    const alpha = prevSeg ? Math.max(0, Math.min(1, (t - curSeg.tStart) / curSeg.blendSec)) : 1;
    // Smoothstep ease on crossfade alpha
    const smoothAlpha = alpha * alpha * (3 - 2 * alpha);

    // Keep expressions, object scale and animated liquid surfaces on the
    // same clock as the hands. These can have multiple weights per key.
    for (const [name, owners] of extras) {
      const sample = (s: ScheduledSegment) =>
        s.interps.extras.get(name)!.evaluate(Math.max(s.startSrc, Math.min(s.endSrc, s.startSrc + t - s.tStart)));
      const incoming = Array.from(sample(owners[curIdx]));
      const outgoing = prevSeg && owners[curIdx - 1] !== owners[curIdx] ? sample(owners[curIdx - 1]) : incoming;
      const buffer = extraBuffers.get(name)!;
      incoming.forEach((v, i) => buffer.push(outgoing[i] + (v - outgoing[i]) * smoothAlpha));
    }

    for (const bone of allQuatBones) {
      const buf = quatBuffers.get(bone)!;
      const owners = quatOwners.get(bone)!;
      evalSegmentQuat(owners[curIdx], bone, t, qB);
      if (prevSeg && owners[curIdx - 1] !== owners[curIdx]) {
        evalSegmentQuat(owners[curIdx - 1], bone, t, qA);
        qB.copy(qA.slerp(qB, smoothAlpha)).normalize();
      }
      buf[f * 4] = qB.x;
      buf[f * 4 + 1] = qB.y;
      buf[f * 4 + 2] = qB.z;
      buf[f * 4 + 3] = qB.w;
    }

    for (const bone of allPosBones) {
      const buf = posBuffers.get(bone)!;
      const owners = posOwners.get(bone)!;
      evalSegmentPos(owners[curIdx], bone, t, pB);
      if (prevSeg && owners[curIdx - 1] !== owners[curIdx]) {
        evalSegmentPos(owners[curIdx - 1], bone, t, pA);
        pB.lerpVectors(pA, pB, smoothAlpha);
      }
      buf[f * 3] = pB.x;
      buf[f * 3 + 1] = pB.y;
      buf[f * 3 + 2] = pB.z;
    }
  }

  const outTracks: KeyframeTrack[] = [];
  for (const [name, values] of extraBuffers) {
    const Track = name.endsWith('.scale') ? VectorKeyframeTrack : NumberKeyframeTrack;
    outTracks.push(new Track(name, times, values));
  }
  for (const [b, vals] of posBuffers.entries()) {
    outTracks.push(new VectorKeyframeTrack(`${b}.position`, times, vals));
  }
  for (const [b, vals] of quatBuffers.entries()) {
    outTracks.push(new QuaternionKeyframeTrack(`${b}.quaternion`, times, vals));
  }

  const result = ensureQuaternionContinuity(new AnimationClip(spec.name, totalDur, outTracks));
  for (const [i, current] of schedule.entries()) {
    if (!i || !current.handTransition) continue;
    const previous = schedule[i - 1];
    for (const side of ['L', 'R'] as const) {
      const span = current.handTransition[side];
      if (!span) continue;
      const begin = Math.max(previous.tStart, current.tStart - span.beforeSec);
      const end = Math.min(current.tEnd, previous.tEnd + span.afterSec);
      const scale = (frameCount - 1) / totalDur;
      const first = Math.max(0, Math.floor(begin * scale + 1e-6));
      const last = Math.min(frameCount - 1, Math.ceil(end * scale - 1e-6));
      for (const track of result.tracks) {
        if (matchesHand(track.name.split('.')[0], side, !!span.includeArm)) bridgeTrack(track, first, last);
      }
    }
  }
  const cues: HandIntent[] = [];
  for (const seg of schedule)
    for (const cue of seg.handIntents ?? []) {
      // A cue past the trimmed interval would affect an unrelated action.
      if (cue.timeSec > seg.dur + 1e-5) throw new Error('Hand intent outside trimmed clip ' + seg.clip.name);
      cues.push({ ...cue, timeSec: seg.tStart + Math.min(cue.timeSec, seg.dur) });
    }
  return cues.length ? bakeHandIntents(result, cues, rig!, fps) : result;
}
