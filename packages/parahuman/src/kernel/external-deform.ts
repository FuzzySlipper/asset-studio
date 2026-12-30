/**
 * Universal anatomical landmark-driven parametric deformation engine for any `ExternalBodyPack`
 * (MetaHuman LOD0–2, MHR, or custom studio base bodies).
 *
 * Translates all 94 canonical `frame.*`, `body.*`, and `head.*` sliders using the exact same
 * deterministic `deformPoint()` transform for:
 *   - canonical skin positions (`evaluateMorph`),
 *   - multi-LOD render meshes (`low` / `medium` / `high` in `buildSkinGeometry`),
 *   - landmarks & eye centers (`eyeL` / `eyeR`), and
 *   - fitted skeleton rest matrices (`fitSkeleton`),
 * guaranteeing zero eyeball/socket drift and full bone-to-skin alignment across every slider.
 */
import type { Vector3Tuple } from 'three';
import { DEFAULT_PARAMS, type HumanParams } from '../params';
import type { EyePlacement } from './types';

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / (e1 - e0 || 1e-6));
  return t * t * (3 - 2 * t);
};
const gauss = (d: number, sigma: number): number => {
  const s = sigma > 1e-6 ? sigma : 1e-6;
  const r = d / s;
  return Math.exp(-r * r);
};

export interface DistalFingerSpec {
  /** Grounded position of the distal phalanx joint (`*_03_[lr]`). */
  joint: Vector3Tuple;
  /** Unit direction from intermediate joint (`*_02`) through distal joint (`*_03`) toward fingertip. */
  dir: Vector3Tuple;
  /** Approximate distal phalanx length in metres. */
  len: number;
  /** Approximate palmar inward curl direction. */
  curl: Vector3Tuple;
}

export interface BaseBodyMetrics {
  baseMinY: number;
  baseHeightM: number;
  // Grounded (y - baseMinY) canonical landmark coordinates
  ankleY: number;
  kneeY: number;
  hipY: number;
  pelvisY: number;
  waistY: number;
  chestY: number;
  neckY: number;
  headY: number;
  crownY: number;
  headCenterZ: number;
  headH: number;
  headHalfW: number;
  eyeL: Vector3Tuple;
  eyeR: Vector3Tuple;
  eyeY: number;
  eyeX: number;
  eyeZ: number;
  noseTip: Vector3Tuple;
  jaw: Vector3Tuple;
  breastL: Vector3Tuple;
  breastR: Vector3Tuple;
  shoulderL: Vector3Tuple;
  shoulderR: Vector3Tuple;
  elbowL: Vector3Tuple;
  elbowR: Vector3Tuple;
  wristL: Vector3Tuple;
  wristR: Vector3Tuple;
  hipL: Vector3Tuple;
  hipR: Vector3Tuple;
  kneeL: Vector3Tuple;
  kneeR: Vector3Tuple;
  ankleL: Vector3Tuple;
  ankleR: Vector3Tuple;
  toeL: Vector3Tuple;
  toeR: Vector3Tuple;
  fingerTipsL: readonly DistalFingerSpec[];
  fingerTipsR: readonly DistalFingerSpec[];
  baseGenderBias: number;
}

function extractDistalFingers(
  bones: readonly { name: string; world: readonly number[] }[] | undefined,
  baseMinY: number,
  side: 'l' | 'r',
): DistalFingerSpec[] {
  if (!bones?.length) return [];
  const byName = new Map<string, Vector3Tuple>();
  for (const b of bones) {
    if (b.world.length >= 15) {
      byName.set(b.name, [b.world[12]!, b.world[13]! - baseMinY, b.world[14]!]);
    }
  }
  const hand = byName.get(`hand_${side}`);
  const idx01 = byName.get(`index_01_${side}`);
  const pnk01 = byName.get(`pinky_01_${side}`);
  // Approximate palmar curl normal (points toward palm interior / downward in A/T pose)
  let pnx = side === 'l' ? -0.25 : 0.25;
  let pny = -0.9;
  let pnz = 0.25;
  if (hand && idx01 && pnk01) {
    const a: Vector3Tuple = [idx01[0] - hand[0], idx01[1] - hand[1], idx01[2] - hand[2]];
    const b: Vector3Tuple = [pnk01[0] - hand[0], pnk01[1] - hand[1], pnk01[2] - hand[2]];
    const cx = a[1] * b[2] - a[2] * b[1];
    const cy = a[2] * b[0] - a[0] * b[2];
    const cz = a[0] * b[1] - a[1] * b[0];
    const cl = Math.hypot(cx, cy, cz);
    if (cl > 1e-5) {
      const sign = side === 'l' ? (cy < 0 ? 1 : -1) : (cy < 0 ? 1 : -1);
      pnx = (cx / cl) * sign;
      pny = (cy / cl) * sign;
      pnz = (cz / cl) * sign;
    }
  }
  const pl = Math.hypot(pnx, pny, pnz) || 1;
  const palmCurl: Vector3Tuple = [pnx / pl, pny / pl, pnz / pl];

  const out: DistalFingerSpec[] = [];
  for (const finger of ['thumb', 'index', 'middle', 'ring', 'pinky'] as const) {
    const j2 = byName.get(`${finger}_02_${side}`);
    const j3 = byName.get(`${finger}_03_${side}`);
    if (!j2 || !j3) continue;
    const dx = j3[0] - j2[0], dy = j3[1] - j2[1], dz = j3[2] - j2[2];
    const segLen = Math.hypot(dx, dy, dz);
    if (segLen < 0.004) continue;
    const dir: Vector3Tuple = [dx / segLen, dy / segLen, dz / segLen];
    // Orthogonalize curl against finger axis
    const dDot = palmCurl[0] * dir[0] + palmCurl[1] * dir[1] + palmCurl[2] * dir[2];
    let cx = palmCurl[0] - dir[0] * dDot;
    let cy = palmCurl[1] - dir[1] * dDot;
    let cz = palmCurl[2] - dir[2] * dDot;
    const cl = Math.hypot(cx, cy, cz) || 1;
    out.push({
      joint: j3,
      dir,
      len: Math.max(0.015, Math.min(0.036, segLen * 0.92)),
      curl: [cx / cl, cy / cl, cz / cl],
    });
  }
  return out;
}

export function measureBaseBodyMetrics(
  basePositions: Float32Array,
  skinVerts: number,
  landmarks: Record<string, Vector3Tuple>,
  eyeL: EyePlacement,
  eyeR: EyePlacement,
  basisId: string,
  bones?: readonly { name: string; world: readonly number[] }[],
): BaseBodyMetrics {
  let baseMinY = Infinity;
  let baseMaxY = -Infinity;
  for (let i = 0; i < skinVerts; i++) {
    const y = basePositions[i * 3 + 1];
    if (y < baseMinY) baseMinY = y;
    if (y > baseMaxY) baseMaxY = y;
  }
  const baseHeightM = Math.max(0.5, baseMaxY - baseMinY);
  const g = (pt: Vector3Tuple | undefined, fb: Vector3Tuple): Vector3Tuple =>
    pt ? [pt[0], pt[1] - baseMinY, pt[2]] : fb;

  const ankleL = g(landmarks.ankleL, [0.1, baseHeightM * 0.045, 0]);
  const ankleR = g(landmarks.ankleR, [-0.1, baseHeightM * 0.045, 0]);
  const kneeL = g(landmarks.kneeL, [0.1, baseHeightM * 0.27, 0]);
  const kneeR = g(landmarks.kneeR, [-0.1, baseHeightM * 0.27, 0]);
  const hipL = g(landmarks.hipL, [0.095, baseHeightM * 0.52, 0]);
  const hipR = g(landmarks.hipR, [-0.095, baseHeightM * 0.52, 0]);
  const pelvis = g(landmarks.pelvis, [0, baseHeightM * 0.54, 0]);
  const spine = g(landmarks.spine, [0, baseHeightM * 0.62, 0]);
  const chest = g(landmarks.chest, [0, baseHeightM * 0.74, 0]);
  const neck = g(landmarks.neck, [0, baseHeightM * 0.83, 0]);
  const head = g(landmarks.head, [0, baseHeightM * 0.92, 0]);
  const crown = g(landmarks.crown, [0, baseHeightM, 0]);
  const jaw = g(landmarks.jaw, [0, neck[1] + baseHeightM * 0.03, 0.08]);
  const eL = g(eyeL.center, [0.031, neck[1] + baseHeightM * 0.09, 0.08]);
  const eR = g(eyeR.center, [-0.031, neck[1] + baseHeightM * 0.09, 0.08]);
  const noseTip = g(landmarks.noseTip, [0, (eL[1] + jaw[1]) * 0.52, Math.max(eL[2], eR[2]) + 0.03]);
  const shoulderL = g(landmarks.shoulderL, [0.16, baseHeightM * 0.80, 0]);
  const shoulderR = g(landmarks.shoulderR, [-0.16, baseHeightM * 0.80, 0]);
  const elbowL = g(landmarks.elbowL, [0.30, baseHeightM * 0.67, 0]);
  const elbowR = g(landmarks.elbowR, [-0.30, baseHeightM * 0.67, 0]);
  const wristL = g(landmarks.wristL, [0.42, baseHeightM * 0.58, 0.08]);
  const wristR = g(landmarks.wristR, [-0.42, baseHeightM * 0.58, 0.08]);
  const toeL = g(landmarks.toeL, [0.12, 0.01, 0.12]);
  const toeR = g(landmarks.toeR, [-0.12, 0.01, 0.12]);
  const breastL = g(landmarks.breastL, [0.075, chest[1] + 0.02, chest[2] + 0.11]);
  const breastR = g(landmarks.breastR, [-0.075, chest[1] + 0.02, chest[2] + 0.11]);

  const headH = Math.max(0.14, crown[1] - jaw[1]);
  const headHalfW = headH * 0.38;

  return {
    baseMinY,
    baseHeightM,
    ankleY: (ankleL[1] + ankleR[1]) * 0.5,
    kneeY: (kneeL[1] + kneeR[1]) * 0.5,
    hipY: (hipL[1] + hipR[1]) * 0.5,
    pelvisY: pelvis[1],
    waistY: Math.max(pelvis[1] + 0.05, Math.min(chest[1] - 0.05, (pelvis[1] + chest[1]) * 0.52)),
    chestY: chest[1],
    neckY: neck[1],
    headY: head[1],
    crownY: crown[1],
    headCenterZ: head[2],
    headH,
    headHalfW,
    eyeL: eL,
    eyeR: eR,
    eyeY: (eL[1] + eR[1]) * 0.5,
    eyeX: Math.abs(eL[0] - eR[0]) * 0.5,
    eyeZ: (eL[2] + eR[2]) * 0.5,
    noseTip,
    jaw,
    breastL,
    breastR,
    shoulderL,
    shoulderR,
    elbowL,
    elbowR,
    wristL,
    wristR,
    hipL,
    hipR,
    kneeL,
    kneeR,
    ankleL,
    ankleR,
    toeL,
    toeR,
    fingerTipsL: extractDistalFingers(bones, baseMinY, 'l'),
    fingerTipsR: extractDistalFingers(bones, baseMinY, 'r'),
    // MetaHuman archetype base is neutral/feminine (~0.35), synthetic bases ~0.5
    baseGenderBias: basisId === 'metahuman' ? 0.35 : 0.5,
  };
}

export interface ExternalDeformContext {
  gnm: boolean;
  m: BaseBodyMetrics;
  params: HumanParams;
  // Vertical piecewise-linear knot arrays (strictly increasing in Y)
  yIn: number[];
  yOut: number[];
  warpedNeckY: number;
  headScale: number;
  // Effective macro-derived offsets
  genderDelta: number; // -1 (fem) .. +1 (masc)
  muscleEff: number;
  fatEff: number;
  ageDelta: number;
  bustVol: number;
  // Arm segment multipliers
  upperArmScale: number;
  forearmScale: number;
  // Final uniform stature normalization (filled after canonical skin pass)
  finalMinY: number;
  finalScale: number;
  targetHeightM: number;
}

const ARCHETYPE_MACROS: Record<
  string,
  { muscle?: number; fat?: number; sh?: number; hip?: number; waist?: number; head?: number }
> = {
  neutral: {},
  'heroic-warrior': { muscle: 0.45, sh: 0.08, waist: -0.05, head: -0.03 },
  'stout-innkeeper': { fat: 0.42, waist: 0.12, hip: 0.08, sh: 0.04 },
  soldier: { muscle: 0.25, sh: 0.04, waist: -0.03 },
  'heroic-dancer': { muscle: 0.12, fat: -0.18, waist: -0.08, hip: 0.04 },
  'heroic-fae': { fat: -0.22, sh: -0.05, waist: -0.08, head: 0.03 },
  'agile-rogue': { muscle: 0.15, fat: -0.15, sh: 0.02, waist: -0.05 },
};

export interface ExternalDeformOptions {
  gnm?: boolean;
  /** Skip analytic gender approximation when native scanned male/female targets drive `body.gender`. */
  hasNativeGender?: boolean;
  /** Skip analytic fat approximation when native scanned slim/heavy targets drive `body.fat`. */
  hasNativeFat?: boolean;
}

// Measured on the GNM surface with one control at a time. These gains
// affect only analytic deltas, never the stored slider or fitted identity.
// Keep cranium controls separate from local feature adjustments.
const GNM_GAIN = {
  'frame.torsoLength': 1.45, 'frame.lowerTorsoLength': 1.5, 'frame.upperTorsoLength': 1.5,
  'body.shoulderWidth': 0.75, 'body.glutes': 0.6, 'body.fingerGirth': 0.45,
  'body.armFat': 2.4, 'body.upperArmMuscle': 2.4, 'body.forearmMuscle': 1.6,
  'body.deltoids': 1.8, 'body.pectorals': 1.4, 'body.lats': 1.65, 'body.heroicMuscle': 1.5,
  'body.thighMuscle': 1.35, 'body.calfMuscle': 1.5, 'body.legFat': 1.7,
  'head.eyeSpacing': 2.8, 'head.eyeSize': 2.3, 'head.mouthWidth': 4, 'head.noseWidth': 3,
  'head.jawWidth': 1.3, 'head.chin': 1.35, 'head.cheekbones': 0.65, 'head.maturity': 1.5,
};
function gnmDeltas(params: HumanParams): HumanParams {
  const adjusted = { ...params };
  for (const id of Object.keys(GNM_GAIN) as (keyof typeof GNM_GAIN)[]) {
    const base = DEFAULT_PARAMS[id];
    adjusted[id] = base + ((params[id] ?? base) - base) * GNM_GAIN[id];
  }
  return adjusted;
}

export function createExternalDeformContext(
  m: BaseBodyMetrics,
  params: HumanParams,
  options: ExternalDeformOptions = {},
): ExternalDeformContext {
  const gnm = options.gnm === true;
  if (gnm) params = gnmDeltas(params);
  const arch = ARCHETYPE_MACROS[params['body.archetype'] ?? 'neutral'] ?? {};
  const gender = clamp01(params['body.gender'] ?? 0.5);
  const genderDelta = options.hasNativeGender ? 0 : (gender - m.baseGenderBias) * 1.45;
  const ageDelta = ((params['body.age'] ?? 0.5) - 0.5) * 2;
  const muscleEff = clamp((params['body.muscle'] ?? 0.5) - 0.5 + (params['body.heroicMuscle'] ?? 0) * 0.75 + (arch.muscle ?? 0), -0.6, 1.4);
  const fatEff = options.hasNativeFat
    ? 0
    : clamp((params['body.fat'] ?? 0.25) - 0.25 + (arch.fat ?? 0) + Math.max(0, ageDelta) * 0.08, -0.4, 1.1);
  const propDelta = (params['body.proportions'] ?? 0.5) - 0.5;
  const bustVol =
    (params['body.chestShape'] ?? 0.18) -
    0.18 +
    (params['body.hourglass'] ?? 0) * 0.35 -
    (options.hasNativeGender ? 0 : Math.max(0, genderDelta) * 0.22);

  // Vertical segment length multipliers (piecewise-linear Y warp)
  const legM = clamp(params['frame.legLength'] ?? 1, 0.85, 1.15) * (1 + propDelta * 0.04);
  const shinM = legM * clamp(params['frame.shinLength'] ?? 1, 0.85, 1.15);
  const thighM = legM * clamp(params['frame.thighLength'] ?? 1, 0.85, 1.15);
  const pelvisM = clamp(params['frame.pelvisHeight'] ?? 1, 0.85, 1.15);
  const torsoM = clamp(params['frame.torsoLength'] ?? 1, 0.85, 1.15);
  const lowTorsoM = torsoM * clamp(params['frame.lowerTorsoLength'] ?? 1, 0.85, 1.15);
  const upTorsoM = torsoM * clamp(params['frame.upperTorsoLength'] ?? 1, 0.85, 1.15);
  const neckM = clamp(params['frame.neckLength'] ?? 1, 0.80, 1.20);

  // Ensure strictly monotone base knots
  const k0 = 0;
  const k1 = Math.max(k0 + 0.02, m.ankleY);
  const k2 = Math.max(k1 + 0.05, m.kneeY);
  const k3 = Math.max(k2 + 0.05, m.hipY);
  const k4 = Math.max(k3 + 0.02, m.pelvisY);
  const k5 = Math.max(k4 + 0.04, m.waistY);
  const k6 = Math.max(k5 + 0.05, m.chestY);
  const k7 = Math.max(k6 + 0.04, m.neckY);
  const k8 = Math.max(k7 + 0.08, m.crownY);

  const yIn = [k0, k1, k2, k3, k4, k5, k6, k7, k8];
  const yOut = [0];
  const segM = [1.0, shinM, thighM, pelvisM, lowTorsoM, upTorsoM, neckM, 1.0];
  for (let i = 0; i < segM.length; i++) {
    yOut.push(yOut[i] + (yIn[i + 1] - yIn[i]) * segM[i]);
  }

  if (gnm) {
    // On GNM pelvis and hip are almost coincident. Move the whole block
    // and the waist landmark within the neighboring spans, even when
    // several length controls are at their limits together.
    const hipShift = clamp((pelvisM - 1) * m.baseHeightM * 0.15,
      -0.25 * (yOut[3] - yOut[2]), 0.35 * (yOut[5] - yOut[4]));
    yOut[3] += hipShift;
    yOut[4] += hipShift;
    yOut[5] += clamp(((params['body.waistHeight'] ?? 0.5) - 0.5) * m.baseHeightM * 0.043,
      -0.35 * (yOut[5] - yOut[4]), 0.35 * (yOut[6] - yOut[5]));
  }

  const headScale = clamp(
    (params['frame.headSize'] ?? 1) * (1 - propDelta * 0.06 + (arch.head ?? 0)),
    0.80,
    1.22,
  );
  const armM = clamp(params['frame.armLength'] ?? 1, 0.85, 1.15);
  const upperArmScale = armM * clamp(params['frame.upperArmLength'] ?? 1, 0.85, 1.15);
  const forearmScale = armM * clamp(params['frame.forearmLength'] ?? 1, 0.85, 1.15);

  const targetHeightM = clamp(params['frame.height'] ?? m.baseHeightM, 0.95, 2.60);

  return {
    gnm,
    m,
    params,
    yIn,
    yOut,
    warpedNeckY: yOut[7],
    headScale,
    genderDelta,
    muscleEff,
    fatEff,
    ageDelta,
    bustVol,
    upperArmScale,
    forearmScale,
    finalMinY: 0,
    finalScale: targetHeightM / m.baseHeightM,
    targetHeightM,
  };
}

function warpY(ctx: ExternalDeformContext, y: number): number {
  const { yIn, yOut } = ctx;
  if (y <= yIn[0]) return yOut[0] + (y - yIn[0]);
  const last = yIn.length - 1;
  if (y >= yIn[last]) return yOut[last] + (y - yIn[last]);
  for (let i = 0; i < last; i++) {
    if (y <= yIn[i + 1]) {
      const t = (y - yIn[i]) / (yIn[i + 1] - yIn[i] || 1e-6);
      return yOut[i] + (yOut[i + 1] - yOut[i]) * t;
    }
  }
  return y;
}

/** Project a point onto segment AB, returning parameter `t` (unclamped) and perpendicular offset `(dx, dy, dz)`. */
function projectOnSegment(
  px: number,
  py: number,
  pz: number,
  a: Vector3Tuple,
  b: Vector3Tuple,
): { t: number; rx: number; ry: number; rz: number; rDist: number; segLen: number } {
  const vx = b[0] - a[0], vy = b[1] - a[1], vz = b[2] - a[2];
  const len2 = vx * vx + vy * vy + vz * vz || 1e-6;
  const t = ((px - a[0]) * vx + (py - a[1]) * vy + (pz - a[2]) * vz) / len2;
  const tc = clamp01(t);
  const cx = a[0] + vx * tc;
  const cy = a[1] + vy * tc;
  const cz = a[2] + vz * tc;
  const rx = px - cx, ry = py - cy, rz = pz - cz;
  return { t, rx, ry, rz, rDist: Math.hypot(rx, ry, rz), segLen: Math.sqrt(len2) };
}

/**
 * Evaluate the pre-stature deformed position (grounded coordinates, before `finalMinY` & `finalScale`).
 */
export function deformPointPreScale(
  ctx: ExternalDeformContext,
  rawX: number,
  rawY: number,
  rawZ: number,
  region: number,
  isEyeCenter = false,
): Vector3Tuple {
  const { m, params } = ctx;
  const arch = ARCHETYPE_MACROS[params['body.archetype'] ?? 'neutral'] ?? {};
  let px = rawX;
  let py = rawY - m.baseMinY;
  let pz = rawZ;

  const isHead = region === 1;
  const isNeck = region === 2;
  const isArmL = region === 3;
  const isArmR = region === 4;
  const isHandL = region === 5;
  const isHandR = region === 6;
  const isLegL = region === 7;
  const isLegR = region === 8;
  const isFootL = region === 9;
  const isFootR = region === 10;
  const isArmOrHand = isArmL || isArmR || isHandL || isHandR;
  const isLegOrFoot = isLegL || isLegR || isFootL || isFootR;

  // ── 1. Continuous Head & Facial Sculpt (smooth Y-blend across neck/chin seam) ──
  const headMask =
    isEyeCenter
      ? 1
      : isHead || isNeck
        ? smoothstep(m.neckY - 0.005, m.neckY + 0.065, py)
        : 0;

  if (headMask > 1e-4) {
    const hW = clamp(params['head.width'] ?? 1, 0.82, 1.18);
    const hH = clamp(params['head.height'] ?? 1, 0.84, 1.16);
    const hD = clamp(params['head.depth'] ?? 1, 0.82, 1.18);
    const hBack = (params['head.backDepth'] ?? 1) - 1;
    const hFull = (params['head.fullness'] ?? 0.5) - 0.5 + ctx.fatEff * 0.25;
    const hMat = (params['head.maturity'] ?? 0.5) - 0.5 + ctx.ageDelta * (ctx.gnm ? 0.6 : 0.2);
    const jawW = clamp(params['head.jawWidth'] ?? 1, 0.80, 1.22) * (1 + ctx.genderDelta * 0.05);
    const chinS = (params['head.chin'] ?? 1) - 1;
    const dblChin = clamp01(params['head.doubleChin'] ?? 0);
    const cheek = (params['head.cheekbones'] ?? 0.5) - 0.5 + hMat * 0.2;
    const brow = (params['head.brow'] ?? 0.5) - 0.5 + ctx.genderDelta * 0.25;
    const noseW = (params['head.noseWidth'] ?? 1) - 1;
    const noseL = (params['head.noseLength'] ?? 1) - 1;
    const noseTipS = (params['head.noseTip'] ?? 0.5) - 0.5;
    const eyeSize = (params['head.eyeSize'] ?? 1) - 1;
    const eyeSpace = (params['head.eyeSpacing'] ?? 1) - 1;
    const eyeTilt = ((params['head.eyeTilt'] ?? 0) * Math.PI) / 180;
    const mouthW = (params['head.mouthWidth'] ?? 1) - 1;
    const lipT = (params['head.lipThickness'] ?? 1) - 1;
    const earSize = (params['head.earSize'] ?? 1) - 1;
    const earPoint = clamp01(params['head.earPointed'] ?? 0);

    // 7 face-shape weights
    const sRound = clamp01(params['head.shapeRound'] ?? 0);
    const sOval = clamp01(params['head.shapeOval'] ?? 0);
    const sSquare = clamp01(params['head.shapeSquare'] ?? 0);
    const sRect = clamp01(params['head.shapeRectangular'] ?? 0);
    const sTri = clamp01(params['head.shapeTriangular'] ?? 0);
    const sInvTri = clamp01(params['head.shapeInvertedTriangular'] ?? 0);
    const sDiam = clamp01(params['head.shapeDiamond'] ?? 0);

    const headPivotY = m.eyeY;
    const headPivotZ = m.headCenterZ;
    const dyH = py - headPivotY;
    const dzH = pz - headPivotZ;
    const uY = clamp((py - m.jaw[1]) / m.headH, -0.2, 1.2); // 0=chin, ~0.48=eye, 1=crown

    // Global cranium + face shape envelopes
    const wForehead = gauss(uY - 0.72, 0.24);
    const wCheekBand = gauss(uY - 0.42, 0.22);
    const wJawBand = gauss(uY - 0.14, 0.20);
    const shapeX =
      1 +
      sRound * (0.09 * wCheekBand + 0.05 * wJawBand) +
      sOval * (-0.04 * wJawBand + 0.03 * wForehead) +
      sSquare * (0.11 * wJawBand + 0.06 * wForehead) +
      sRect * (0.07 * wJawBand + 0.05 * wForehead) +
      sTri * (0.12 * wJawBand - 0.08 * wForehead) +
      sInvTri * (-0.11 * wJawBand + 0.09 * wForehead) +
      sDiam * (0.11 * wCheekBand - 0.09 * wJawBand - 0.07 * wForehead);
    const shapeY = 1 - sRound * 0.05 + sOval * 0.04 + sRect * 0.07 - sSquare * 0.03;

    const frontMask = smoothstep(-0.02, 0.04, dzH);
    const backMask = smoothstep(0.02, -0.04, dzH);

    // Cranium width/height/depth + backDepth blended smoothly into upper neck
    const mH = headMask;
    px *= 1 + (hW * shapeX - 1) * mH;
    py = headPivotY + dyH * (1 + (hH * shapeY - 1) * mH);
    pz = headPivotZ + dzH * (1 + (hD + hBack * 0.65 * backMask - 1) * mH);

    if (!isEyeCenter) {
      // Fullness & maturity (cheeks + lower face)
      if (Math.abs(hFull) > 1e-4) {
        const wF = gauss(uY - 0.28, 0.22) * smoothstep(-0.01, 0.06, dzH) * mH;
        px *= 1 + hFull * 0.14 * wF;
        pz += hFull * 0.012 * wF;
      }
      if (Math.abs(hMat) > 1e-4) {
        const wM = gauss(uY - 0.22, 0.18) * frontMask * mH;
        px *= 1 - hMat * 0.06 * wM;
        py -= hMat * 0.004 * gauss(uY - 0.12, 0.14) * mH;
      }

      // Jaw width & chin & double chin
      if (Math.abs(jawW - 1) > 1e-4) {
        const wJ = smoothstep(0.45, 0.08, uY) * smoothstep(-0.04, 0.04, dzH) * mH;
        px *= 1 + (jawW - 1) * wJ;
      }
      if (Math.abs(chinS) > 1e-4) {
        const wC = gauss(rawX, m.headHalfW * 0.42) * gauss(rawY - m.baseMinY - m.jaw[1], m.headH * 0.14) * frontMask * mH;
        pz += chinS * 0.028 * wC;
        py -= chinS * 0.016 * wC;
      }
      if (dblChin > 1e-4) {
        const wDC = gauss(rawX, m.headHalfW * 0.58) * gauss(rawY - m.baseMinY - (m.jaw[1] - 0.01), m.headH * 0.14) * smoothstep(-0.02, 0.06, dzH) * mH;
        py -= dblChin * 0.024 * wDC;
        pz += dblChin * 0.018 * wDC;
      }

      // Cheekbones
      if (Math.abs(cheek) > 1e-4) {
        const wCh =
          gauss(Math.abs(rawX) - m.headHalfW * 0.62, m.headHalfW * 0.34) *
          gauss(rawY - m.baseMinY - (m.eyeY - m.headH * 0.12), m.headH * 0.12) *
          frontMask * mH;
        px += Math.sign(px) * cheek * 0.014 * wCh;
        pz += cheek * 0.012 * wCh;
      }

      // Brow ridge
      if (Math.abs(brow) > 1e-4) {
        const wBr =
          gauss(rawX, m.headHalfW * 0.72) *
          gauss(rawY - m.baseMinY - (m.eyeY + m.headH * 0.10), m.headH * 0.08) *
          frontMask * mH;
        pz += brow * 0.014 * wBr;
        py -= brow * 0.004 * wBr;
      }

      // Nose (width, length, tip)
      if (Math.abs(noseW) > 1e-4 || Math.abs(noseL) > 1e-4 || Math.abs(noseTipS) > 1e-4) {
        const dNoseX = rawX;
        const dNoseY = rawY - m.baseMinY - m.noseTip[1];
        const dNoseZ = rawZ - m.noseTip[2];
        const wNose = gauss(dNoseX, 0.024) * gauss(dNoseY, 0.028) * smoothstep(-0.045, -0.005, dNoseZ) * mH;
        const wTip = gauss(dNoseX, 0.016) * gauss(dNoseY, 0.016) * smoothstep(-0.025, 0.0, dNoseZ) * mH;
        px += rawX * noseW * 0.45 * wNose;
        py -= noseL * 0.018 * wNose;
        pz += noseL * 0.014 * wTip;
        py += noseTipS * 0.012 * wTip;
        pz += noseTipS * 0.014 * wTip;
      }

      // Eye socket size, spacing & tilt
      if (Math.abs(eyeSize) > 1e-4 || Math.abs(eyeSpace) > 1e-4 || Math.abs(eyeTilt) > 1e-4) {
        const side = rawX >= 0 ? 1 : -1;
        const eRef = side > 0 ? m.eyeL : m.eyeR;
        const ex = rawX - eRef[0];
        const ey = rawY - m.baseMinY - eRef[1];
        const ez = rawZ - eRef[2];
        const wEye = gauss(ex, 0.022) * gauss(ey, 0.018) * smoothstep(-0.03, 0.005, ez) * mH;
        if (Math.abs(eyeSpace) > 1e-4) {
          px += side * eyeSpace * m.eyeX * 0.28 * wEye;
        }
        if (Math.abs(eyeSize) > 1e-4) {
          px += ex * eyeSize * 0.32 * wEye;
          py += ey * eyeSize * 0.45 * wEye;
        }
        if (Math.abs(eyeTilt) > 1e-4) {
          const ang = side * eyeTilt * wEye;
          const ca = Math.cos(ang), sa = Math.sin(ang);
          const rx = ex * ca - ey * sa - ex;
          const ry = ex * sa + ey * ca - ey;
          px += rx;
          py += ry;
        }
      }

      // Mouth, lips & fantasy underbite (prognathous lower jaw + heavy overhanging brow ridge)
      const underbite = clamp01(params['head.underbite'] ?? 0);
      const emaciatedHead = clamp01(params['body.emaciated'] ?? 0);
      const bruteHead = clamp01(params['body.bruteBulk'] ?? 0);
      if (Math.abs(mouthW) > 1e-4 || Math.abs(lipT) > 1e-4 || underbite > 1e-4) {
        const mouthY = m.jaw[1] + (m.noseTip[1] - m.jaw[1]) * 0.46;
        const mouthZ = m.noseTip[2] - 0.018;
        const dmy = rawY - m.baseMinY - mouthY;
        const dmz = rawZ - mouthZ;
        const wMouth = gauss(rawX, 0.036) * gauss(dmy, 0.016) * smoothstep(-0.035, 0.0, dmz) * mH;
        px += rawX * mouthW * 0.35 * wMouth;
        py += dmy * lipT * 0.55 * wMouth;
        pz += lipT * 0.008 * wMouth;
        if (underbite > 1e-4) {
          const wJawPro = gauss(rawX, 0.066) * gauss(rawY - m.baseMinY - (m.jaw[1] + 0.016), 0.038) * smoothstep(-0.045, 0.015, dmz) * mH;
          pz += underbite * 0.025 * wJawPro;
          py -= underbite * 0.006 * wJawPro;
          px += rawX * underbite * 0.19 * wJawPro;
          // Heavy overhanging supraorbital brow ridge matching MPFB underbite target
          const wUnderBrow =
            gauss(rawX, m.headHalfW * 0.78) *
            gauss(rawY - m.baseMinY - (m.eyeY + m.headH * 0.095), m.headH * 0.075) *
            frontMask * mH;
          pz += underbite * 0.016 * wUnderBrow;
          py -= underbite * 0.004 * wUnderBrow;
        }
      }

      // Fantasy facial hollows (emaciated cheeks & sunken temples) and heavy brute mandible
      if (emaciatedHead > 1e-4) {
        const wHollowCheek =
          gauss(Math.abs(rawX) - m.headHalfW * 0.60, m.headHalfW * 0.28) *
          gauss(rawY - m.baseMinY - (m.eyeY - m.headH * 0.24), m.headH * 0.13) *
          frontMask * mH;
        px -= Math.sign(rawX || 1) * emaciatedHead * 0.010 * wHollowCheek;
        pz -= emaciatedHead * 0.005 * wHollowCheek;
        const wTemple =
          smoothstep(m.headHalfW * 0.58, m.headHalfW * 0.88, Math.abs(rawX)) *
          gauss(rawY - m.baseMinY - (m.eyeY + m.headH * 0.09), m.headH * 0.11) *
          smoothstep(-0.02, 0.04, dzH) * mH;
        px -= Math.sign(rawX || 1) * emaciatedHead * 0.007 * wTemple;
      }
      if (bruteHead > 1e-4) {
        const wBruteJaw = smoothstep(0.42, 0.06, uY) * smoothstep(-0.04, 0.04, dzH) * mH;
        px *= 1 + bruteHead * 0.09 * wBruteJaw;
      }

      // Ears (size + pointed elf/fae helix)
      if (Math.abs(earSize) > 1e-4 || earPoint > 1e-4) {
        const side = rawX >= 0 ? 1 : -1;
        const earBaseX = side * m.headHalfW * 0.92;
        const earBaseY = (m.eyeY + m.noseTip[1]) * 0.5;
        const earBaseZ = m.headCenterZ - 0.005;
        const isOut = smoothstep(m.headHalfW * 0.68, m.headHalfW * 0.98, Math.abs(rawX));
        const wEar = isOut * gauss(rawY - m.baseMinY - earBaseY, 0.042) * gauss(rawZ - earBaseZ, 0.038) * mH;
        if (wEar > 1e-4) {
          if (Math.abs(earSize) > 1e-4) {
            px += (rawX - earBaseX) * earSize * 0.72 * wEar + side * earSize * 0.007 * wEar;
            py += (rawY - m.baseMinY - earBaseY) * earSize * 0.58 * wEar;
            pz += (rawZ - earBaseZ) * earSize * 0.58 * wEar;
          }
          if (earPoint > 1e-4) {
            const upperEar = smoothstep(earBaseY - 0.015, earBaseY + 0.030, rawY - m.baseMinY);
            const wTip = wEar * upperEar;
            px += side * earPoint * 0.025 * wTip;
            py += earPoint * 0.020 * wTip;
            pz -= earPoint * 0.014 * wTip;
          }
        }
      }
    } else {
      // Eye center follows head.eyeSpacing in exact lockstep with orbital socket
      const side = rawX >= 0 ? 1 : -1;
      px += side * eyeSpace * m.eyeX * 0.28;
    }
  }

  // ── 2. Neck, Torso, Bust & Limb Sculpt (continuous across armpit & hip seams) ──
  if (!isEyeCenter && headMask < 0.999) {
    const bodyMask = 1 - headMask;
    const hourglass = clamp01(params['body.hourglass'] ?? 0);
    const shWidth = clamp(params['body.shoulderWidth'] ?? 1, 0.80, 1.25) * (1 + ctx.genderDelta * 0.06 + ctx.muscleEff * 0.06 + (arch.sh ?? 0));
    const chWidth = clamp(params['body.chestWidth'] ?? 1, 0.80, 1.25) * (1 + ctx.genderDelta * 0.05 + ctx.muscleEff * 0.06 + ctx.fatEff * 0.08);
    const chDepth = clamp(params['body.chestDepth'] ?? 1, 0.80, 1.25) * (1 + ctx.muscleEff * 0.05 + ctx.fatEff * 0.09);
    const waistW = clamp(params['body.waistWidth'] ?? 1, 0.78, 1.32) * (1 + ctx.genderDelta * 0.04 - hourglass * 0.14 - ctx.muscleEff * 0.04 + ctx.fatEff * 0.22 + (arch.waist ?? 0));
    const waistShift = ctx.gnm ? 0 : ((params['body.waistHeight'] ?? 0.5) - 0.5) * 0.08 * m.baseHeightM;
    const effWaistY = m.waistY + waistShift;
    const hipW = clamp(params['body.hipWidth'] ?? 1, 0.80, 1.25) * (1 - ctx.genderDelta * 0.05 + hourglass * 0.09 + ctx.fatEff * 0.16 + (arch.hip ?? 0));
    const hipD = clamp(params['body.hipDepth'] ?? 1, 0.80, 1.25) * (1 + ctx.fatEff * 0.15);
    const shSlope = (params['body.shoulderSlope'] ?? 0.5) - 0.5;
    const belly = clamp01(params['body.belly'] ?? 0.08) - 0.08 + ctx.fatEff * 0.45;
    const glutes = (params['body.glutes'] ?? 0.42) - 0.42 + ctx.fatEff * 0.25 + ctx.muscleEff * 0.15;
    const stomachTone = (params['body.stomachTone'] ?? 0.5) - 0.5;
    const pecs = (params['body.pectorals'] ?? 0.5) - 0.5 + ctx.muscleEff * 0.45;
    const lats = (params['body.lats'] ?? 0.5) - 0.5 + ctx.muscleEff * 0.45;
    const delts = (params['body.deltoids'] ?? 0.5) - 0.5 + ctx.muscleEff * 0.45;
    const hunch = clamp01(params['body.hunch'] ?? 0);
    const bruteBulk = clamp01(params['body.bruteBulk'] ?? 0);
    const emaciated = clamp01(params['body.emaciated'] ?? 0);

    // Purely spatial continuous shoulder-width & shoulder-slope field across BOTH upper torso and arms (zero armpit step!)
    // At the 0:3/0:4 armpit seam (|x| <= shX * 1.16), `armOut` is 0 so both sides evaluate the exact same smooth Gaussian.
    // Vertical guard (`py > hipY - 0.35`) ensures wide-stance feet/toes at y≈0 never trigger `armOut`.
    const shX = Math.max(0.11, Math.abs(m.shoulderL[0]));
    const armOut = smoothstep(shX * 1.16, shX * 1.56, Math.abs(rawX)) * smoothstep(m.hipY - 0.35, m.hipY - 0.10, py);
    const upperTorsoYMask = Math.max(gauss(py - m.shoulderL[1], m.baseHeightM * 0.11), armOut);
    const lateralMask = smoothstep(0.04, shX, Math.abs(rawX));
    const torsoArmFade = 1 - armOut;
    const shCarry = upperTorsoYMask * lateralMask * bodyMask;
    if (shCarry > 1e-4) {
      const fantasyShOut = bruteBulk * 0.034 - emaciated * 0.016;
      px += Math.sign(rawX) * ((shWidth - 1) * shX * 0.92 + fantasyShOut) * shCarry;
      py -= shSlope * 0.042 * shCarry;
    }

    // Fantasy silhouette sculpts: dorsal hunch hump, ogre/orc brute bulk (barrel torso + bull traps), skeletal emaciation
    if (hunch > 1e-4) {
      const wBackHunch = gauss(py - (m.chestY + 0.06), m.baseHeightM * 0.11) * gauss(rawX, 0.22) * bodyMask;
      const backOnly = smoothstep(0.02, -0.05, rawZ - m.headCenterZ);
      pz -= hunch * 0.052 * wBackHunch * backOnly;
      py += hunch * 0.036 * wBackHunch * backOnly;
    }
    if (bruteBulk > 1e-4 || emaciated > 1e-4) {
      const bulkNet = bruteBulk * 0.22 - emaciated * 0.16;
      const wTorsoBulk = torsoArmFade * gauss(py - (m.chestY * 0.65 + m.waistY * 0.35), m.baseHeightM * 0.22) * bodyMask;
      px *= 1 + bulkNet * wTorsoBulk;
      pz = m.headCenterZ + (pz - m.headCenterZ) * (1 + bulkNet * 0.92 * wTorsoBulk);
      // Hulking brute trapezius & upper-back mass
      if (bruteBulk > 1e-4) {
        const wTrap =
          torsoArmFade *
          gauss(py - (m.shoulderL[1] + 0.035), m.baseHeightM * 0.045) *
          smoothstep(shX * 1.15, shX * 0.35, Math.abs(rawX)) *
          bodyMask;
        py += bruteBulk * 0.036 * wTrap;
        pz -= bruteBulk * 0.020 * wTrap * smoothstep(0.02, -0.04, rawZ - m.headCenterZ);
      }
      // Sunken front abdomen for skeletal emaciation
      if (emaciated > 1e-4) {
        const wHollowAb =
          torsoArmFade *
          gauss(py - m.waistY, m.baseHeightM * 0.085) *
          gauss(rawX, 0.11) *
          smoothstep(0.02, 0.10, rawZ - m.headCenterZ) *
          bodyMask;
        pz -= emaciated * 0.020 * wHollowAb;
      }
    }

    // Continuous deltoid cap across outer shoulder/upper-arm transition
    if (Math.abs(delts) > 1e-4 && (region === 0 || isArmL || isArmR)) {
      const side = rawX >= 0 ? 1 : -1;
      const sh = side > 0 ? m.shoulderL : m.shoulderR;
      const wD = gauss(Math.hypot(rawX - sh[0], py - sh[1], rawZ - sh[2]), 0.075) * smoothstep(shX * 0.65, shX * 0.95, Math.abs(rawX));
      if (wD > 1e-4) {
        px += side * delts * 0.020 * wD;
        py += delts * 0.010 * wD;
        pz += (rawZ - sh[2]) * delts * 0.16 * wD;
      }
    }

    // Continuous neck field across torso (region 0), neck (region 2), and lower head (region 1) — zero neck/chest seam!
    if (region === 0 || isNeck || isHead) {
      const nGirth =
        clamp(params['body.neckGirth'] ?? 1, 0.80, 1.25) *
        (1 + ctx.genderDelta * 0.06 + ctx.muscleEff * 0.06 + ctx.fatEff * 0.08 + bruteBulk * 0.22 - emaciated * 0.18);
      const nW = clamp(params['body.neckWidth'] ?? 1, 0.80, 1.25) * nGirth;
      const nD = clamp(params['body.neckDepth'] ?? 1, 0.80, 1.25) * nGirth;
      const nape = (params['body.nape'] ?? 0.5) - 0.5;
      const wN = gauss(py - m.neckY, m.baseHeightM * 0.05) * gauss(rawX, 0.095) * bodyMask;
      if (wN > 1e-4) {
        px *= 1 + (nW - 1) * wN;
        pz = m.headCenterZ + (pz - m.headCenterZ) * (1 + (nD - 1) * wN);
        if (Math.abs(nape) > 1e-4 && pz < m.headCenterZ) {
          pz -= nape * 0.022 * wN;
        }
      }
    }

    // Continuous torso/pelvis/waist/belly/glutes field across torso (0), upper arms (3/4 via torsoArmFade), and upper legs (7/8)
    if (region === 0 || isLegL || isLegR || isArmL || isArmR) {
      const wHip = torsoArmFade * gauss(py - m.pelvisY, m.baseHeightM * 0.11);
      const wWaist = torsoArmFade * gauss(py - effWaistY, m.baseHeightM * 0.085);
      const wChest = torsoArmFade * gauss(py - m.chestY, m.baseHeightM * 0.095);
      const torsoMidZ = m.headCenterZ;

      const xScale =
        1 +
        (hipW - 1) * wHip +
        (waistW - 1) * wWaist +
        (chWidth - 1) * wChest;
      const zScale =
        1 +
        (hipD - 1) * wHip +
        (waistW - 1) * 0.65 * wWaist +
        (chDepth - 1) * wChest;
      px *= xScale;
      pz = torsoMidZ + (pz - torsoMidZ) * zScale;

      if (torsoArmFade > 1e-4) {
        // Belly & stomach tone (anterior lower torso, fades smoothly onto upper front thigh)
        const bellyY = (m.pelvisY + effWaistY) * 0.5;
        if (Math.abs(belly) > 1e-4 || Math.abs(stomachTone) > 1e-4) {
          const wB = torsoArmFade * gauss(py - bellyY, m.baseHeightM * 0.085) * gauss(rawX, 0.14) * smoothstep(0.0, 0.08, rawZ);
          pz += belly * 0.085 * wB - stomachTone * 0.022 * wB;
        }

        // Glutes (posterior pelvis, fades smoothly onto upper rear thigh)
        if (Math.abs(glutes) > 1e-4) {
          const wG = torsoArmFade * gauss(py - (m.pelvisY - 0.02), m.baseHeightM * 0.09) * gauss(rawX, 0.17) * smoothstep(0.0, -0.07, rawZ);
          pz -= glutes * 0.055 * wG;
          px *= 1 + glutes * 0.06 * wG;
        }
      }

      // Pectorals (upper anterior chest)
      if (Math.abs(pecs) > 1e-4 && wChest > 1e-4) {
        const wP = gauss(py - (m.breastL[1] + 0.03), m.baseHeightM * 0.060) * gauss(rawX, 0.13) * smoothstep(0.02, 0.09, rawZ) * torsoArmFade;
        pz += pecs * 0.024 * wP;
      }

      // Lats (lateral mid-upper back, fades smoothly before arm cylinder)
      if (Math.abs(lats) > 1e-4) {
        const wL = gauss(py - (m.chestY - 0.01), m.baseHeightM * 0.085) * smoothstep(0.06, 0.13, Math.abs(rawX)) * torsoArmFade * smoothstep(0.04, -0.06, rawZ);
        px += Math.sign(px) * lats * 0.024 * wL;
        pz -= lats * 0.012 * wL;
      }

      // Bust sculpt anchored to the real measured breastL/breastR apex (generous natural range, smooth slope!)
      if (region === 0) {
        const bustLift = (params['body.bustLift'] ?? 0.5) - 0.5;
        const bustSpace = (params['body.bustSpacing'] ?? 0.5) - 0.5;
        const bustPoint = (params['body.bustPoint'] ?? 0.5) - 0.5;
        const bustVert = (params['body.bustVertical'] ?? 0.5) - 0.5;
        const bustRoot = (params['body.bustRootBlend'] ?? 0.5) - 0.5;
        const nipProj = (params['body.nippleProjection'] ?? 0.35) - 0.35;
        const mascFlat = Math.max(0, ctx.genderDelta) * (1 - clamp01((params['body.chestShape'] ?? 0.18) * 1.4));
        if (
          Math.abs(ctx.bustVol) > 1e-4 ||
          mascFlat > 1e-4 ||
          Math.abs(bustLift) > 1e-4 ||
          Math.abs(bustSpace) > 1e-4 ||
          Math.abs(bustPoint) > 1e-4 ||
          Math.abs(bustVert) > 1e-4 ||
          Math.abs(bustRoot) > 1e-4 ||
          Math.abs(nipProj) > 1e-4
        ) {
          const side = rawX >= 0 ? 1 : -1;
          const bRef = side > 0 ? m.breastL : m.breastR;
          const rootS = 1 + bustRoot * 0.25;
          const bx = rawX - bRef[0];
          const by = py - (bRef[1] + bustVert * 0.028);
          const bz = rawZ - bRef[2];
          // Broad front-chest mask + wide dome sigmas keep edge stretch smooth even at chestShape=1.0
          const frontBust = smoothstep(-0.125, -0.005, bz) * smoothstep(shX * 1.08, shX * 0.65, Math.abs(rawX));
          const wDome = gauss(bx / (0.082 * rootS), 1) * gauss((by + 0.010) / (0.084 * rootS), 1) * frontBust;
          const wLower = gauss(bx / (0.076 * rootS), 1) * gauss((by + 0.032) / (0.064 * rootS), 1) * frontBust;
          const wNip = gauss(Math.hypot(bx, by), 0.028) * frontBust;
          if (wDome > 1e-4) {
            const flatPull = mascFlat * 0.048;
            // Generous natural projection + subtle lower-pole fullness & lateral cleavage contour
            const projZ = ctx.bustVol * 0.095 - flatPull;
            pz += projZ * wDome + Math.max(0, ctx.bustVol) * 0.022 * wLower + bustPoint * 0.022 * wNip + nipProj * 0.012 * wNip;
            py += (bustLift * 0.030 + bustVert * 0.022 + flatPull * 0.35) * wDome - Math.max(0, ctx.bustVol) * 0.020 * wLower;
            px += (side * (bustSpace * 0.022 + Math.max(0, ctx.bustVol) * 0.015) + bx * bustRoot * 0.14) * wDome;
          }
        }
      }
    }

    if (isArmOrHand) {
      const side = isArmL || isHandL ? 1 : -1;
      const sh = side > 0 ? m.shoulderL : m.shoulderR;
      const el = side > 0 ? m.elbowL : m.elbowR;
      const wr = side > 0 ? m.wristL : m.wristR;
      const wristG = clamp(params['body.wristGirth'] ?? 1, 0.80, 1.25);

      // Continuous wrist girth field across BOTH lower arm and proximal hand (zero wrist step!)
      if (Math.abs(wristG - 1) > 1e-4) {
        const dWr = Math.hypot(rawX - wr[0], py - wr[1], rawZ - wr[2]);
        const wWr = gauss(dWr, 0.048);
        if (wWr > 1e-4) {
          const pFa = projectOnSegment(rawX, py, rawZ, el, wr);
          const drWr = (wristG - 1) * wWr;
          px += pFa.rx * drWr;
          py += pFa.ry * drWr;
          pz += pFa.rz * drWr;
        }
      }

      if (isArmL || isArmR) {
        const armGirth =
          clamp(params['body.armGirth'] ?? 1, 0.80, 1.25) *
          (1 + ctx.fatEff * 0.14 + ctx.muscleEff * 0.10 + bruteBulk * 0.24 - emaciated * 0.16);
        const armFat = (params['body.armFat'] ?? 0.5) - 0.5;
        const upMus = (params['body.upperArmMuscle'] ?? 0.5) - 0.5 + ctx.muscleEff * 0.35 + bruteBulk * 0.28 - emaciated * 0.22;
        const faMus = (params['body.forearmMuscle'] ?? 0.5) - 0.5 + ctx.muscleEff * 0.35 + bruteBulk * 0.34 - emaciated * 0.22;

        const pUp = projectOnSegment(rawX, py, rawZ, sh, el);
        const pFa = projectOnSegment(rawX, py, rawZ, el, wr);
        // Smooth C1 blend across the elbow (zero discrete upper-arm / forearm crease!)
        const wUp = smoothstep(-0.028, 0.028, pFa.rDist - pUp.rDist);
        const wFa = 1 - wUp;
        const tUp = clamp01(pUp.t);
        const tFa = clamp01(pFa.t);
        const baseScale = armGirth + armFat * 0.16;
        const drUp = (clamp(baseScale + upMus * 0.22 * gauss(tUp - 0.52, 0.32), 0.64, 1.56) - 1) * armOut;
        const drFa = (clamp(baseScale + faMus * 0.22 * gauss(tFa - 0.32, 0.32), 0.64, 1.56) - 1) * smoothstep(1.0, 0.78, tFa);
        px += pUp.rx * drUp * wUp + pFa.rx * drFa * wFa;
        py += pUp.ry * drUp * wUp + pFa.ry * drFa * wFa;
        pz += pUp.rz * drUp * wUp + pFa.rz * drFa * wFa;
      } else {
        // Hands & fingers (smooth fade-in from wrist joint so wrist never steps!)
        const handS = clamp((params['body.handSize'] ?? 1) * (1 + bruteBulk * 0.14 - emaciated * 0.07), 0.76, 1.34);
        const finLen = clamp(params['body.fingerLength'] ?? 1, 0.82, 1.20);
        const finGirth = clamp(params['body.fingerGirth'] ?? 1, 0.80, 1.22);
        const claws = clamp01(params['body.handClaws'] ?? 0);

        const hx = rawX - wr[0];
        const hy = py - wr[1];
        const hz = rawZ - wr[2];
        const ax = wr[0] - el[0], ay = wr[1] - el[1], az = wr[2] - el[2];
        const al = Math.hypot(ax, ay, az) || 1;
        const ux = ax / al, uy = ay / al, uz = az / al;
        const along = hx * ux + hy * uy + hz * uz;
        const pxPerp = hx - ux * along;
        const pyPerp = hy - uy * along;
        const pzPerp = hz - uz * along;

        const wristBlend = smoothstep(-0.005, 0.035, along);
        const isFinger = smoothstep(0.065, 0.105, along);
        const effHandS = 1 + (handS - 1) * wristBlend;
        const alongScaled = along * effHandS * (1 + (finLen - 1) * isFinger);
        const perpScale = effHandS * (1 + (finGirth - 1) * isFinger);

        let dnx = ux * (alongScaled - along) + pxPerp * (perpScale - 1);
        let dny = uy * (alongScaled - along) + pyPerp * (perpScale - 1);
        let dnz = uz * (alongScaled - along) + pzPerp * (perpScale - 1);

        if (claws > 1e-4) {
          const digits = side > 0 ? m.fingerTipsL : m.fingerTipsR;
          if (digits.length > 0) {
            // Smooth C1 weighted blend across all five digits with strain-bounded axial elongation (<1.9x edge stretch)
            let wSum = 0;
            let cx = 0, cy = 0, cz = 0;
            for (const dig of digits) {
              const rx = rawX - dig.joint[0];
              const ry = py - dig.joint[1];
              const rz = rawZ - dig.joint[2];
              const proj = rx * dig.dir[0] + ry * dig.dir[1] + rz * dig.dir[2];
              const ppx = rx - dig.dir[0] * proj;
              const ppy = ry - dig.dir[1] * proj;
              const ppz = rz - dig.dir[2] * proj;
              const rDist = Math.hypot(ppx, ppy, ppz);
              const tNorm = proj / dig.len;
              if (tNorm < -1.15 || tNorm > 2.20 || rDist > 0.020) continue;
              const wRad = smoothstep(0.020, 0.008, rDist);
              const wTip = smoothstep(-1.10, 1.05, tNorm);
              if (wRad <= 1e-5 || wTip <= 1e-5) continue;
              const ext = claws * Math.min(0.020, dig.len * 1.05) * wTip;
              const taper = 0.28 * claws * smoothstep(-0.30, 1.00, tNorm);
              const hook = claws * Math.min(0.007, dig.len * 0.34) * wTip * wTip;
              cx += (dig.dir[0] * ext - ppx * taper + dig.curl[0] * hook) * wRad;
              cy += (dig.dir[1] * ext - ppy * taper + dig.curl[1] * hook) * wRad;
              cz += (dig.dir[2] * ext - ppz * taper + dig.curl[2] * hook) * wRad;
              wSum += wRad;
            }
            if (wSum > 1e-5) {
              const norm = 1 / Math.max(1, wSum);
              dnx += cx * norm;
              dny += cy * norm;
              dnz += cz * norm;
            }
          } else {
            const tip = smoothstep(0.105, 0.180, along);
            const clawExt = claws * 0.026 * tip;
            dnx += ux * clawExt - pxPerp * (0.26 * claws * tip);
            dny += uy * clawExt - pyPerp * (0.26 * claws * tip) - claws * 0.010 * tip * tip;
            dnz += uz * clawExt - pzPerp * (0.26 * claws * tip);
          }
        }
        px += dnx;
        py += dny;
        pz += dnz;
      }
    } else if (isLegOrFoot) {
      const side = isLegL || isFootL ? 1 : -1;
      const hi = side > 0 ? m.hipL : m.hipR;
      const kn = side > 0 ? m.kneeL : m.kneeR;
      const an = side > 0 ? m.ankleL : m.ankleR;
      const anGirth = clamp(params['body.ankleGirth'] ?? 1, 0.80, 1.25);

      // Continuous ankle girth across BOTH lower calf and upper foot (zero ankle step!)
      if (Math.abs(anGirth - 1) > 1e-4) {
        const wAnk = gauss(py - m.ankleY, 0.045);
        if (wAnk > 1e-4) {
          const drAnk = (anGirth - 1) * wAnk;
          px += (rawX - an[0]) * drAnk;
          pz += (rawZ - an[2]) * drAnk;
        }
      }

      // Continuous foot sizing smoothly fading in below ankle (zero ankle step!)
      const fSize = clamp(params['body.footSize'] ?? 1, 0.84, 1.18);
      const fWidth = clamp(params['body.footWidth'] ?? 1, 0.84, 1.18) * fSize;
      const fLength = clamp(params['body.footLength'] ?? 1, 0.84, 1.18) * fSize;
      const footFade = smoothstep(m.ankleY + 0.025, m.ankleY - 0.020, py);
      if (footFade > 1e-4 && (Math.abs(fWidth - 1) > 1e-4 || Math.abs(fLength - 1) > 1e-4 || Math.abs(fSize - 1) > 1e-4)) {
        px += (rawX - an[0]) * (fWidth - 1) * footFade;
        pz += (rawZ - an[2]) * (fLength - 1) * footFade;
        py += py * (fSize - 1) * 0.45 * footFade;
      }

      if (isLegL || isLegR) {
        const legGirth =
          clamp(params['body.legGirth'] ?? 1, 0.80, 1.25) *
          (1 + ctx.fatEff * 0.16 + ctx.muscleEff * 0.10 + bruteBulk * 0.20 - emaciated * 0.15);
        const legFat = (params['body.legFat'] ?? 0.5) - 0.5;
        const thGirth = clamp(params['body.thighGirth'] ?? 1, 0.80, 1.25);
        const thMus = (params['body.thighMuscle'] ?? 0.5) - 0.5 + ctx.muscleEff * 0.35 + bruteBulk * 0.20 - emaciated * 0.18;
        const knGirth = clamp(params['body.kneeGirth'] ?? 1, 0.80, 1.25);
        const cfGirth = clamp(params['body.calfGirth'] ?? 1, 0.80, 1.25);
        const cfMus = (params['body.calfMuscle'] ?? 0.5) - 0.5 + ctx.muscleEff * 0.35 + bruteBulk * 0.22 - emaciated * 0.18;
        const valgus = (params['body.legValgus'] ?? 0.5) - 0.5;

        const pTh = projectOnSegment(rawX, py, rawZ, hi, kn);
        const pCf = projectOnSegment(rawX, py, rawZ, kn, an);
        // Smooth C1 blend across the knee (zero discrete thigh / calf seam!)
        const wTh = smoothstep(kn[1] - 0.04, kn[1] + 0.04, py);
        const wCf = 1 - wTh;
        const tTh = clamp01(pTh.t);
        const tCf = clamp01(pCf.t);
        // Crotch/groin seam (`0:7`/`0:8`) reaches down to `hipY - 0.23 * thighLen`; fade leg-only
        // deformation smoothly to 0 strictly below that boundary so pelvis↔thigh NEVER shears!
        const crotchY = m.hipY - (m.hipY - m.kneeY) * 0.24;
        const thighClear = smoothstep(crotchY, crotchY - 0.10, py);
        // Guard medial midline (x -> 0) so inner thighs never cross and self-intersect at the crotch!
        const medialGuard = rawX * side < hi[0] * side ? smoothstep(0.012, 0.055, Math.abs(rawX)) : 1;

        const baseLeg = legGirth + legFat * 0.16;
        const rTh = baseLeg + (thGirth - 1) * gauss(tTh - 0.52, 0.36) + thMus * 0.22 * gauss(tTh - 0.52, 0.34) + (knGirth - 1) * smoothstep(0.75, 1.0, tTh);
        const rCf = baseLeg + (knGirth - 1) * smoothstep(0.25, 0.0, tCf) + (cfGirth - 1) * gauss(tCf - 0.38, 0.35) + cfMus * 0.24 * gauss(tCf - 0.35, 0.32);
        const drTh = (clamp(rTh, 0.64, 1.56) - 1) * thighClear;
        const drCf = (clamp(rCf, 0.64, 1.56) - 1) * smoothstep(1.0, 0.80, tCf);
        px += (pTh.rx * drTh * wTh + pCf.rx * drCf * wCf) * medialGuard;
        pz += pTh.rz * drTh * wTh + pCf.rz * drCf * wCf;

        if (Math.abs(valgus) > 1e-4) {
          const wV = gauss(py - kn[1], m.baseHeightM * 0.14) * thighClear;
          px -= side * valgus * 0.045 * wV;
        }
      }
    }
  }

  // ── 3. Segmental Frame Warping (Vertical chain + Hunch carriage + Head size + Arm segments) ─
  // Let age change carriage while moving the upper skull and eyes together.
  if (ctx.gnm && ctx.ageDelta) {
    pz += ctx.ageDelta * 0.009 * m.baseHeightM * smoothstep(m.waistY, m.neckY, py);
  }
  // Global C1 kyphotic hunch carriage: shifts upper torso, shoulders, arms, neck, head, and eyes
  // forward together in lockstep (zero armpit or eye-socket drift!).
  const hunchGlobal = clamp01(params['body.hunch'] ?? 0);
  if (hunchGlobal > 1e-4) {
    const rawGroundedY = rawY - m.baseMinY;
    const shX = Math.max(0.11, Math.abs(m.shoulderL[0]));
    const armFollow = smoothstep(shX * 1.16, shX * 1.56, Math.abs(rawX)) * smoothstep(m.hipY - 0.35, m.hipY - 0.10, rawGroundedY);
    const effY = isEyeCenter ? m.eyeY : rawGroundedY + (m.shoulderL[1] - rawGroundedY) * armFollow;
    const bendW = isEyeCenter ? 1 : smoothstep(m.waistY - 0.04, m.neckY, effY);
    const headForward = isEyeCenter ? 1 : (1 - armFollow) * smoothstep(m.neckY - 0.03, m.headY, rawGroundedY);
    const hs = m.baseHeightM / 1.78;
    pz += hunchGlobal * (0.072 * bendW + 0.022 * headForward) * hs;
    py -= hunchGlobal * (0.028 * bendW * bendW + 0.012 * headForward) * hs;
  }
  py = warpY(ctx, py);

  // Scale head isotropically around the warped neck pivot using smooth headMask (zero chin seam!)
  if (headMask > 1e-4 && Math.abs(ctx.headScale - 1) > 1e-4) {
    const s = 1 + (ctx.headScale - 1) * headMask;
    px *= s;
    py = ctx.warpedNeckY + (py - ctx.warpedNeckY) * s;
    pz = m.headCenterZ + (pz - m.headCenterZ) * s;
  }

  // Arm segment length warp (upper arm & forearm) — single C1 continuous formula across armpit, elbow, wrist & hand!
  if (isArmOrHand && (Math.abs(ctx.upperArmScale - 1) > 1e-4 || Math.abs(ctx.forearmScale - 1) > 1e-4)) {
    const side = isArmL || isHandL ? 1 : -1;
    const sh = side > 0 ? m.shoulderL : m.shoulderR;
    const el = side > 0 ? m.elbowL : m.elbowR;
    const wr = side > 0 ? m.wristL : m.wristR;
    const shXArm = Math.max(0.11, Math.abs(m.shoulderL[0]));
    const elX = Math.max(shXArm * 1.25, Math.abs(el[0]));
    const wrX = Math.max(elX + 0.04, Math.abs(wr[0]));
    const uVec: Vector3Tuple = [el[0] - sh[0], warpY(ctx, el[1]) - warpY(ctx, sh[1]), el[2] - sh[2]];
    const fVec: Vector3Tuple = [wr[0] - el[0], warpY(ctx, wr[1]) - warpY(ctx, el[1]), wr[2] - el[2]];
    const du = ctx.upperArmScale - 1;
    const df = ctx.forearmScale - 1;
    const absX = Math.abs(rawX);
    const tArm = smoothstep(shXArm * 1.16, elX, absX);
    const tFa = smoothstep(elX, wrX, absX);
    px += uVec[0] * du * tArm + fVec[0] * df * tFa;
    py += uVec[1] * du * tArm + fVec[1] * df * tFa;
    pz += uVec[2] * du * tArm + fVec[2] * df * tFa;
  }

  return [px, py, pz];
}

export function finalizeDeformContext(ctx: ExternalDeformContext, minY: number, maxY: number): void {
  const rawH = Math.max(0.5, maxY - minY);
  ctx.finalMinY = minY;
  ctx.finalScale = ctx.targetHeightM / rawH;
}

export function applyFinalStature(ctx: ExternalDeformContext, pt: Vector3Tuple): Vector3Tuple {
  const s = ctx.finalScale;
  return [pt[0] * s, (pt[1] - ctx.finalMinY) * s, pt[2] * s];
}
