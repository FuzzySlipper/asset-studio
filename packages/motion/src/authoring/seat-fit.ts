/**
 * Per-frame seated posture fitter (`sitOn` / `--seat-height` / `seatHeightM`).
 *
 * Adapts a single shared seated `motion-spec/1` to any character frame's actual rest skeleton
 * proportions (pelvis height, thigh length, calf length, foot height) so short and tall frames
 * sit flush on the exact target seat surface without floating or sinking into the bench.
 */
import { type Bone, type Skeleton, Vector3 } from 'three';
import type { MotionSpec } from './spec.js';

export interface SeatHeightFitResult {
  /** Fitted clone of the input `MotionSpec` with `stance.values` adjusted for `seatHeightM`. */
  spec: MotionSpec;
  /** Target seat height in metres. */
  seatHeightM: number;
  /** Solved target hip joint height in metres (`seatHeightM + 0.087 * pelvisY`). */
  hipHeightM: number;
  /** Downward pelvis drop in metres (`thighY - hipHeightM`, positive = downward). */
  pelvisDropM: number;
  /** Solved thigh raise / knee bend angle in degrees (`acos(clamp((hip - (footY + calfLen)) / thighLen, -0.2, 1))`). */
  bendDeg: number;
  /** Exact control values written into `spec.stance.values`. */
  values: {
    'pelvis.height': number;
    'L.leg.raise': number;
    'R.leg.raise': number;
    'L.knee.bend': number;
    'R.knee.bend': number;
  };
}

function findBone(byLower: Map<string, Bone>, candidates: readonly string[]): Bone | undefined {
  for (const name of candidates) {
    const hit = byLower.get(name.toLowerCase());
    if (hit) return hit;
  }
  return undefined;
}

function worldPos(bone: Bone): Vector3 {
  const v = new Vector3();
  bone.getWorldPosition(v);
  return v;
}

/**
 * Fits a seated `MotionSpec`'s base stance (`pelvis.height`, `L/R.leg.raise`, `L/R.knee.bend`)
 * to `seatHeightM` (in metres) using the rest-pose limb measurements of `skeleton`.
 *
 * Formula (calibrated against Parahuman seated meshes):
 *   hip     = seatHeightM + 0.087 * pelvisY
 *   drop    = thighY - hip
 *   kneeY   = footY + calfLen
 *   bendDeg = acos(clamp((hip - kneeY) / thighLen, -0.2, 1)) * 180 / PI
 *
 * Assumes `skeleton` is currently in its rest pose (world matrices are updated before measuring).
 */
export function applySeatHeightFit(
  spec: MotionSpec,
  skeleton: Skeleton,
  seatHeightM: number,
): SeatHeightFitResult {
  if (!Number.isFinite(seatHeightM) || seatHeightM <= 0) {
    throw new Error(`applySeatHeightFit: seatHeightM must be a positive finite number (got ${seatHeightM})`);
  }

  // Ensure world matrices reflect rest pose
  const rootObj = skeleton.bones[0];
  if (rootObj) {
    let top = rootObj.parent ?? rootObj;
    while (top.parent) top = top.parent;
    top.updateMatrixWorld(true);
  }

  const byLower = new Map<string, Bone>();
  for (const b of skeleton.bones) {
    byLower.set(b.name.toLowerCase(), b);
  }

  const pelvis = findBone(byLower, ['pelvis', 'hips', 'mixamorig:hips', 'mixamorighips']);
  const thighL = findBone(byLower, ['thigh_l', 'leftupleg', 'mixamorig:leftupleg', 'mixamorigleftupleg']);
  const thighR = findBone(byLower, ['thigh_r', 'rightupleg', 'mixamorig:rightupleg', 'mixamorigrightupleg']);
  const calfL = findBone(byLower, ['calf_l', 'leftleg', 'mixamorig:leftleg', 'mixamorigleftleg']);
  const calfR = findBone(byLower, ['calf_r', 'rightleg', 'mixamorig:rightleg', 'mixamorigrightleg']);
  const footL = findBone(byLower, ['foot_l', 'leftfoot', 'mixamorig:leftfoot', 'mixamorigleftfoot']);
  const footR = findBone(byLower, ['foot_r', 'rightfoot', 'mixamorig:rightfoot', 'mixamorigrightfoot']);

  const hasLeft = Boolean(thighL && calfL && footL);
  const hasRight = Boolean(thighR && calfR && footR);
  if (!pelvis || (!hasLeft && !hasRight)) {
    throw new Error(
      'applySeatHeightFit: skeleton is missing pelvis or leg chain bones (thigh/calf/foot) needed to compute seat height',
    );
  }

  const pelvisY = worldPos(pelvis).y;
  const sideStats: Array<{ thighY: number; footY: number; thighLen: number; calfLen: number }> = [];
  if (hasLeft) {
    const t = worldPos(thighL!);
    const c = worldPos(calfL!);
    const f = worldPos(footL!);
    sideStats.push({ thighY: t.y, footY: f.y, thighLen: t.distanceTo(c), calfLen: c.distanceTo(f) });
  }
  if (hasRight) {
    const t = worldPos(thighR!);
    const c = worldPos(calfR!);
    const f = worldPos(footR!);
    sideStats.push({ thighY: t.y, footY: f.y, thighLen: t.distanceTo(c), calfLen: c.distanceTo(f) });
  }

  const avg = (sel: (s: (typeof sideStats)[number]) => number) =>
    sideStats.reduce((acc, s) => acc + sel(s), 0) / sideStats.length;

  const thighY = avg((s) => s.thighY);
  const footY = avg((s) => s.footY);
  const thighLen = Math.max(1e-4, avg((s) => s.thighLen));
  const calfLen = Math.max(1e-4, avg((s) => s.calfLen));

  // Soft-tissue/glute cushion fraction under pelvis when seated
  const FLESH_FRACTION = 0.087;
  const hipHeightM = seatHeightM + FLESH_FRACTION * pelvisY;
  const rawDrop = thighY - hipHeightM;
  // Clamp into Parahuman pelvis.height range [-0.5, 0.6]
  const pelvisHeight = Math.round(Math.max(-0.5, Math.min(0.6, -rawDrop)) * 10000) / 10000;
  const kneeY = footY + calfLen;
  const cosBend = Math.min(1, Math.max(-0.2, (hipHeightM - kneeY) / thighLen));
  const rawBendDeg = (Math.acos(cosBend) * 180) / Math.PI;
  // Clamp into Parahuman leg.raise / knee.bend safe range [0, 120]
  const bendDeg = Math.round(Math.max(0, Math.min(120, rawBendDeg)) * 100) / 100;

  const values = {
    'pelvis.height': pelvisHeight,
    'L.leg.raise': bendDeg,
    'R.leg.raise': bendDeg,
    'L.knee.bend': bendDeg,
    'R.knee.bend': bendDeg,
  };

  const cloned: MotionSpec = structuredClone(spec);
  if (typeof cloned.stance === 'object' && cloned.stance !== null) {
    cloned.stance = {
      ...cloned.stance,
      values: {
        ...(cloned.stance.values ?? {}),
        ...values,
      },
    };
  } else {
    cloned.stance = {
      from: typeof cloned.stance === 'string' && cloned.stance.trim() ? cloned.stance : 'relaxed',
      values: { ...values },
    };
  }

  return {
    spec: cloned,
    seatHeightM,
    hipHeightM: Math.round(hipHeightM * 10000) / 10000,
    pelvisDropM: Math.round(rawDrop * 10000) / 10000,
    bendDeg,
    values,
  };
}
