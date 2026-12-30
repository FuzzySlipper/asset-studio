/**
 * Non-destructive additive `motion-spec/1` layering & upper-body masking on top of any
 * generated/captured base clip (Kimodo, MotionBricks, SMPL-X, Mixamo, BVH), plus extended
 * `motion-marks/1` builder sharing the same `[0, duration]` clock.
 */
import {
  AnimationClip,
  Bone,
  type KeyframeTrack,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  Vector3,
  VectorKeyframeTrack,
} from 'three';
import { createControlRig } from './control-rig.js';
import { ensureQuaternionContinuity } from './mixamo-rig.js';
import { PARAHUMAN_MPFB_123_V1 } from './profiles/parahuman-mpfb-123-v1.js';
import { compileMotion, evaluateMotionAt, type MotionSpec } from './spec.js';
import type {
  FootContactInterval,
  MotionChoreoSpec,
  MotionMarksClipEntry,
  StageDriftReport,
  StationSpec,
} from './foundry-schemas.js';
import type { HumanoidClipAuditMetrics } from './humanoid-audit.js';

/** Canonical upper-body bones (`spine_01` and everything above, for Dialogue Kit & carry overlays). */
export const UPPER_BODY_BONE_RE =
  /^(?:spine_0[1-4]|neck_0[1-2]|head|eye_[lr]|clavicle_[lr]|upperarm_[lr]|lowerarm_[lr]|hand_[lr]|(?:upperarm|lowerarm)_twist_0[1-2]_[lr]|(?:thumb|index|middle|ring|pinky)_0[1-3]_[lr]|mixamorig:?Spine[12]?|mixamorig:?Neck|mixamorig:?Head|mixamorig:?(?:Left|Right)(?:Shoulder|Arm|ForeArm|Hand).*)$/i;

/**
 * Masks an `AnimationClip` to upper-body tracks (`spine_01` up) so dialogue gestures, nods,
 * drinking, or lantern-holding clips layer cleanly on top of standing, sitting, or walking bases.
 */
export function maskClipToUpperBody(
  clip: AnimationClip,
  options: { includePelvis?: boolean; extraBones?: ReadonlySet<string>; name?: string } = {},
): AnimationClip {
  const tracks = clip.tracks.filter((tr) => {
    const dot = tr.name.lastIndexOf('.');
    const boneName = dot > 0 ? tr.name.slice(0, dot) : tr.name;
    if (options.extraBones?.has(boneName)) return true;
    if (options.includePelvis && /^(?:pelvis|mixamorig:?Hips)$/i.test(boneName)) return true;
    return UPPER_BODY_BONE_RE.test(boneName);
  });
  return new AnimationClip(options.name ?? clip.name, clip.duration, tracks);
}

export interface AdditiveLayerOptions {
  /** Sampling FPS for composing deltas onto `baseClip` (default 30). */
  fps?: number;
  /** Restrict additive deltas to upper-body bones only (`spine_01` up). */
  upperBodyOnly?: boolean;
  /** Optional scalar blend weight in `[0, 1]` (default 1.0). */
  weight?: number;
  /** Optional output clip name (defaults to `baseClip.name`). */
  clipName?: string;
}

/**
 * Composes a `motion-spec/1` spec as **non-destructive bone-local deltas** on top of any base
 * `AnimationClip`, preserving the base clip's exact sampled performance and root path.
 *
 * For each bone `b` and timestamp `t`:
 *   `deltaQ(b, t) = inv(q_stance(b)) * q_spec(b, t)`
 *   `q_out(b, t)  = q_base(b, t) * slerp(I, deltaQ(b, t), weight)`
 */
export function applyAdditiveMotionSpec(
  baseClip: AnimationClip,
  targetSkeleton: Skeleton,
  additiveSpec: MotionSpec,
  options: AdditiveLayerOptions = {},
): AnimationClip {
  const fps = options.fps && options.fps > 0 ? options.fps : additiveSpec.fps ?? 30;
  const weight = Math.max(0, Math.min(1, options.weight ?? 1));
  const duration = Math.max(baseClip.duration, 0);
  const frameCount = duration > 1e-4 ? Math.max(2, Math.round(duration * fps) + 1) : 1;
  const times = Array.from({ length: frameCount }, (_, i) => (frameCount > 1 ? (i / (frameCount - 1)) * duration : 0));

  // Snapshot skeleton rest pose so we restore cleanly. If the target GLB omitted the MPFB `Root`
  // bone above `pelvis`, attach a temporary `Root` bone to a working Skeleton view so `createControlRig`
  // works identically on full MPFB2 rigs and `pelvis`-rooted Game GLBs.
  const restSnap = new Map<Bone, { p: Vector3; q: Quaternion }>();
  for (const b of targetSkeleton.bones) {
    restSnap.set(b, { p: b.position.clone(), q: b.quaternion.clone() });
  }
  const hasRootBone = targetSkeleton.bones.some((b) => b.name === 'Root');
  let rigSkeleton = targetSkeleton;
  let syntheticRoot: Bone | undefined;
  let pelvisBone: Bone | undefined;
  let prevPelvisParent: Bone['parent'] = null;
  if (!hasRootBone) {
    pelvisBone = targetSkeleton.bones.find((b) => b.name === 'pelvis');
    syntheticRoot = new Bone();
    syntheticRoot.name = 'Root';
    if (pelvisBone) {
      prevPelvisParent = pelvisBone.parent;
      if (prevPelvisParent) prevPelvisParent.add(syntheticRoot);
      syntheticRoot.add(pelvisBone);
      syntheticRoot.updateMatrixWorld(true);
    }
    rigSkeleton = new Skeleton([syntheticRoot, ...targetSkeleton.bones]);
  }
  const restore = () => {
    if (syntheticRoot && pelvisBone) {
      if (prevPelvisParent) {
        prevPelvisParent.add(pelvisBone);
        prevPelvisParent.remove(syntheticRoot);
      } else {
        syntheticRoot.remove(pelvisBone);
      }
    }
    for (const [b, st] of restSnap.entries()) {
      b.position.copy(st.p);
      b.quaternion.copy(st.q);
    }
  };

  // Build ControlRig on the target MPFB skeleton to evaluate stance baseline and additive pose
  const rig = createControlRig(PARAHUMAN_MPFB_123_V1, rigSkeleton);
  const compiled = compileMotion(additiveSpec, rig);

  // Measure stance bone poses
  rig.apply(compiled.base);
  const stanceQ = new Map<string, Quaternion>();
  const stanceP = new Map<string, Vector3>();
  for (const b of targetSkeleton.bones) {
    stanceQ.set(b.name, b.quaternion.clone().normalize());
    stanceP.set(b.name, b.position.clone());
  }

  // Build fast interpolants for baseClip tracks
  const baseQInterp = new Map<string, { evaluate: (t: number) => ArrayLike<number> }>();
  const basePInterp = new Map<string, { evaluate: (t: number) => ArrayLike<number> }>();
  for (const tr of baseClip.tracks) {
    const dot = tr.name.lastIndexOf('.');
    if (dot <= 0) continue;
    const bName = tr.name.slice(0, dot);
    const prop = tr.name.slice(dot + 1);
    const interp = (tr as unknown as { createInterpolant: () => { evaluate: (t: number) => ArrayLike<number> } }).createInterpolant();
    if (prop === 'quaternion') baseQInterp.set(bName, interp);
    else if (prop === 'position') basePInterp.set(bName, interp);
  }

  // Evaluate additive spec at every sample time and find which bones actually deviate from stance
  const specDur = Math.max(additiveSpec.duration, 1e-4);
  const perBoneDeltaQ = new Map<string, Quaternion[]>();
  const perBoneDeltaP = new Map<string, Vector3[]>();
  const activeQ = new Set<string>();
  const activeP = new Set<string>();

  for (const b of targetSkeleton.bones) {
    perBoneDeltaQ.set(b.name, []);
    perBoneDeltaP.set(b.name, []);
  }

  const tmpDq = new Quaternion();
  const tmpDp = new Vector3();
  const idQ = new Quaternion();

  for (let f = 0; f < frameCount; f++) {
    const tSpec = Math.min(specDur, times[f]);
    const evalVals = evaluateMotionAt(compiled, tSpec);
    rig.apply(evalVals);

    for (const b of targetSkeleton.bones) {
      if (options.upperBodyOnly && !UPPER_BODY_BONE_RE.test(b.name)) {
        perBoneDeltaQ.get(b.name)!.push(new Quaternion());
        perBoneDeltaP.get(b.name)!.push(new Vector3());
        continue;
      }
      const sq = stanceQ.get(b.name)!;
      tmpDq.copy(sq).invert().multiply(b.quaternion).normalize();
      if (weight < 1) tmpDq.slerp(idQ, 1 - weight).normalize();
      if (Math.abs(tmpDq.w) < 0.99999) activeQ.add(b.name);
      perBoneDeltaQ.get(b.name)!.push(tmpDq.clone());

      const sp = stanceP.get(b.name)!;
      tmpDp.copy(b.position).sub(sp).multiplyScalar(weight);
      if (tmpDp.lengthSq() > 1e-10) activeP.add(b.name);
      perBoneDeltaP.get(b.name)!.push(tmpDp.clone());
    }
  }

  restore();

  // Compose output tracks: keep untouched base tracks verbatim, multiply active additive deltas!
  const outTracks: KeyframeTrack[] = [];
  const emittedQ = new Set<string>();
  const emittedP = new Set<string>();
  const boneByName = new Map(targetSkeleton.bones.map((b) => [b.name, b]));

  for (const tr of baseClip.tracks) {
    const dot = tr.name.lastIndexOf('.');
    if (dot <= 0) {
      outTracks.push(tr.clone());
      continue;
    }
    const bName = tr.name.slice(0, dot);
    const prop = tr.name.slice(dot + 1);
    if (prop === 'quaternion' && activeQ.has(bName)) {
      emittedQ.add(bName);
      const interp = baseQInterp.get(bName)!;
      const deltas = perBoneDeltaQ.get(bName)!;
      const vals = new Array<number>(frameCount * 4);
      const qOut = new Quaternion();
      for (let f = 0; f < frameCount; f++) {
        const bq = interp.evaluate(times[f]);
        qOut.set(bq[0], bq[1], bq[2], bq[3]).normalize().multiply(deltas[f]).normalize();
        vals[f * 4] = qOut.x;
        vals[f * 4 + 1] = qOut.y;
        vals[f * 4 + 2] = qOut.z;
        vals[f * 4 + 3] = qOut.w;
      }
      outTracks.push(new QuaternionKeyframeTrack(`${bName}.quaternion`, times, vals));
    } else if (prop === 'position' && activeP.has(bName)) {
      emittedP.add(bName);
      const interp = basePInterp.get(bName)!;
      const deltas = perBoneDeltaP.get(bName)!;
      const vals = new Array<number>(frameCount * 3);
      for (let f = 0; f < frameCount; f++) {
        const bp = interp.evaluate(times[f]);
        vals[f * 3] = bp[0] + deltas[f].x;
        vals[f * 3 + 1] = bp[1] + deltas[f].y;
        vals[f * 3 + 2] = bp[2] + deltas[f].z;
      }
      outTracks.push(new VectorKeyframeTrack(`${bName}.position`, times, vals));
    } else {
      outTracks.push(tr.clone());
    }
  }

  // Add additive tracks for bones that were not keyed in baseClip
  for (const bName of activeQ) {
    if (emittedQ.has(bName)) continue;
    const restB = boneByName.get(bName);
    if (!restB) continue;
    const restQ = restSnap.get(restB)!.q;
    const deltas = perBoneDeltaQ.get(bName)!;
    const vals = new Array<number>(frameCount * 4);
    const qOut = new Quaternion();
    for (let f = 0; f < frameCount; f++) {
      qOut.copy(restQ).multiply(deltas[f]).normalize();
      vals[f * 4] = qOut.x;
      vals[f * 4 + 1] = qOut.y;
      vals[f * 4 + 2] = qOut.z;
      vals[f * 4 + 3] = qOut.w;
    }
    outTracks.push(new QuaternionKeyframeTrack(`${bName}.quaternion`, times, vals));
  }
  for (const bName of activeP) {
    if (emittedP.has(bName)) continue;
    const restB = boneByName.get(bName);
    if (!restB) continue;
    const restP = restSnap.get(restB)!.p;
    const deltas = perBoneDeltaP.get(bName)!;
    const vals = new Array<number>(frameCount * 3);
    for (let f = 0; f < frameCount; f++) {
      vals[f * 3] = restP.x + deltas[f].x;
      vals[f * 3 + 1] = restP.y + deltas[f].y;
      vals[f * 3 + 2] = restP.z + deltas[f].z;
    }
    outTracks.push(new VectorKeyframeTrack(`${bName}.position`, times, vals));
  }

  return ensureQuaternionContinuity(
    new AnimationClip(options.clipName ?? baseClip.name, duration, outTracks),
  );
}

/**
 * Builds an extended `motion-marks/1` clip entry on the same `[0, duration]` clock from
 * humanoid audit metrics, optional choreography/station metadata, SOMA contacts, and drift report.
 */
export function buildExtendedMotionMarksEntry(opts: {
  id: string;
  name: string;
  duration: number;
  choreo?: MotionChoreoSpec;
  station?: StationSpec;
  humanoidAudit?: HumanoidClipAuditMetrics;
  streamFootContacts?: { left: FootContactInterval[]; right: FootContactInterval[] };
  driftAttribution?: StageDriftReport;
  mask?: 'full' | 'upper_body';
}): MotionMarksClipEntry {
  const { id, name, duration, choreo, station, humanoidAudit, streamFootContacts, driftAttribution } = opts;
  const footContacts =
    streamFootContacts && (streamFootContacts.left.length > 0 || streamFootContacts.right.length > 0)
      ? streamFootContacts
      : humanoidAudit?.foot.footContacts;

  const interruptPhases = choreo?.interruptPhases ?? station?.interruptPhases;
  const interruptWindows = interruptPhases?.map((ip) => ({
    phase: ip.phase,
    startSec: Math.round(ip.startNorm * duration * 1000) / 1000,
    endSec: Math.round(ip.endNorm * duration * 1000) / 1000,
    policy: ip.policy,
    allowHeadLookAt: ip.allowHeadLookAt,
    occupiedHands: ip.occupiedHands,
  }));

  const ikTargets: Record<string, [number, number, number]> = {};
  if (station?.objectLocalContacts) {
    for (const c of station.objectLocalContacts) {
      ikTargets[c.id] = [...c.position];
    }
  }

  return {
    id,
    name,
    duration: Math.round(duration * 1000) / 1000,
    marks: choreo?.marks ?? {},
    events: choreo?.events ?? [],
    ...(choreo?.hubIn || station?.hubIn ? { hubIn: choreo?.hubIn ?? station?.hubIn } : {}),
    ...(choreo?.hubOut || station?.hubOut ? { hubOut: choreo?.hubOut ?? station?.hubOut } : {}),
    ...(opts.mask || choreo?.mask ? { mask: opts.mask ?? choreo?.mask } : {}),
    ...(station?.id || choreo?.stationId ? { stationId: station?.id ?? choreo?.stationId } : {}),
    ...(station
      ? {
          stationAnchors: {
            standOrigin: [...station.standOrigin],
            ...(station.workSurface ? { workSurface: [...station.workSurface.center] } : {}),
            ...(Object.keys(ikTargets).length > 0 ? { ikTargets } : {}),
          },
        }
      : {}),
    ...(interruptWindows && interruptWindows.length > 0 ? { interruptWindows } : {}),
    ...(footContacts ? { footContacts } : {}),
    ...(humanoidAudit?.rootMotion ? { rootMotion: humanoidAudit.rootMotion } : {}),
    ...(driftAttribution ? { driftAttribution } : {}),
  };
}
