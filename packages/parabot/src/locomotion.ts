import {
  AnimationClip,
  Euler,
  Quaternion,
  QuaternionKeyframeTrack,
  VectorKeyframeTrack,
  type Bone,
  type KeyframeTrack,
} from 'three';
import type { ParabotFamilyId, ParabotModel } from './types.js';

export type ParabotLocomotionBucket =
  | 'normal'
  | 'limp_l'
  | 'limp_r'
  | 'drag_rear'
  | 'scuttle_frontless'
  | 'crawl'
  | 'immobile';

export interface ParabotLocomotionState {
  family: ParabotFamilyId;
  bucket: ParabotLocomotionBucket;
  /** Canonical clip name in the family's authored clip pack (e.g. 'Walk', 'Limp', 'Drag_Rear', 'Crawl'). */
  clipName: string;
  /**
   * When true, mirror `clipName` across X (`Left <-> Right` / `_l <-> _r`) via `mirrorParabotClipX`
   * so one authored limp clip covers both left- and right-side damage.
   */
  mirrorX: boolean;
  /** Playback / ground-speed multiplier in `[0, 1]`. */
  speedScale: number;
  /** Cheap 1-bone pelvis pitch bias (rad, +X = nose down / rear up, -X = nose up / rear down). */
  pelvisPitchRad: number;
  /** Cheap 1-bone pelvis roll bias (rad, +Z = right side drops / lean -X, -Z = left side drops / lean +X). */
  pelvisRollRad: number;
  /** Cheap 1-bone vertical pelvis drop bias in meters (`<= 0`). */
  pelvisDropM: number;
  /** False when the unit has lost all locomotion capability. */
  canMove: boolean;
  /** Total mobility leg chains in this family. */
  totalLegs: number;
  /** Count of surviving intact mobility leg chains. */
  survivingLegs: number;
  /** Logical leg IDs disabled by the detached slot set (e.g. `'leg_l'`, `'leg_01_l'`). */
  missingLegs: string[];
}

export interface ResolveParabotLocomotionOptions {
  /**
   * For bipeds missing 1 leg: `'limp'` (default, plays `Limp` / mirrored) or `'crawl'`
   * (drops straight to prone `Crawl` on any missing leg).
   */
  bipedOneLegMode?: 'limp' | 'crawl';
}

interface HexapodLegDef {
  id: string;
  side: 'l' | 'r';
  region: 'front' | 'mid' | 'rear';
  slots: readonly string[];
  /** 2D ground support vector `(sx, sz)` in canonical `+X left, +Z forward` coordinates. */
  sx: number;
  sz: number;
}

const HEXAPOD_LEGS: readonly HexapodLegDef[] = [
  { id: 'leg_01_l', side: 'l', region: 'front', slots: ['leg_01_upper_l', 'leg_01_lower_l', 'leg_01_foot_l'], sx: 1.0, sz: 0.9 },
  { id: 'leg_01_r', side: 'r', region: 'front', slots: ['leg_01_upper_r', 'leg_01_lower_r', 'leg_01_foot_r'], sx: -1.0, sz: 0.9 },
  { id: 'leg_02_l', side: 'l', region: 'mid', slots: ['leg_02_upper_l', 'leg_02_lower_l', 'leg_02_foot_l'], sx: 1.1, sz: 0.0 },
  { id: 'leg_02_r', side: 'r', region: 'mid', slots: ['leg_02_upper_r', 'leg_02_lower_r', 'leg_02_foot_r'], sx: -1.1, sz: 0.0 },
  { id: 'leg_03_l', side: 'l', region: 'rear', slots: ['leg_03_upper_l', 'leg_03_lower_l', 'leg_03_foot_l'], sx: 1.0, sz: -0.9 },
  { id: 'leg_03_r', side: 'r', region: 'rear', slots: ['leg_03_upper_r', 'leg_03_lower_r', 'leg_03_foot_r'], sx: -1.0, sz: -0.9 },
];

const ARACHNID_LEGS: readonly HexapodLegDef[] = [
  ...HEXAPOD_LEGS,
  { id: 'leg_04_l', side: 'l', region: 'rear', slots: ['leg_04_upper_l', 'leg_04_lower_l', 'leg_04_foot_l'], sx: 0.9, sz: -1.1 },
  { id: 'leg_04_r', side: 'r', region: 'rear', slots: ['leg_04_upper_r', 'leg_04_lower_r', 'leg_04_foot_r'], sx: -0.9, sz: -1.1 },
];

const QUAD_LEGS: readonly HexapodLegDef[] = [
  { id: 'leg_fl', side: 'l', region: 'front', slots: ['leg_fl_upper', 'leg_fl_lower', 'leg_fl_foot', 'leg_01_upper_l', 'leg_01_lower_l', 'leg_01_foot_l'], sx: 1.0, sz: 0.9 },
  { id: 'leg_fr', side: 'r', region: 'front', slots: ['leg_fr_upper', 'leg_fr_lower', 'leg_fr_foot', 'leg_01_upper_r', 'leg_01_lower_r', 'leg_01_foot_r'], sx: -1.0, sz: 0.9 },
  { id: 'leg_rl', side: 'l', region: 'rear', slots: ['leg_rl_upper', 'leg_rl_lower', 'leg_rl_foot', 'leg_02_upper_l', 'leg_02_lower_l', 'leg_02_foot_l'], sx: 1.0, sz: -0.9 },
  { id: 'leg_rr', side: 'r', region: 'rear', slots: ['leg_rr_upper', 'leg_rr_lower', 'leg_rr_foot', 'leg_02_upper_r', 'leg_02_lower_r', 'leg_02_foot_r'], sx: -1.0, sz: -0.9 },
];

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function r4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/**
 * Crowd-friendly, zero-IK locomotion bucket & 1-bone pelvis-bias resolver for damaged Parabots.
 *
 * Maps any arbitrary set of detached slots onto a small set of pre-authored locomotion clips
 * (`Walk`, `Limp` + X-mirror, `Drag_Rear`, `Crawl`) plus a cheap 1-bone pelvis roll/pitch/drop
 * offset derived from the 2D support vector sum of missing mobility limbs.
 */
export function resolveParabotLocomotionState(
  family: ParabotFamilyId,
  detachedSlots: Iterable<string>,
  options: ResolveParabotLocomotionOptions = {},
): ParabotLocomotionState {
  const detached = new Set<string>();
  for (const s of detachedSlots) detached.add(s);

  if (family === 'biped-bot' || family === 'biped-bug' || family === 'reverse-joint-mech') {
    const legLMissing = detached.has('leg_upper_l') || detached.has('leg_lower_l') || detached.has('foot_l');
    const legRMissing = detached.has('leg_upper_r') || detached.has('leg_lower_r') || detached.has('foot_r');
    const armLMissing = detached.has('arm_upper_l') || detached.has('arm_lower_l');
    const armRMissing = detached.has('arm_upper_r') || detached.has('arm_lower_r');

    const missingLegs: string[] = [];
    if (legLMissing) missingLegs.push('leg_l');
    if (legRMissing) missingLegs.push('leg_r');
    const survivingLegs = 2 - missingLegs.length;

    if (survivingLegs === 2) {
      return {
        family,
        bucket: 'normal',
        clipName: 'Walk',
        mirrorX: false,
        speedScale: 1.0,
        pelvisPitchRad: 0,
        pelvisRollRad: 0,
        pelvisDropM: 0,
        canMove: true,
        totalLegs: 2,
        survivingLegs: 2,
        missingLegs,
      };
    }

    if (survivingLegs === 1) {
      if (options.bipedOneLegMode === 'crawl') {
        const armsAlive = (armLMissing ? 0 : 1) + (armRMissing ? 0 : 1);
        if (armsAlive === 0) {
          return {
            family,
            bucket: 'immobile',
            clipName: 'Standing-Idle',
            mirrorX: false,
            speedScale: 0,
            pelvisPitchRad: 0,
            pelvisRollRad: 0,
            pelvisDropM: 0,
            canMove: false,
            totalLegs: 2,
            survivingLegs: 1,
            missingLegs,
          };
        }
        return {
          family,
          bucket: 'crawl',
          clipName: 'Crawl',
          mirrorX: false,
          speedScale: 0.4,
          pelvisPitchRad: 0,
          pelvisRollRad: 0,
          pelvisDropM: 0,
          canMove: true,
          totalLegs: 2,
          survivingLegs: 1,
          missingLegs,
        };
      }
      // Convention: `Limp` is authored for left-leg injury (`limp_l`), mirrored across X for `limp_r`.
      const isRightMissing = legRMissing;
      return {
        family,
        bucket: isRightMissing ? 'limp_r' : 'limp_l',
        clipName: 'Limp',
        mirrorX: isRightMissing,
        speedScale: 0.62,
        pelvisPitchRad: 0.04,
        pelvisRollRad: isRightMissing ? 0.06 : -0.06,
        pelvisDropM: -0.02,
        canMove: true,
        totalLegs: 2,
        survivingLegs: 1,
        missingLegs,
      };
    }

    // Both legs lost: crawl if at least one arm remains, else immobile
    const armsAlive = (armLMissing ? 0 : 1) + (armRMissing ? 0 : 1);
    if (armsAlive === 0) {
      return {
        family,
        bucket: 'immobile',
        clipName: 'Standing-Idle',
        mirrorX: false,
        speedScale: 0,
        pelvisPitchRad: 0,
        pelvisRollRad: 0,
        pelvisDropM: 0,
        canMove: false,
        totalLegs: 2,
        survivingLegs: 0,
        missingLegs,
      };
    }
    return {
      family,
      bucket: 'crawl',
      clipName: 'Crawl',
      mirrorX: false,
      speedScale: armsAlive === 2 ? 0.38 : 0.25,
      pelvisPitchRad: 0,
      pelvisRollRad: 0,
      pelvisDropM: 0,
      canMove: true,
      totalLegs: 2,
      survivingLegs: 0,
      missingLegs,
    };
  }

  // Multi-legged families (`hexapod-bug`, `arachnid-bug`, `quad-walker`)
  const legDefs: readonly HexapodLegDef[] =
    family === 'quad-walker'
      ? QUAD_LEGS
      : family === 'arachnid-bug'
        ? ARACHNID_LEGS
        : HEXAPOD_LEGS;

  const missingLegs: string[] = [];
  let leftAlive = 0;
  let rightAlive = 0;
  let frontAlive = 0;
  let rearAlive = 0;
  let bx = 0;
  let bz = 0;

  for (const leg of legDefs) {
    const disabled = leg.slots.some((sl) => detached.has(sl));
    if (disabled) {
      missingLegs.push(leg.id);
      bx += leg.sx;
      bz += leg.sz;
    } else {
      if (leg.side === 'l') leftAlive++;
      else rightAlive++;
      if (leg.region === 'front') frontAlive++;
      if (leg.region === 'rear') rearAlive++;
    }
  }

  const totalLegs = legDefs.length;
  const survivingLegs = totalLegs - missingLegs.length;
  const forelimbsAlive =
    (detached.has('forelimb_l') ? 0 : 1) + (detached.has('forelimb_r') ? 0 : 1);

  // Right-handed (+X left, +Y up, +Z forward):
  // - Missing left (+X) support => left side drops => negative Z roll (`-bx`).
  // - Missing front (+Z) support => nose drops => positive X pitch (`+bz`).
  const rawRollRad = clamp(-bx * 0.085, -0.22, 0.22);
  const rawPitchRad = clamp(bz * 0.095, -0.22, 0.22);
  const rawDropM = clamp(-missingLegs.length * 0.015, -0.06, 0);

  // 1. Immobile: zero legs and zero forelimbs
  if (survivingLegs === 0 && forelimbsAlive === 0) {
    return {
      family,
      bucket: 'immobile',
      clipName: 'Idle',
      mirrorX: false,
      speedScale: 0,
      pelvisPitchRad: 0,
      pelvisRollRad: 0,
      pelvisDropM: -0.18,
      canMove: false,
      totalLegs,
      survivingLegs: 0,
      missingLegs,
    };
  }

  // 2. Desperate Crawl: <= 2 legs left total OR an entire side completely gone
  if (survivingLegs <= 2 || leftAlive === 0 || rightAlive === 0) {
    return {
      family,
      bucket: 'crawl',
      clipName: 'Crawl',
      mirrorX: false,
      speedScale: survivingLegs === 0 ? 0.22 : 0.35,
      pelvisPitchRad: 0,
      pelvisRollRad: r4(clamp(rawRollRad * 0.35, -0.09, 0.09)),
      pelvisDropM: 0, // Crawl clip already drops pelvis low to the floor
      canMove: true,
      totalLegs,
      survivingLegs,
      missingLegs,
    };
  }

  // 3. Rear Drag: both rear legs lost while >= 3 front/mid legs remain
  if (rearAlive === 0 && survivingLegs >= 3) {
    return {
      family,
      bucket: 'drag_rear',
      clipName: 'Drag_Rear',
      mirrorX: false,
      speedScale: 0.58,
      pelvisPitchRad: 0, // Drag_Rear clip already pitches rear down
      pelvisRollRad: r4(clamp(rawRollRad * 0.5, -0.1, 0.1)),
      pelvisDropM: 0,
      canMove: true,
      totalLegs,
      survivingLegs,
      missingLegs,
    };
  }

  // 4. Asymmetric Side Limp: one side reduced to 1 leg (while opposite side has >= 2)
  if (leftAlive === 1 && rightAlive >= 2) {
    return {
      family,
      bucket: 'limp_l',
      clipName: 'Limp',
      mirrorX: false,
      speedScale: 0.56,
      pelvisPitchRad: r4(clamp(rawPitchRad * 0.4, -0.08, 0.08)),
      pelvisRollRad: 0, // Limp clip already carries left-side list
      pelvisDropM: 0,
      canMove: true,
      totalLegs,
      survivingLegs,
      missingLegs,
    };
  }
  if (rightAlive === 1 && leftAlive >= 2) {
    return {
      family,
      bucket: 'limp_r',
      clipName: 'Limp',
      mirrorX: true,
      speedScale: 0.56,
      pelvisPitchRad: r4(clamp(rawPitchRad * 0.4, -0.08, 0.08)),
      pelvisRollRad: 0,
      pelvisDropM: 0,
      canMove: true,
      totalLegs,
      survivingLegs,
      missingLegs,
    };
  }

  // 5. Frontless Scuttle: both front legs lost while 4 mid+rear legs remain (2 per side)
  if (frontAlive === 0 && survivingLegs >= 4) {
    return {
      family,
      bucket: 'scuttle_frontless',
      clipName: 'Walk',
      mirrorX: false,
      speedScale: 0.72,
      pelvisPitchRad: 0.16,
      pelvisRollRad: 0,
      pelvisDropM: -0.04,
      canMove: true,
      totalLegs,
      survivingLegs,
      missingLegs,
    };
  }

  // 6. Intact or light damage (5–6 legs, or 4 legs with >=2 per side): base Walk + cheap 1-bone tilt
  const speedScale =
    survivingLegs >= totalLegs ? 1.0 : survivingLegs === totalLegs - 1 ? 0.88 : 0.78;
  return {
    family,
    bucket: 'normal',
    clipName: 'Walk',
    mirrorX: false,
    speedScale,
    pelvisPitchRad: r4(rawPitchRad),
    pelvisRollRad: r4(rawRollRad),
    pelvisDropM: r4(rawDropM),
    canMove: true,
    totalLegs,
    survivingLegs,
    missingLegs,
  };
}

const _biasEuler = new Euler(0, 0, 0, 'XYZ');
const _biasQuat = new Quaternion();

/**
 * Applies the cheap 1-bone pelvis pitch/roll/drop offset from `ParabotLocomotionState` directly
 * onto a live `ParabotModel` after `AnimationMixer.update(dt)` (zero IK, zero heap allocations).
 */
export function applyParabotPelvisBias(
  model: Pick<ParabotModel, 'bones'>,
  state: Pick<ParabotLocomotionState, 'pelvisPitchRad' | 'pelvisRollRad' | 'pelvisDropM'>,
  alpha = 1,
): Bone | null {
  const a = clamp(alpha, 0, 1);
  if (
    a <= 1e-6 ||
    (Math.abs(state.pelvisPitchRad) < 1e-6 &&
      Math.abs(state.pelvisRollRad) < 1e-6 &&
      Math.abs(state.pelvisDropM) < 1e-6)
  ) {
    return null;
  }
  const pelvis = model.bones.find((b) => /^(mixamorig:?Hips|pelvis)$/i.test(b.name)) ?? null;
  if (!pelvis) return null;

  _biasEuler.set(state.pelvisPitchRad * a, 0, state.pelvisRollRad * a, 'XYZ');
  _biasQuat.setFromEuler(_biasEuler);
  pelvis.quaternion.premultiply(_biasQuat).normalize();
  pelvis.position.y += state.pelvisDropM * a;
  return pelvis;
}

/**
 * Swaps left/right side tokens in a canonical `mixamo-22` or `creature-v1` bone name.
 */
export function swapBoneSideName(boneName: string): string {
  if (/Left/i.test(boneName)) {
    return boneName.replace(/Left/g, 'Right').replace(/left/g, 'right');
  }
  if (/Right/i.test(boneName)) {
    return boneName.replace(/Right/g, 'Left').replace(/right/g, 'left');
  }
  if (/_l$/i.test(boneName)) {
    return boneName.slice(0, -1) + (boneName.endsWith('L') ? 'R' : 'r');
  }
  if (/_r$/i.test(boneName)) {
    return boneName.slice(0, -1) + (boneName.endsWith('R') ? 'L' : 'l');
  }
  return boneName;
}

/**
 * Mirrors an unbound canonical `mixamo-22` or `arachnid-v1` `AnimationClip` across the X=0 plane
 * (`Left <-> Right` / `_l <-> _r`, negating `position.x`, `quaternion.y`, and `quaternion.z`).
 *
 * Call this BEFORE `bindClipToParabot` so bone-name swapping resolves onto the mirrored target bones.
 */
export function mirrorParabotClipX(
  clip: AnimationClip,
  options?: { name?: string },
): AnimationClip {
  const mirroredTracks: KeyframeTrack[] = [];
  for (const track of clip.tracks) {
    const dot = track.name.lastIndexOf('.');
    if (dot <= 0) {
      mirroredTracks.push(track.clone());
      continue;
    }
    const boneName = track.name.slice(0, dot);
    const prop = track.name.slice(dot + 1);
    const swappedBone = swapBoneSideName(boneName);
    const times = new Float32Array(track.times);

    if (prop === 'position' && track instanceof VectorKeyframeTrack) {
      const vals = new Float32Array(track.values.length);
      for (let i = 0; i < vals.length; i += 3) {
        vals[i] = -track.values[i];
        vals[i + 1] = track.values[i + 1];
        vals[i + 2] = track.values[i + 2];
      }
      mirroredTracks.push(new VectorKeyframeTrack(`${swappedBone}.position`, times, vals));
    } else if (prop === 'quaternion' && track instanceof QuaternionKeyframeTrack) {
      const vals = new Float32Array(track.values.length);
      for (let i = 0; i < vals.length; i += 4) {
        vals[i] = track.values[i];
        vals[i + 1] = -track.values[i + 1];
        vals[i + 2] = -track.values[i + 2];
        vals[i + 3] = track.values[i + 3];
      }
      mirroredTracks.push(new QuaternionKeyframeTrack(`${swappedBone}.quaternion`, times, vals));
    } else {
      const cloned = track.clone();
      cloned.name = `${swappedBone}.${prop}`;
      mirroredTracks.push(cloned);
    }
  }
  return new AnimationClip(options?.name ?? `${clip.name}_Mirrored`, clip.duration, mirroredTracks);
}
