/**
 * Extract an editable `motion-spec/1` from an existing AnimationClip on a control rig, and compare
 * any authored `motion-spec/1` against a reference AnimationClip (end-effector error in mm + per-control
 * diffs so agents and humans can iteratively match an existing animation).
 */
import { AnimationMixer, Vector3, type AnimationClip, type Object3D } from 'three';
import { runMotion, type MotionReport } from './run.js';
import { compileMotion, evaluateMotionAt, MOTION_SPEC_SCHEMA, slugify, type Ease, type MotionSpec, type TrackLayer } from './spec.js';
import type { ControlRig } from './control-rig.js';
import type { ControlValues } from './types.js';

export interface ExtractMotionOptions {
  name?: string;
  id?: string;
  /** Sample rate for extraction (default 30). */
  fps?: number;
  /** Base stance to diff against (default `'relaxed'`). */
  stance?: string;
  /** Simplification tolerance for degree controls (default 2.0 deg). */
  toleranceDeg?: number;
  /** Simplification tolerance for meter controls (default 0.008 m = 8 mm). */
  toleranceM?: number;
  /** Simplification tolerance for normalized 0..1 controls (default 0.03). */
  toleranceNorm?: number;
  /** Default segment ease on emitted tracks (default `'linear'`). */
  ease?: Ease;
  /** Optional post-solve (e.g. MPFB twist/helper solve) run after sampling the reference clip. */
  postSolve?: () => void;
}

export interface CompareMotionOptions {
  fps?: number;
  bones?: Record<string, string>;
  postSolve?: () => void;
}

export interface BoneErrorSummary {
  meanMm: number;
  maxMm: number;
  worstTime: number;
}

export interface ControlDiffSummary {
  control: string;
  unit: string;
  rms: number;
  max: number;
  worstTime: number;
  refAtWorst: number;
  specAtWorst: number;
}

export interface WorstFrameSummary {
  time: number;
  maxMm: number;
  bone: string;
  bonesMm: Record<string, number>;
}

export interface MotionComparison {
  fps: number;
  duration: number;
  frames: number;
  meanErrorMm: number;
  maxErrorMm: number;
  maxErrorBone: string;
  maxErrorTime: number;
  perBone: Record<string, BoneErrorSummary>;
  worstFrames: WorstFrameSummary[];
  topControlDiffs: ControlDiffSummary[];
  report: MotionReport;
}

export interface ExtractMotionResult {
  spec: MotionSpec;
  comparison: MotionComparison;
  stats: {
    sampledFrames: number;
    activeTracks: number;
    droppedTracks: number;
    totalKeys: number;
  };
}

const COMPARE_BONES: Record<string, string> = {
  pelvis: 'pelvis',
  head: 'head',
  hand_l: 'hand_l',
  hand_r: 'hand_r',
  foot_l: 'foot_l',
  foot_r: 'foot_r',
};

const roundN = (v: number, digits = 3): number => {
  const f = Math.pow(10, digits);
  const r = Math.round(v * f) / f;
  return Object.is(r, -0) ? 0 : r;
};

/**
 * Ramer-Douglas-Peucker simplification using vertical interpolation error in the control's unit.
 * Guarantees every dropped sample stays within `tolerance` of the piecewise-linear interpolation.
 */
export function simplifyTrack(times: number[], values: number[], tolerance: number): Array<[number, number]> {
  const n = times.length;
  if (n === 0) return [];
  if (n === 1) return [[roundN(times[0], 3), roundN(values[0], 3)]];

  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;

  const stack: Array<[number, number]> = [[0, n - 1]];
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    if (b - a <= 1) continue;
    const tA = times[a];
    const tB = times[b];
    const vA = values[a];
    const vB = values[b];
    const dt = tB - tA;
    let worstIdx = -1;
    let worstErr = -1;
    for (let i = a + 1; i < b; i++) {
      const u = dt > 1e-9 ? (times[i] - tA) / dt : 0;
      const interp = vA + (vB - vA) * u;
      const err = Math.abs(values[i] - interp);
      if (err > worstErr) {
        worstErr = err;
        worstIdx = i;
      }
    }
    if (worstIdx >= 0 && worstErr > tolerance) {
      keep[worstIdx] = 1;
      stack.push([a, worstIdx], [worstIdx, b]);
    }
  }

  const out: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    if (keep[i]) out.push([roundN(times[i], 3), roundN(values[i], 3)]);
  }
  return out;
}

function buildSampleTimes(duration: number, fps: number): number[] {
  const dur = Math.max(0.05, duration);
  const steps = Math.max(1, Math.round(dur * fps));
  const out: number[] = [];
  for (let i = 0; i <= steps; i++) {
    out.push(roundN((i / steps) * dur, 4));
  }
  return out;
}

function sampleClip(
  clip: AnimationClip,
  rig: ControlRig,
  root: Object3D,
  times: number[],
  bones: Record<string, string>,
  postSolve?: () => void,
): { controls: ControlValues[]; points: Array<Record<string, Vector3>> } {
  rig.reset();
  root.updateMatrixWorld(true);

  const mixer = new AnimationMixer(root);
  const action = mixer.clipAction(clip);
  action.play();

  const controls: ControlValues[] = [];
  const points: Array<Record<string, Vector3>> = [];

  for (const t of times) {
    mixer.setTime(Math.min(Math.max(t, 0), Math.max(0, clip.duration - 1e-5)));
    postSolve?.();
    root.updateMatrixWorld(true);
    controls.push(rig.measure());
    const pts: Record<string, Vector3> = {};
    for (const [label, bone] of Object.entries(bones)) {
      pts[label] = rig.bonePosition(bone).clone();
    }
    points.push(pts);
  }

  action.stop();
  mixer.stopAllAction();
  rig.reset();
  root.updateMatrixWorld(true);

  return { controls, points };
}

/**
 * Compare an authored `motion-spec/1` against a reference AnimationClip on the same rig.
 * Reports 3D end-effector drift (in mm), worst frames to inspect, and top mismatched controls.
 */
export function compareMotionToClip(
  spec: MotionSpec,
  clip: AnimationClip,
  rig: ControlRig,
  root: Object3D,
  options: CompareMotionOptions = {},
): MotionComparison {
  const fps = options.fps ?? spec.fps ?? 30;
  const bones = options.bones ?? COMPARE_BONES;
  const duration = Math.max(0.05, Math.min(spec.duration || clip.duration, clip.duration || spec.duration));
  const times = buildSampleTimes(duration, fps);

  // Validate spec and compile.
  const { report } = runMotion(spec, rig, { diagnostics: false });
  const compiled = compileMotion(spec, rig);

  // Sample reference clip.
  const ref = sampleClip(clip, rig, root, times, bones, options.postSolve);

  // Sample authored spec at the exact same timestamps.
  const specControls: ControlValues[] = [];
  const specPoints: Array<Record<string, Vector3>> = [];
  rig.reset();
  for (const t of times) {
    const raw = compiled.errors.length
      ? rig.stance(typeof spec.stance === 'string' ? spec.stance : 'relaxed')
      : evaluateMotionAt(compiled, Math.min(Math.max(t, 0), compiled.duration));
    const { values } = rig.apply(raw, raw);
    root.updateMatrixWorld(true);
    specControls.push(values);
    const pts: Record<string, Vector3> = {};
    for (const [label, bone] of Object.entries(bones)) {
      pts[label] = rig.bonePosition(bone).clone();
    }
    specPoints.push(pts);
  }
  rig.reset();
  root.updateMatrixWorld(true);

  // Aggregate bone errors (mm).
  const perBone: Record<string, BoneErrorSummary> = {};
  const boneSums: Record<string, number> = {};
  for (const label of Object.keys(bones)) {
    perBone[label] = { meanMm: 0, maxMm: 0, worstTime: 0 };
    boneSums[label] = 0;
  }

  let totalMm = 0;
  let totalSamples = 0;
  let globalMaxMm = 0;
  let globalMaxBone = '';
  let globalMaxTime = 0;
  const frameSummaries: WorstFrameSummary[] = [];

  for (let i = 0; i < times.length; i++) {
    const t = times[i];
    const bonesMm: Record<string, number> = {};
    let frameMaxMm = 0;
    let frameMaxBone = '';
    for (const label of Object.keys(bones)) {
      const mm = ref.points[i][label].distanceTo(specPoints[i][label]) * 1000;
      const rMm = roundN(mm, 1);
      bonesMm[label] = rMm;
      boneSums[label] += mm;
      totalMm += mm;
      totalSamples++;
      if (mm > perBone[label].maxMm) {
        perBone[label].maxMm = rMm;
        perBone[label].worstTime = roundN(t, 3);
      }
      if (mm > frameMaxMm) {
        frameMaxMm = mm;
        frameMaxBone = label;
      }
      if (mm > globalMaxMm) {
        globalMaxMm = mm;
        globalMaxBone = label;
        globalMaxTime = t;
      }
    }
    frameSummaries.push({ time: roundN(t, 3), maxMm: roundN(frameMaxMm, 1), bone: frameMaxBone, bonesMm });
  }

  for (const label of Object.keys(bones)) {
    perBone[label].meanMm = roundN(boneSums[label] / Math.max(1, times.length), 1);
  }

  // Pick top 5 distinct worst frames (spaced at least 0.12s apart).
  const sortedFrames = [...frameSummaries].sort((a, b) => b.maxMm - a.maxMm);
  const worstFrames: WorstFrameSummary[] = [];
  for (const f of sortedFrames) {
    if (worstFrames.length >= 5) break;
    if (worstFrames.some((w) => Math.abs(w.time - f.time) < 0.12)) continue;
    worstFrames.push(f);
  }

  // Aggregate per-control diffs.
  const controlDiffs: ControlDiffSummary[] = [];
  for (const c of rig.profile.controls) {
    let sumSq = 0;
    let maxD = 0;
    let worstIdx = 0;
    for (let i = 0; i < times.length; i++) {
      const rv = ref.controls[i][c.id] ?? 0;
      const sv = specControls[i][c.id] ?? 0;
      const d = Math.abs(rv - sv);
      sumSq += d * d;
      if (d > maxD) {
        maxD = d;
        worstIdx = i;
      }
    }
    const rms = Math.sqrt(sumSq / Math.max(1, times.length));
    const threshold = c.unit === 'deg' ? 0.5 : c.unit === 'm' ? 0.002 : 0.01;
    if (maxD > threshold) {
      controlDiffs.push({
        control: c.id,
        unit: c.unit,
        rms: roundN(rms, 2),
        max: roundN(maxD, 2),
        worstTime: roundN(times[worstIdx], 3),
        refAtWorst: roundN(ref.controls[worstIdx][c.id] ?? 0, 2),
        specAtWorst: roundN(specControls[worstIdx][c.id] ?? 0, 2),
      });
    }
  }
  controlDiffs.sort((a, b) => b.max - a.max);

  return {
    fps,
    duration: roundN(duration, 3),
    frames: times.length,
    meanErrorMm: roundN(totalMm / Math.max(1, totalSamples), 1),
    maxErrorMm: roundN(globalMaxMm, 1),
    maxErrorBone: globalMaxBone,
    maxErrorTime: roundN(globalMaxTime, 3),
    perBone,
    worstFrames,
    topControlDiffs: controlDiffs.slice(0, 10),
    report,
  };
}

/**
 * Convert an existing AnimationClip on a Parahuman/control rig into a clean, sparse `motion-spec/1`
 * by sampling `rig.measure()` and simplifying each active control curve with Ramer-Douglas-Peucker.
 */
export function extractMotionSpecFromClip(
  clip: AnimationClip,
  rig: ControlRig,
  root: Object3D,
  options: ExtractMotionOptions = {},
): ExtractMotionResult {
  const fps = options.fps ?? 30;
  const stanceName = options.stance ?? 'relaxed';
  const tolDeg = options.toleranceDeg ?? 2.0;
  const tolM = options.toleranceM ?? 0.008;
  const tolNorm = options.toleranceNorm ?? 0.03;
  const ease: Ease = options.ease ?? 'linear';

  const duration = Math.max(0.05, clip.duration || 1.0);
  const times = buildSampleTimes(duration, fps);
  const { controls: rawFrames } = sampleClip(clip, rig, root, times, COMPARE_BONES, options.postSolve);
  // Clamp measured frames through the rig's anatomical limits before simplifying so extracted specs
  // don't carry out-of-range mocap noise (comparison still measures drift against the raw source clip).
  const frames = rawFrames.map((f) => rig.resolve(f, f).values);
  const stanceVals = rig.stance(stanceName);

  const layers: TrackLayer[] = [];
  let droppedTracks = 0;
  let totalKeys = 0;
  let looksLooped = true;

  for (const c of rig.profile.controls) {
    const tol = c.unit === 'deg' ? tolDeg : c.unit === 'm' ? tolM : tolNorm;
    const base = stanceVals[c.id] ?? c.neutral ?? 0;
    const vals = frames.map((f) => f[c.id] ?? base);

    let maxDevFromStance = 0;
    for (const v of vals) {
      const d = Math.abs(v - base);
      if (d > maxDevFromStance) maxDevFromStance = d;
    }
    if (maxDevFromStance <= tol) {
      droppedTracks++;
      continue;
    }

    if (Math.abs(vals[0] - vals[vals.length - 1]) > tol * 1.5) {
      looksLooped = false;
    }

    const keys = simplifyTrack(times, vals, tol);
    totalKeys += keys.length;
    layers.push({
      track: c.id,
      mode: 'set',
      ease,
      keys,
    });
  }

  if (layers.length === 0) looksLooped = false;

  const name = options.name?.trim() || clip.name?.trim() || 'Extracted Motion';
  const id = options.id ? slugify(options.id) : slugify(name);
  const spec: MotionSpec = {
    schema: MOTION_SPEC_SCHEMA,
    rig: rig.profile.id,
    id,
    name,
    description: `Extracted from clip "${clip.name || name}" (${roundN(duration, 2)}s, tol ${tolDeg}°).`,
    fps,
    duration: roundN(duration, 3),
    loop: looksLooped,
    stance: stanceName,
    layers,
  };

  const comparison = compareMotionToClip(spec, clip, rig, root, { fps, postSolve: options.postSolve });
  return {
    spec,
    comparison,
    stats: {
      sampledFrames: times.length,
      activeTracks: layers.length,
      droppedTracks,
      totalKeys,
    },
  };
}
