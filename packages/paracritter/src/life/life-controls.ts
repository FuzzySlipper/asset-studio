/**
 * Layer 7: Guarded life controls for `@asset-studio/paracritter`.
 *
 * Drives expressive secondary anatomy (`jawOpen`, `earTwitchL/R`, `earFlatten`,
 * `tailSway`, `eyeLookX/Y`, `eyeBlink`) plus resting carriage (`headCarriage`,
 * `earAlertness`, `tailCarriage`) on any `CritterLiveRig` — strictly guarded so
 * species lacking those optional joints skip them cleanly without throwing.
 *
 * Supports both canonical `creature-v1` bone names and adopted foreign rigs via `boneMap`.
 */
import { Euler, Quaternion, type Bone } from 'three';
import type { CritterLiveRig } from '../kernel/types.js';

const DEG_TO_RAD = Math.PI / 180;
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

export interface CritterLifeState {
  /** Jaw aperture in `[0, 1]` (`0` = rest/closed, `1` = wide open). */
  jawOpen: number;
  /** Left ear twitch in `[-1, 1]`. */
  earTwitchL: number;
  /** Right ear twitch in `[-1, 1]`. */
  earTwitchR: number;
  /** Ear flatten / pin-back in `[0, 1]` (`0` = alert, `1` = flattened). */
  earFlatten: number;
  /** Tail lateral sway in `[-1, 1]` distributed along the caudal chain. */
  tailSway: number;
  /** Eye horizontal look in `[-1, 1]` (`+1` = left, `-1` = right). */
  eyeLookX: number;
  /** Eye vertical look in `[-1, 1]` (`+1` = up, `-1` = down). */
  eyeLookY: number;
  /** Eye blink closure in `[0, 1]` (`0` = open, `1` = closed). */
  eyeBlink: number;
}

export interface CritterLifePatch extends Partial<CritterLifeState> {
  /** Convenience shorthand setting both `earTwitchL` and `earTwitchR`. */
  earTwitch?: number;
  /** Convenience shorthand setting `[eyeLookX, eyeLookY]`. */
  eyeLook?: [number, number];
}

export interface CritterCarriageBias {
  /** Resting head pitch bias in `[-1, 1]` (`motion.headCarriage`). */
  headCarriage?: number;
  /** Resting ear alertness in `[0, 1]` (`motion.earAlertness`; `1` = alert, `0` = relaxed/pinned). */
  earAlertness?: number;
  /** Resting tail elevation bias in `[-1, 1]` (`motion.tailCarriage`). */
  tailCarriage?: number;
}

export interface ApplyCritterLifeOptions {
  /** Optional `sourceBone -> canonicalBone` map for adopted rigs. */
  boneMap?: Readonly<Record<string, string>>;
  /** Optional resting carriage bias from `CritterParams`. */
  carriage?: CritterCarriageBias;
  /**
   * `'fromRest'` (default): applies life rotations relative to `rig.restLocalQuat` on the
   * controlled joints. `'additive'`: multiplies onto current joint quaternions (useful on
   * top of an active animation clip).
   */
  mode?: 'fromRest' | 'additive';
}

export interface CritterLifeApplyResult {
  /** Control channels successfully applied to present joints. */
  applied: string[];
  /** Requested (non-zero) control channels safely skipped because target joints are absent. */
  skipped: string[];
  /** Concrete bone names whose local rotation was modified. */
  affectedBones: string[];
  /** Exact per-bone delta quaternions applied during this pass (used to cleanly undo/re-apply over animation frames). */
  appliedDeltas: ReadonlyMap<string, Quaternion>;
}

/**
 * Undo a previously recorded map of per-bone life delta quaternions (`R11910-3`),
 * restoring unkeyed or animated joints to their clean base pose before re-sampling or clearing.
 */
export function clearCritterLifeDeltas(
  rig: CritterLiveRig,
  deltas: ReadonlyMap<string, Quaternion>,
): void {
  if (deltas.size === 0) return;
  const inv = new Quaternion();
  for (const [boneName, deltaQ] of deltas.entries()) {
    const bone = rig.bonesByName.get(boneName);
    if (!bone) continue;
    inv.copy(deltaQ).invert();
    bone.quaternion.multiply(inv).normalize();
  }
  if (rig.compiledRules) {
    rig.compiledRules.solve(rig);
  }
  rig.rootBone.updateMatrixWorld(true);
}

export function createDefaultCritterLifeState(): CritterLifeState {
  return {
    jawOpen: 0,
    earTwitchL: 0,
    earTwitchR: 0,
    earFlatten: 0,
    tailSway: 0,
    eyeLookX: 0,
    eyeLookY: 0,
    eyeBlink: 0,
  };
}

export function resolveCritterLifeState(
  base: CritterLifeState,
  patch: CritterLifePatch,
): CritterLifeState {
  const next: CritterLifeState = { ...base };
  if (patch.jawOpen !== undefined && Number.isFinite(patch.jawOpen)) {
    next.jawOpen = clamp(patch.jawOpen, 0, 1);
  }
  if (patch.earTwitch !== undefined && Number.isFinite(patch.earTwitch)) {
    const v = clamp(patch.earTwitch, -1, 1);
    next.earTwitchL = v;
    next.earTwitchR = v;
  }
  if (patch.earTwitchL !== undefined && Number.isFinite(patch.earTwitchL)) {
    next.earTwitchL = clamp(patch.earTwitchL, -1, 1);
  }
  if (patch.earTwitchR !== undefined && Number.isFinite(patch.earTwitchR)) {
    next.earTwitchR = clamp(patch.earTwitchR, -1, 1);
  }
  if (patch.earFlatten !== undefined && Number.isFinite(patch.earFlatten)) {
    next.earFlatten = clamp(patch.earFlatten, 0, 1);
  }
  if (patch.tailSway !== undefined && Number.isFinite(patch.tailSway)) {
    next.tailSway = clamp(patch.tailSway, -1, 1);
  }
  if (Array.isArray(patch.eyeLook) && patch.eyeLook.length >= 2) {
    if (Number.isFinite(patch.eyeLook[0])) next.eyeLookX = clamp(patch.eyeLook[0], -1, 1);
    if (Number.isFinite(patch.eyeLook[1])) next.eyeLookY = clamp(patch.eyeLook[1], -1, 1);
  }
  if (patch.eyeLookX !== undefined && Number.isFinite(patch.eyeLookX)) {
    next.eyeLookX = clamp(patch.eyeLookX, -1, 1);
  }
  if (patch.eyeLookY !== undefined && Number.isFinite(patch.eyeLookY)) {
    next.eyeLookY = clamp(patch.eyeLookY, -1, 1);
  }
  if (patch.eyeBlink !== undefined && Number.isFinite(patch.eyeBlink)) {
    next.eyeBlink = clamp(patch.eyeBlink, 0, 1);
  }
  return next;
}

const EPS = 1e-4;

/**
 * Apply guarded life controls to a `CritterLiveRig`.
 * Never throws when a species lacks `jaw`, `ear_*`, `tail_*`, `eye_*`, or eyelid joints.
 */
export function applyCritterLifeControls(
  rig: CritterLiveRig,
  state: CritterLifeState,
  options: ApplyCritterLifeOptions = {},
): CritterLifeApplyResult {
  const mode = options.mode ?? 'fromRest';
  const carriage = options.carriage;

  // Build reverse canonical -> source bone map for adopted rigs
  const canonToSrc = new Map<string, string>();
  if (options.boneMap) {
    for (const [src, canon] of Object.entries(options.boneMap)) {
      if (!canonToSrc.has(canon) && rig.bonesByName.has(src)) {
        canonToSrc.set(canon, src);
      }
    }
  }

  const findBone = (...candidates: string[]): { name: string; bone: Bone } | null => {
    for (const c of candidates) {
      const direct = rig.bonesByName.get(c);
      if (direct) return { name: c, bone: direct };
      const mapped = canonToSrc.get(c);
      if (mapped) {
        const b = rig.bonesByName.get(mapped);
        if (b) return { name: mapped, bone: b };
      }
    }
    return null;
  };

  const findChainBones = (prefix: string): Array<{ name: string; bone: Bone }> => {
    const entries: Array<{ order: string; name: string; bone: Bone }> = [];
    const seen = new Set<string>();
    const rx = new RegExp(`^${prefix}_(\\d{2})$`);
    for (const [name, bone] of rig.bonesByName.entries()) {
      if (rx.test(name)) {
        entries.push({ order: name, name, bone });
        seen.add(name);
      }
    }
    for (const [canon, src] of canonToSrc.entries()) {
      if (rx.test(canon) && !seen.has(src)) {
        const bone = rig.bonesByName.get(src);
        if (bone) {
          entries.push({ order: canon, name: src, bone });
          seen.add(src);
        }
      }
    }
    entries.sort((a, b) => a.order.localeCompare(b.order));
    return entries.map(({ name, bone }) => ({ name, bone }));
  };

  const applied = new Set<string>();
  const skipped = new Set<string>();
  const affectedBones = new Set<string>();
  const appliedDeltas = new Map<string, Quaternion>();
  const euler = new Euler(0, 0, 0, 'XYZ');
  const deltaQ = new Quaternion();

  const applyEulerDeg = (target: { name: string; bone: Bone }, rxDeg: number, ryDeg: number, rzDeg: number): void => {
    const hasRotation = Math.abs(rxDeg) > 1e-6 || Math.abs(ryDeg) > 1e-6 || Math.abs(rzDeg) > 1e-6;
    if (mode === 'additive' && !hasRotation) {
      return;
    }
    euler.set(rxDeg * DEG_TO_RAD, ryDeg * DEG_TO_RAD, rzDeg * DEG_TO_RAD, 'XYZ');
    deltaQ.setFromEuler(euler);
    if (mode === 'fromRest') {
      const restQ = rig.restLocalQuat.get(target.name);
      if (restQ) {
        target.bone.quaternion.copy(restQ).multiply(deltaQ).normalize();
      } else {
        target.bone.quaternion.multiply(deltaQ).normalize();
      }
      if (hasRotation) {
        appliedDeltas.set(target.name, deltaQ.clone());
      } else {
        appliedDeltas.delete(target.name);
      }
    } else {
      target.bone.quaternion.multiply(deltaQ).normalize();
      const prev = appliedDeltas.get(target.name);
      appliedDeltas.set(
        target.name,
        prev ? prev.clone().multiply(deltaQ).normalize() : deltaQ.clone(),
      );
    }
    affectedBones.add(target.name);
  };

  // 1. Jaw open (`jaw`: positive X pitch opens mandible up to 38°)
  const jawBone = findBone('jaw');
  if (jawBone) {
    if (state.jawOpen > EPS || mode === 'fromRest') {
      applyEulerDeg(jawBone, state.jawOpen * 38, 0, 0);
      if (state.jawOpen > EPS) applied.add('jawOpen');
    }
  } else if (state.jawOpen > EPS) {
    skipped.add('jawOpen');
  }

  // 2. Ears (`ear_01_l`, `ear_01_r`): flatten + twitch + resting earAlertness
  const earL = findBone('ear_01_l', 'ear_l');
  const earR = findBone('ear_01_r', 'ear_r');
  const alertnessPin =
    carriage?.earAlertness !== undefined ? (1 - clamp(carriage.earAlertness, 0, 1)) * 14 : 0;
  const hasEarRequest =
    state.earFlatten > EPS ||
    Math.abs(state.earTwitchL) > EPS ||
    Math.abs(state.earTwitchR) > EPS;
  if (earL || earR) {
    if (hasEarRequest || alertnessPin > EPS || mode === 'fromRest') {
      const flattenPitch = -(state.earFlatten * 48 + alertnessPin);
      const flattenRoll = state.earFlatten * 22;
      if (earL) {
        applyEulerDeg(
          earL,
          flattenPitch - Math.abs(state.earTwitchL) * 6,
          state.earTwitchL * 24,
          flattenRoll + state.earTwitchL * 14,
        );
      }
      if (earR) {
        applyEulerDeg(
          earR,
          flattenPitch - Math.abs(state.earTwitchR) * 6,
          -state.earTwitchR * 24,
          -(flattenRoll + state.earTwitchR * 14),
        );
      }
    }
    if (state.earFlatten > EPS) applied.add('earFlatten');
    if (Math.abs(state.earTwitchL) > EPS || Math.abs(state.earTwitchR) > EPS) applied.add('earTwitch');
  } else if (hasEarRequest) {
    if (state.earFlatten > EPS) skipped.add('earFlatten');
    if (Math.abs(state.earTwitchL) > EPS || Math.abs(state.earTwitchR) > EPS) skipped.add('earTwitch');
  }

  // 3. Tail sway + resting tailCarriage distributed smoothly across tail_01..tail_NN
  const tailChain = findChainBones('tail');
  const tailCarriage = carriage?.tailCarriage !== undefined ? clamp(carriage.tailCarriage, -1, 1) : 0;
  if (tailChain.length > 0) {
    const n = tailChain.length;
    const totalYawDeg = state.tailSway * 42;
    const totalPitchDeg = -tailCarriage * 28;
    for (let i = 0; i < n; i++) {
      // Progressive weighting along the chain for a natural curved sweep
      const w = (i + 1) / ((n * (n + 1)) / 2);
      const pitchW = i === 0 ? 0.65 : 0.35 / Math.max(1, n - 1);
      applyEulerDeg(tailChain[i], totalPitchDeg * pitchW, totalYawDeg * w * 1.4, 0);
    }
    if (Math.abs(state.tailSway) > EPS) applied.add('tailSway');
    if (Math.abs(tailCarriage) > EPS) applied.add('tailCarriage');
  } else {
    if (Math.abs(state.tailSway) > EPS) skipped.add('tailSway');
    if (Math.abs(tailCarriage) > EPS) skipped.add('tailCarriage');
  }

  // 4. Resting head carriage (`head`)
  const headCarriage = carriage?.headCarriage !== undefined ? clamp(carriage.headCarriage, -1, 1) : 0;
  if (Math.abs(headCarriage) > EPS) {
    const headBone = findBone('head');
    if (headBone) {
      applyEulerDeg(headBone, -headCarriage * 18, 0, 0);
      applied.add('headCarriage');
    } else {
      skipped.add('headCarriage');
    }
  }

  // 5. Eye look (`eye_l`, `eye_r`: yaw ±28°, pitch ±20°)
  const eyeL = findBone('eye_l');
  const eyeR = findBone('eye_r');
  const hasEyeLook = Math.abs(state.eyeLookX) > EPS || Math.abs(state.eyeLookY) > EPS;
  if (eyeL || eyeR) {
    const yawDeg = state.eyeLookX * 28;
    const pitchDeg = -state.eyeLookY * 20;
    if (eyeL) applyEulerDeg(eyeL, pitchDeg, yawDeg, 0);
    if (eyeR) applyEulerDeg(eyeR, pitchDeg, yawDeg, 0);
    if (hasEyeLook) applied.add('eyeLook');
  } else if (hasEyeLook) {
    skipped.add('eyeLook');
  }

  // 6. Eye blink (`eyelid_upper_l/r`, `eyelid_lower_l/r`, `lid_l/r` — or clean skip if absent)
  const lidUpperL = findBone('eyelid_upper_l', 'lid_upper_l', 'lid_l');
  const lidUpperR = findBone('eyelid_upper_r', 'lid_upper_r', 'lid_r');
  const lidLowerL = findBone('eyelid_lower_l', 'lid_lower_l');
  const lidLowerR = findBone('eyelid_lower_r', 'lid_lower_r');
  const hasLidBones = Boolean(lidUpperL || lidUpperR || lidLowerL || lidLowerR);
  if (hasLidBones) {
    if (lidUpperL) applyEulerDeg(lidUpperL, state.eyeBlink * 36, 0, 0);
    if (lidUpperR) applyEulerDeg(lidUpperR, state.eyeBlink * 36, 0, 0);
    if (lidLowerL) applyEulerDeg(lidLowerL, -state.eyeBlink * 14, 0, 0);
    if (lidLowerR) applyEulerDeg(lidLowerR, -state.eyeBlink * 14, 0, 0);
    if (state.eyeBlink > EPS) applied.add('eyeBlink');
  } else if (state.eyeBlink > EPS) {
    skipped.add('eyeBlink');
  }

  // Always expose normalized blink state in rootBone.userData for optional eye shaders/overlays
  rig.rootBone.userData.critterEyeBlink = state.eyeBlink;

  if (rig.compiledRules) {
    rig.compiledRules.solve(rig);
  }
  rig.rootBone.updateMatrixWorld(true);

  return {
    applied: [...applied],
    skipped: [...skipped],
    affectedBones: [...affectedBones],
    appliedDeltas,
  };
}
