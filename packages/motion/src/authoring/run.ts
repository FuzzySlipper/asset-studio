import { AnimationClip, type Bone, type KeyframeTrack, QuaternionKeyframeTrack, Vector3, VectorKeyframeTrack } from 'three';
import type { ControlRig } from './control-rig.js';
import { CollisionCollector, createCollisionChecker, type CollisionSummary } from './collision.js';
import { DIGIT_BONE_NAMES } from './fps-rig.js';
import {
  solveWeaponInCameraSpace,
  type SolveWeaponCameraSpaceOptions,
} from './fps.js';
import type { SolvedHandGripPose } from './grip-solver.js';
import {
  ClampCollector,
  compileMotion,
  evaluateMotionAt,
  evaluateWeaponIkAt,
  frameTimes,
  type ClampSummary,
  type MotionClipMarks,
  type MotionEventCue,
  type MotionSpec,
} from './spec.js';
import type { ControlValues } from './types.js';

export interface MotionRunOptions {
  /** Build an AnimationClip (default false: validate only). */
  bake?: boolean;
  /** Treat collisions as errors. */
  strict?: boolean;
  /** Include per-frame hand/foot/head positions (default true). */
  diagnostics?: boolean;
  /** Bones reported in diagnostics (defaults to hands, feet and head). */
  diagnosticBones?: Record<string, string>;
  /** Omit finger bone tracks from baked AnimationClip so engine-side grip shaping controls digits. */
  keepDigitsNeutral?: boolean;
  /** Optional FPS camera, weapon socket, aim frame, and target-GLB rig bridge for `weaponIk` layers. */
  weaponIk?: Omit<SolveWeaponCameraSpaceOptions, 'warmStart'>;
}

export interface WeaponIkSolveSummary {
  frames: number;
  maxPosErrorMm: number;
  maxRotErrorDeg: number;
  maxOffHandPosErrorMm?: number;
  worstTime: number;
}

export interface MotionDiagnosticsFrame {
  t: number;
  /** Model-space positions in metres, rounded to millimetres. */
  points: Record<string, [number, number, number]>;
}

export interface MotionReport {
  ok: boolean;
  id: string;
  name: string;
  rig: string;
  fps: number;
  duration: number;
  frames: number;
  errors: string[];
  warnings: string[];
  clamps: ClampSummary[];
  collisions: CollisionSummary[];
  marks?: MotionClipMarks;
  events?: MotionEventCue[];
  weaponIk?: WeaponIkSolveSummary;
  diagnostics?: MotionDiagnosticsFrame[];
}

export interface MotionRunResult {
  report: MotionReport;
  clip?: AnimationClip;
  /** Resolved control values per frame (after ranges and couplings). */
  frames?: Array<{ t: number; values: ControlValues }>;
}

const DEFAULT_DIAGNOSTIC_BONES: Record<string, string> = {
  head: 'head',
  hand_l: 'hand_l',
  hand_r: 'hand_r',
  foot_l: 'foot_l',
  foot_r: 'foot_r',
};

const r3 = (v: Vector3): [number, number, number] => [
  Math.round(v.x * 1000) / 1000,
  Math.round(v.y * 1000) / 1000,
  Math.round(v.z * 1000) / 1000,
];

/**
 * Validate (and optionally bake) a motion spec on a control rig. Every frame is resolved through
 * the rig's ranges and couplings, posed, and checked for body overlaps. The rig is reset afterwards.
 */
export function runMotion(spec: MotionSpec, rig: ControlRig, options: MotionRunOptions = {}): MotionRunResult {
  const compiled = compileMotion(spec, rig);
  const report: MotionReport = {
    ok: false,
    id: compiled.id,
    name: typeof spec?.name === 'string' ? spec.name : '',
    rig: rig.profile.id,
    fps: compiled.fps,
    duration: compiled.duration,
    frames: 0,
    errors: [...compiled.errors],
    warnings: [...compiled.warnings],
    clamps: [],
    collisions: [],
    marks: spec?.marks ? { ...spec.marks } : undefined,
    events: Array.isArray(spec?.events) ? spec.events.map((e) => ({ ...e })) : undefined,
  };
  if (report.errors.length) return { report };

  const times = frameTimes(compiled);
  report.frames = times.length;
  const clamps = new ClampCollector();
  const collisions = new CollisionCollector();
  const checker = createCollisionChecker(rig, rig.profile.collision);
  const wantDiag = options.diagnostics ?? true;
  const diagBones = options.diagnosticBones ?? DEFAULT_DIAGNOSTIC_BONES;
  const diagnostics: MotionDiagnosticsFrame[] = [];
  const resolvedFrames: Array<{ t: number; values: ControlValues }> = [];

  // Rest locals for the bake (so unchanged bones can be left out of the clip).
  rig.reset();
  const bones = rig.bones;
  const restQ = bones.map((b) => b.quaternion.clone());
  const restP = bones.map((b) => b.position.clone());
  const sampledQ: number[][] = bones.map(() => []);
  const sampledP: number[][] = bones.map(() => []);

  const keepDigitsNeutral = options.keepDigitsNeutral ?? spec.keepDigitsNeutral ?? false;
  const boneByName = new Map<string, Bone>(bones.map((b) => [b.name, b]));
  const applySpecHandGrips = (grips?: Partial<Record<'L' | 'R', SolvedHandGripPose>>) => {
    if (!grips || keepDigitsNeutral) return;
    for (const pose of Object.values(grips)) {
      if (!pose?.boneQuaternions) continue;
      for (const [bName, q] of Object.entries(pose.boneQuaternions)) {
        const b = boneByName.get(bName);
        if (b && Array.isArray(q) && q.length === 4) {
          b.quaternion.set(q[0], q[1], q[2], q[3]).normalize();
        }
      }
    }
  };

  let warmStart: ControlValues | undefined;
  let firstFrameIkControls: ControlValues | undefined;
  let ikFrames = 0;
  let maxIkPosMm = 0;
  let maxIkRotDeg = 0;
  let maxOffPosMm = 0;
  let hasOffIk = false;
  let worstIkTime = 0;

  for (let fi = 0; fi < times.length; fi++) {
    const t = times[fi];
    const raw = evaluateMotionAt(compiled, t);
    if (compiled.weaponIkChannels.length > 0) {
      if (compiled.spec.loop && fi === times.length - 1 && firstFrameIkControls) {
        Object.assign(raw, firstFrameIkControls);
        ikFrames++;
      } else {
        const wTargets = evaluateWeaponIkAt(compiled, t);
        let frameSolved = false;
        const solvedFrameControls: ControlValues = {};
        for (const side of ['R', 'L'] as const) {
          const wt = wTargets[side];
          if (!wt) continue;
          const solved = solveWeaponInCameraSpace(rig, wt, raw, {
            ...(options.weaponIk ?? {}),
            warmStart,
          });
          Object.assign(raw, solved.controls);
          Object.assign(solvedFrameControls, solved.controls);
          frameSolved = true;
          if (solved.posErrorMm > maxIkPosMm) {
            maxIkPosMm = solved.posErrorMm;
            worstIkTime = t;
          }
          if (solved.rotErrorDeg > maxIkRotDeg) {
            maxIkRotDeg = solved.rotErrorDeg;
            worstIkTime = t;
          }
          if (solved.offHandPosErrorMm !== undefined) {
            hasOffIk = true;
            if (solved.offHandPosErrorMm > maxOffPosMm) maxOffPosMm = solved.offHandPosErrorMm;
          }
        }
        if (frameSolved) {
          ikFrames++;
          if (fi === 0) firstFrameIkControls = solvedFrameControls;
        }
      }
    }
    const { values, clamps: frameClamps } = rig.apply(raw, raw);
    if (compiled.weaponIkChannels.length > 0) warmStart = values;
    applySpecHandGrips(spec.handGrips);
    clamps.add(t, frameClamps);
    collisions.add(t, checker.check());
    resolvedFrames.push({ t, values });
    if (wantDiag) {
      const points: Record<string, [number, number, number]> = {};
      for (const [label, bone] of Object.entries(diagBones)) points[label] = r3(rig.bonePosition(bone));
      diagnostics.push({ t, points });
    }
    if (options.bake) {
      bones.forEach((b, i) => {
        sampledQ[i].push(b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w);
        sampledP[i].push(b.position.x, b.position.y, b.position.z);
      });
    }
  }

  report.clamps = clamps.list();
  report.collisions = collisions.list();
  if (ikFrames > 0) {
    report.weaponIk = {
      frames: ikFrames,
      maxPosErrorMm: Math.round(maxIkPosMm * 10) / 10,
      maxRotErrorDeg: Math.round(maxIkRotDeg * 10) / 10,
      ...(hasOffIk ? { maxOffHandPosErrorMm: Math.round(maxOffPosMm * 10) / 10 } : {}),
      worstTime: Math.round(worstIkTime * 1000) / 1000,
    };
    if (maxIkPosMm > 25 || maxIkRotDeg > 10) {
      report.warnings.push(
        `weaponIk: anatomical limits prevented exact target reach (max pos err ${report.weaponIk.maxPosErrorMm}mm, rot err ${report.weaponIk.maxRotErrorDeg}° at t=${report.weaponIk.worstTime}s)`,
      );
    }
  }
  if (wantDiag) report.diagnostics = diagnostics;
  if (options.strict && report.collisions.length) {
    for (const c of report.collisions) {
      report.errors.push(`collision: ${c.a} enters ${c.b} at ${c.from.toFixed(2)}-${c.to.toFixed(2)}s (worst ${(c.worst.depth * 100).toFixed(1)} cm at ${c.worst.time.toFixed(2)}s)`);
    }
  }
  if (spec.loop && resolvedFrames.length > 1) {
    const first = resolvedFrames[0].values;
    const last = resolvedFrames[resolvedFrames.length - 1].values;
    const off = rig.controls
      .map((c) => ({ id: c.id, d: Math.abs(first[c.id] - last[c.id]), unit: c.unit }))
      .filter((x) => x.d > (x.unit === 'deg' ? 1 : x.unit === 'm' ? 0.005 : 0.02));
    if (off.length) {
      report.warnings.push(`loop: last frame differs from the first (${off.slice(0, 5).map((o) => `${o.id} by ${o.d.toFixed(2)}`).join(', ')})`);
    }
  }
  report.ok = report.errors.length === 0;

  let clip: AnimationClip | undefined;
  if (options.bake && report.ok) {
    const tracks: KeyframeTrack[] = [];
    bones.forEach((b, i) => {
      if (keepDigitsNeutral && DIGIT_BONE_NAMES.has(b.name)) return;
      const q = sampledQ[i];
      const p = sampledP[i];
      let qMoves = false;
      let pMoves = false;
      for (let f = 0; f < times.length && !(qMoves && pMoves); f++) {
        const rq = restQ[i];
        const dot = Math.abs(q[f * 4] * rq.x + q[f * 4 + 1] * rq.y + q[f * 4 + 2] * rq.z + q[f * 4 + 3] * rq.w);
        if (1 - dot > 1e-8) qMoves = true;
        const rp = restP[i];
        if (Math.abs(p[f * 3] - rp.x) + Math.abs(p[f * 3 + 1] - rp.y) + Math.abs(p[f * 3 + 2] - rp.z) > 1e-6) pMoves = true;
      }
      if (qMoves) tracks.push(new QuaternionKeyframeTrack(`${b.name}.quaternion`, times, q));
      if (pMoves) tracks.push(new VectorKeyframeTrack(`${b.name}.position`, times, p));
    });
    clip = new AnimationClip(report.name || report.id, compiled.duration, tracks);
  }
  rig.reset();
  return { report, clip, frames: resolvedFrames };
}
