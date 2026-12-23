/**
 * Canonical MPFB2 Facial Blendshapes (`morphTargets`), Inner Mouth Backing & Eye-Look.
 *
 * Computes 8 standard glTF 2.0 facial morph targets directly on any morphed MPFB2 skin
 * geometry (`low`, `medium`, or `high` LOD), adapting automatically to every body/head/face
 * slider with zero external pack files.
 */
import {
  BufferAttribute,
  BufferGeometry,
  Mesh,
  MeshStandardMaterial,
  SphereGeometry,
  type Group,
} from 'three';
import type { MorphEvaluation } from './types';
import { gnmExpressions, isGnmFace } from './gnm-face';

export const EXPRESSION_NAMES = [
  'blink_L',
  'blink_R',
  'mouth_open',
  'mouth_oh',
  'mouth_smile',
  'mouth_frown',
  'brow_up',
  'brow_furrow',
] as const;

export type ExpressionName = (typeof EXPRESSION_NAMES)[number];
export type ExpressionWeights = Partial<Record<ExpressionName, number>>;

export interface EyeLookState {
  /** Horizontal gaze angle in degrees (+left, -right, clamped to +-26 deg). */
  yawDeg: number;
  /** Vertical gaze angle in degrees (+up, -down, clamped to +-16 deg). */
  pitchDeg: number;
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / (e1 - e0 || 1e-6));
  return t * t * (3 - 2 * t);
};

export interface FaceAnchors {
  eyeL: [number, number, number];
  eyeR: [number, number, number];
  rEyeL: number;
  rEyeR: number;
  eyeY: number;
  eyeX: number;
  eyeZ: number;
  headH: number;
  jawY: number;
  noseTipY: number;
  upperLipY: number;
  lowerLipY: number;
  mouthSlitY: number;
  mouthSlitZ: number;
  mouthZ: number;
  mouthHalfW: number;
  tmjY: number;
  tmjZ: number;
}

export function measureFaceAnchors(pos: Float32Array, morph: MorphEvaluation): FaceAnchors {
  const eyeL = morph.eyeL.center;
  const eyeR = morph.eyeR.center;
  const rEyeL = Math.max(0.010, morph.eyeL.radius);
  const rEyeR = Math.max(0.010, morph.eyeR.radius);
  const eyeY = 0.5 * (eyeL[1] + eyeR[1]);
  const eyeX = Math.max(0.024, 0.5 * (Math.abs(eyeL[0]) + Math.abs(eyeR[0])));
  const eyeZ = 0.5 * (eyeL[2] + eyeR[2]);
  const jawY = morph.landmarks.jaw[1];
  const crownY = morph.landmarks.crown[1];
  const headH = Math.max(0.18, crownY - jawY);
  const noseTipY = morph.landmarks.noseTip?.[1] ?? (eyeY - 0.145 * headH);

  // Locate the exact midline lip-parting slit strictly below the nose tip and above the chin
  const ySearchHi = noseTipY - 0.012;
  const ySearchLo = Math.max(jawY + 0.012, noseTipY - 0.068);
  const nv = pos.length / 3;
  const midPts: Array<[number, number]> = [];
  for (let i = 0; i < nv; i++) {
    const x = pos[i * 3];
    const y = pos[i * 3 + 1];
    const z = pos[i * 3 + 2];
    if (Math.abs(x) < 0.0055 && y >= ySearchLo && y <= ySearchHi && z > eyeZ - 0.018) {
      midPts.push([y, z]);
    }
  }

  // 1) Upper-lip crest: highest-Z vertex in upper half of mouth band (below philtrum)
  const upperBandLo = noseTipY - 0.032;
  let upperY = noseTipY - 0.022;
  let upperZ = -Infinity;
  for (const [y, z] of midPts) {
    if (y >= upperBandLo && y <= ySearchHi && z > upperZ) {
      upperZ = z;
      upperY = y;
    }
  }

  // 2) Lower-lip crest: highest-Z vertex strictly below upper-lip crest
  let lowerY = upperY - 0.016;
  let lowerZ = -Infinity;
  for (const [y, z] of midPts) {
    if (y <= upperY - 0.008 && y >= upperY - 0.026 && z > lowerZ) {
      lowerZ = z;
      lowerY = y;
    }
  }

  // 3) Deepest valley of the FRONT-MOST skin envelope maxZ(y) strictly between upperY and lowerY.
  //    Using maxZ per 1mm Y bin ignores the rear inner-mouth cavity wall behind the lips.
  let mouthSlitY = 0.5 * (upperY + lowerY);
  let mouthSlitZ = upperZ > -Infinity ? upperZ - 0.009 : eyeZ + 0.012;
  let mouthZ = upperZ > -Infinity ? Math.max(upperZ, lowerZ) : eyeZ + 0.022;
  if (upperZ > -Infinity && lowerZ > -Infinity && upperY > lowerY + 0.005) {
    const binH = 0.0012;
    const bins = new Map<number, { y: number; z: number }>();
    for (const [y, z] of midPts) {
      if (y < upperY - 0.002 && y > lowerY + 0.002) {
        const b = Math.round(y / binH);
        const cur = bins.get(b);
        if (!cur || z > cur.z) bins.set(b, { y, z });
      }
    }
    let minEnvZ = Infinity;
    let slitY = 0.5 * (upperY + lowerY);
    for (const entry of bins.values()) {
      if (entry.z < minEnvZ) {
        minEnvZ = entry.z;
        slitY = entry.y;
      }
    }
    mouthSlitY = slitY;
    mouthSlitZ = minEnvZ < Infinity ? minEnvZ : upperZ - 0.009;
    mouthZ = Math.max(upperZ, lowerZ);
  }

  // GNM v4 keeps the same welded lip loops across identities and LODs.
  // The generic crest search can pick the underside of the nose instead.
  // Read the actual neutral lip seam before UV splitting or simplification.
  if (isGnmFace(morph)) {
    const p = morph.skinPositions;
    const upper = 24018 * 3, lower = 24005 * 3;
    const slitUpper = 26025 * 3, slitLower = 26027 * 3;
    upperY = p[upper + 1];
    lowerY = p[lower + 1];
    mouthSlitY = (p[slitUpper + 1] + p[slitLower + 1]) * 0.5;
    mouthSlitZ = (p[slitUpper + 2] + p[slitLower + 2]) * 0.5;
    mouthZ = Math.max(p[upper + 2], p[lower + 2]);
  }

  const mouthHalfW = eyeX * 0.84;
  const tmjY = eyeY - 0.13 * headH;
  const tmjZ = eyeZ - 0.34 * headH;

  return {
    eyeL,
    eyeR,
    rEyeL,
    rEyeR,
    eyeY,
    eyeX,
    eyeZ,
    headH,
    jawY,
    noseTipY,
    upperLipY: upperY,
    lowerLipY: lowerY,
    mouthSlitY,
    mouthSlitZ,
    mouthZ,
    mouthHalfW,
    tmjY,
    tmjZ,
  };
}

function buildBlinkTarget(base: Float32Array, a: FaceAnchors, side: 'L' | 'R'): Float32Array {
  const out = Float32Array.from(base);
  const ec = side === 'L' ? a.eyeL : a.eyeR;
  const er = side === 'L' ? a.rEyeL : a.rEyeR;
  const ex = ec[0], ey = ec[1], ez = ec[2];
  const nv = base.length / 3;
  const maxAngle = (47 * Math.PI) / 180;
  const safeR = er * 1.04 + 0.0018;

  for (let i = 0; i < nv; i++) {
    const x = base[i * 3];
    const y = base[i * 3 + 1];
    const z = base[i * 3 + 2];
    const dx = x - ex;
    const dy = y - ey;
    const dz = z - ez;
    if (Math.abs(dx) > er * 1.68 || dy < -er * 0.95 || dy > er * 1.08 || dz < -er * 0.35) continue;

    // Smooth horizontal eyelid arch (0 at inner/outer eye corners)
    const ux = clamp(dx / (er * 1.44), -1, 1);
    const wx = Math.cos(ux * Math.PI * 0.5);
    const wx2 = wx * wx;
    if (wx2 < 1e-4) continue;

    if (dy >= -er * 0.04) {
      // Upper eyelid sweeps smoothly down around eyeball center without pulling the eyebrow above
      const rimPeak = er * 0.32;
      const wy =
        dy <= rimPeak
          ? smoothstep(-er * 0.04, rimPeak * 0.55, dy)
          : 1 - smoothstep(rimPeak, er * 1.02, dy);
      const w = wx2 * wy;
      if (w < 1e-4) continue;

      const ang = maxAngle * w;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      // Rotate downward (+Y -> +Z -> -Y around X axis centered at eyeball)
      let ny = dy * ca - dz * sa;
      let nz = dy * sa + dz * ca;
      // Keep closed lid comfortably outside the 3D eyeball sphere (zero sclera poke-through)
      const rad = Math.hypot(dx, ny, nz);
      if (rad > 1e-5 && rad < safeR) {
        const push = (safeR - rad) * w;
        const inv = 1 / rad;
        ny += ny * inv * push;
        nz += nz * inv * push;
      }
      out[i * 3 + 1] = ey + ny;
      out[i * 3 + 2] = ez + nz;
    } else {
      // Subtle lower-lid upward meet (~1.4mm) so closed lid seals cleanly
      const wy = smoothstep(-er * 0.78, -er * 0.32, dy) * (1 - smoothstep(-er * 0.32, -er * 0.04, dy));
      const w = wx2 * wy;
      if (w > 1e-4) {
        out[i * 3 + 1] = y + 0.0016 * w;
        out[i * 3 + 2] = z + 0.0005 * w;
      }
    }
  }
  return out;
}

function buildMouthOpenTarget(base: Float32Array, a: FaceAnchors, deg = 15.5, pucker = false): Float32Array {
  const out = Float32Array.from(base);
  const nv = base.length / 3;
  const maxAng = (deg * Math.PI) / 180;
  const jawSpanX = a.eyeX * 2.15;
  const yFloor = a.jawY - 0.045;
  const ySlit = a.mouthSlitY;

  for (let i = 0; i < nv; i++) {
    const x = base[i * 3];
    const y = base[i * 3 + 1];
    const z = base[i * 3 + 2];
    if (y > ySlit + 0.022 || y < yFloor || z < a.tmjZ - 0.01 || Math.abs(x) > jawSpanX) continue;

    // Follow subtle natural lip-line curvature across X (corners sit ~1.5mm higher than center dip)
    const xNorm = clamp(Math.abs(x) / Math.max(0.012, a.mouthHalfW), 0, 1.3);
    const localSlitY = ySlit + 0.0014 * xNorm * xNorm;

    // Razor-sharp anatomical separation across the lip slit so upper lip stays anchored while lower lip drops
    const belowSlit = smoothstep(localSlitY + 0.0008, localSlitY - 0.0014, y);
    const aboveNeck = smoothstep(yFloor, a.jawY - 0.008, y);
    const frontMask = smoothstep(a.tmjZ, a.mouthZ - 0.045, z);
    const latFalloff = 1 - smoothstep(a.mouthHalfW * 0.72, jawSpanX, Math.abs(x));
    const jawW = belowSlit * aboveNeck * frontMask * (0.25 + 0.75 * latFalloff);

    let nx = x, ny = y, nz = z;
    if (jawW > 1e-4) {
      const ang = maxAng * jawW;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const ry = y - a.tmjY;
      const rz = z - a.tmjZ;
      // Rotate jaw downward (towards -Y, slightly back in -Z along natural mandibular arc)
      ny = a.tmjY + ry * ca - rz * sa;
      nz = a.tmjZ + ry * sa + rz * ca;
    }

    // Recess inner mouth-bag seam vertices cleanly behind mouth.interior so parted lips reveal
    // a smooth dark oral cavity with zero stretched midline bridge.
    const innerBag =
      (1 - smoothstep(a.mouthSlitZ + 0.0002, a.mouthSlitZ + 0.0045, z)) *
      (1 - smoothstep(0.002, 0.011, Math.abs(y - localSlitY))) *
      (1 - smoothstep(a.mouthHalfW * 0.65, a.mouthHalfW * 1.05, Math.abs(x)));
    if (innerBag > 1e-4) {
      nz -= 0.014 * innerBag;
      if (y >= localSlitY - 0.0005) {
        ny += 0.0028 * innerBag;
      }
    }

    // Gentle center upper-lip lift on talk open for expressive speech
    const upLip =
      smoothstep(localSlitY - 0.0004, localSlitY + 0.0024, y) *
      (1 - smoothstep(localSlitY + 0.006, localSlitY + 0.017, y)) *
      (1 - smoothstep(a.mouthHalfW * 0.45, a.mouthHalfW * 1.15, Math.abs(x))) *
      smoothstep(a.mouthSlitZ + 0.001, a.mouthZ - 0.003, z);
    if (upLip > 1e-4) {
      ny += (pucker ? 0.0018 : 0.0024) * upLip;
      nz += (pucker ? 0.0038 : 0.0012) * upLip;
    }

    if (pucker) {
      // Rounded O/U vowel: pull mouth corners inward and push lips softly forward
      const lipBand =
        (1 - smoothstep(0.004, 0.024, Math.abs(y - ySlit))) *
        smoothstep(a.mouthZ - 0.036, a.mouthZ - 0.010, z);
      const cornerW = lipBand * (1 - smoothstep(a.mouthHalfW * 0.55, a.mouthHalfW * 1.65, Math.abs(x)));
      if (cornerW > 1e-4) {
        nx = x * (1 - 0.26 * cornerW);
        nz += 0.0042 * cornerW * (1 - smoothstep(0, a.mouthHalfW * 1.1, Math.abs(x)));
      }
    }

    out[i * 3] = nx;
    out[i * 3 + 1] = ny;
    out[i * 3 + 2] = nz;
  }
  return out;
}

function buildSmileOrFrownTarget(base: Float32Array, a: FaceAnchors, smile: boolean): Float32Array {
  const out = Float32Array.from(base);
  const nv = base.length / 3;
  const cx = a.mouthHalfW * 1.02;
  const cy = a.mouthSlitY;
  const cz = a.mouthZ - 0.012;

  for (let i = 0; i < nv; i++) {
    const x = base[i * 3];
    const y = base[i * 3 + 1];
    const z = base[i * 3 + 2];
    if (z < a.eyeZ - 0.035 || y > a.eyeY - 0.005 || y < a.jawY - 0.01) continue;

    const ax = Math.abs(x);
    const sx = x >= 0 ? 1 : -1;
    // Mouth corner Gaussian influence (tighter lateral radius for frown so upper-lip center stays natural)
    const dcx = (ax - cx) / (smile ? 0.022 : 0.016);
    const dcy = (y - cy) / (smile ? 0.016 : 0.014);
    const dcz = (z - cz) / 0.028;
    const cornerW = Math.exp(-0.5 * (dcx * dcx + dcy * dcy + dcz * dcz));

    let dx = 0, dy = 0, dz = 0;
    if (smile) {
      if (cornerW > 1e-4) {
        dx += sx * 0.0046 * cornerW;
        dy += 0.0072 * cornerW;
        dz -= 0.0042 * cornerW;
      }
      // Subtle cheek-apple lift under eyes for genuine smile
      const chx = (ax - a.eyeX * 1.15) / 0.026;
      const chy = (y - (a.eyeY - 0.028)) / 0.020;
      const chz = (z - (a.eyeZ + 0.006)) / 0.028;
      const cheekW = Math.exp(-0.5 * (chx * chx + chy * chy + chz * chz));
      if (cheekW > 1e-4) {
        dy += 0.0032 * cheekW;
        dz += 0.0018 * cheekW;
      }
    } else {
      if (cornerW > 1e-4) {
        dx -= sx * 0.0018 * cornerW;
        dy -= 0.0062 * cornerW;
        dz += 0.0012 * cornerW;
      }
    }

    out[i * 3] = x + dx;
    out[i * 3 + 1] = y + dy;
    out[i * 3 + 2] = z + dz;
  }
  return out;
}

function buildBrowTarget(base: Float32Array, a: FaceAnchors, mode: 'up' | 'furrow'): Float32Array {
  const out = Float32Array.from(base);
  const nv = base.length / 3;
  const browY = a.eyeY + 0.105 * a.headH;
  const browZ = a.eyeZ + 0.006;

  for (let i = 0; i < nv; i++) {
    const x = base[i * 3];
    const y = base[i * 3 + 1];
    const z = base[i * 3 + 2];
    if (z < a.eyeZ - 0.025 || y < a.eyeY + 0.004 || y > a.eyeY + 0.24 * a.headH) continue;

    const ax = Math.abs(x);
    const sx = x >= 0 ? 1 : -1;
    if (mode === 'up') {
      const bx = (ax - a.eyeX * 0.98) / 0.024;
      const by = (y - browY) / 0.015;
      const w = Math.exp(-0.5 * (bx * bx + by * by)) * smoothstep(a.eyeZ - 0.022, browZ - 0.005, z);
      if (w > 1e-4) {
        out[i * 3 + 1] = y + 0.0068 * w;
        out[i * 3 + 2] = z + 0.0016 * w;
      }
    } else {
      // Furrow pulls inner brows inward toward glabella and downward
      const bx = (ax - a.eyeX * 0.56) / 0.020;
      const by = (y - (browY - 0.003)) / 0.014;
      const w = Math.exp(-0.5 * (bx * bx + by * by)) * smoothstep(a.eyeZ - 0.022, browZ - 0.005, z);
      if (w > 1e-4) {
        out[i * 3] = x - sx * 0.0044 * w;
        out[i * 3 + 1] = y - 0.0056 * w;
        out[i * 3 + 2] = z + 0.0018 * w;
      }
    }
  }
  return out;
}

/**
 * Attach all 8 standard glTF 2.0 facial expression blendshapes onto `skinGeom` (`body.skin`).
 * Safe to call at any quality LOD (`low`, `medium`, `high`).
 */
export function attachFacialExpressions(
  skinGeom: BufferGeometry, morph: MorphEvaluation, logical?: Uint16Array | Uint32Array,
): Record<ExpressionName, number> {
  const posAttr = skinGeom.getAttribute('position') as BufferAttribute | undefined;
  if (!posAttr) {
    return Object.fromEntries(EXPRESSION_NAMES.map((n, i) => [n, i])) as Record<ExpressionName, number>;
  }
  const base = posAttr.array as Float32Array;
  const anchors = measureFaceAnchors(base, morph);

  const openings = logical && isGnmFace(morph) ? gnmExpressions(morph, base, logical, anchors) : {
    blink_L: buildBlinkTarget(base, anchors, 'L'),
    blink_R: buildBlinkTarget(base, anchors, 'R'),
    mouth_open: buildMouthOpenTarget(base, anchors, 11.8, false),
    mouth_oh: buildMouthOpenTarget(base, anchors, 8.2, true),
  };
  const targets: Record<ExpressionName, Float32Array> = {
    ...openings,
    mouth_smile: buildSmileOrFrownTarget(base, anchors, true),
    mouth_frown: buildSmileOrFrownTarget(base, anchors, false),
    brow_up: buildBrowTarget(base, anchors, 'up'),
    brow_furrow: buildBrowTarget(base, anchors, 'furrow'),
  };

  skinGeom.morphAttributes.position = EXPRESSION_NAMES.map((name) => {
    const attr = new BufferAttribute(targets[name], 3);
    attr.name = name;
    return attr;
  });
  skinGeom.morphTargetsRelative = false;

  const dict: Record<string, number> = {};
  EXPRESSION_NAMES.forEach((name, idx) => {
    dict[name] = idx;
  });
  // Store canonical target names and scanned FaceAnchors so Mesh.updateMorphTargets()
  // and attached 3D beards align strictly below the nose and track talking-jaw motion.
  (skinGeom.userData as Record<string, unknown>).expressionNames = [...EXPRESSION_NAMES];
  (skinGeom.userData as Record<string, unknown>).faceAnchors = anchors;
  return dict as Record<ExpressionName, number>;
}

/**
 * Attach jaw-tracking facial expression morph targets (`mouth_open`, `mouth_oh`,
 * `mouth_smile`, `mouth_frown`) onto a fitted 3D beard geometry whose positions are in
 * head-local coordinates (with `headWorldMat` converting head-local -> character world,
 * or identity if already in character world space).
 *
 * Vertices below `mouthSlitY` rotate downward along the exact same TMJ mandibular arc as
 * `body.skin` (including long hanging wizard/dwarf beards below the chin), while the
 * upper mustache stays cleanly anchored beneath the nose.
 */
export function attachBeardExpressions(
  beardGeom: BufferGeometry,
  anchors: FaceAnchors,
  headWorldMat?: { elements: number[] },
  headWorldInv?: { elements: number[] },
): Record<string, number> {
  const posAttr = beardGeom.getAttribute('position') as BufferAttribute | undefined;
  if (!posAttr) return {};
  const localBase = posAttr.array as Float32Array;
  const nv = localBase.length / 3;

  // Convert local positions -> world space so we evaluate in exact FaceAnchors coordinates
  const worldBase = new Float32Array(localBase.length);
  if (headWorldMat) {
    const m = headWorldMat.elements;
    for (let i = 0; i < nv; i++) {
      const lx = localBase[i * 3], ly = localBase[i * 3 + 1], lz = localBase[i * 3 + 2];
      worldBase[i * 3] = m[0] * lx + m[4] * ly + m[8] * lz + m[12];
      worldBase[i * 3 + 1] = m[1] * lx + m[5] * ly + m[9] * lz + m[13];
      worldBase[i * 3 + 2] = m[2] * lx + m[6] * ly + m[10] * lz + m[14];
    }
  } else {
    worldBase.set(localBase);
  }

  const buildBeardJawTarget = (deg: number, pucker: boolean): Float32Array => {
    const outW = Float32Array.from(worldBase);
    const maxAng = (deg * Math.PI) / 180;
    const jawSpanX = anchors.eyeX * 2.45;
    const ySlit = anchors.mouthSlitY;
    for (let i = 0; i < nv; i++) {
      const x = worldBase[i * 3], y = worldBase[i * 3 + 1], z = worldBase[i * 3 + 2];
      if (y > ySlit + 0.025 || Math.abs(x) > jawSpanX) continue;
      const xNorm = clamp(Math.abs(x) / Math.max(0.012, anchors.mouthHalfW), 0, 1.4);
      const localSlitY = ySlit + 0.0014 * xNorm * xNorm;
      const belowSlit = smoothstep(localSlitY + 0.002, localSlitY - 0.004, y);
      const frontMask = smoothstep(anchors.tmjZ, anchors.mouthZ - 0.055, z);
      const latFalloff = 1 - smoothstep(anchors.mouthHalfW * 0.85, jawSpanX, Math.abs(x));
      const jawW = belowSlit * frontMask * (0.35 + 0.65 * latFalloff);
      let nx = x, ny = y, nz = z;
      if (jawW > 1e-4) {
        const ang = maxAng * jawW;
        const ca = Math.cos(ang), sa = Math.sin(ang);
        const ry = y - anchors.tmjY, rz = z - anchors.tmjZ;
        ny = anchors.tmjY + ry * ca - rz * sa;
        nz = anchors.tmjZ + ry * sa + rz * ca;
      }
      // Subtle upper-mustache lift matching upper-lip speech motion
      const upMust =
        smoothstep(localSlitY - 0.001, localSlitY + 0.003, y) *
        (1 - smoothstep(localSlitY + 0.008, localSlitY + 0.020, y)) *
        (1 - smoothstep(anchors.mouthHalfW * 0.55, anchors.mouthHalfW * 1.25, Math.abs(x)));
      if (upMust > 1e-4) {
        ny += (pucker ? 0.0012 : 0.0022) * upMust;
        nz += (pucker ? 0.0028 : 0.0008) * upMust;
      }
      if (pucker) {
        const ring =
          (1 - smoothstep(0.004, 0.024, Math.abs(y - localSlitY))) *
          (1 - smoothstep(anchors.mouthHalfW * 0.55, anchors.mouthHalfW * 1.3, Math.abs(x)));
        if (ring > 1e-4) {
          nx *= 1 - 0.14 * ring;
          nz += 0.0038 * ring;
        }
      }
      outW[i * 3] = nx;
      outW[i * 3 + 1] = ny;
      outW[i * 3 + 2] = nz;
    }
    if (!headWorldInv) return outW;
    const inv = headWorldInv.elements;
    const outL = new Float32Array(outW.length);
    for (let i = 0; i < nv; i++) {
      const wx = outW[i * 3], wy = outW[i * 3 + 1], wz = outW[i * 3 + 2];
      outL[i * 3] = inv[0] * wx + inv[4] * wy + inv[8] * wz + inv[12];
      outL[i * 3 + 1] = inv[1] * wx + inv[5] * wy + inv[9] * wz + inv[13];
      outL[i * 3 + 2] = inv[2] * wx + inv[6] * wy + inv[10] * wz + inv[14];
    }
    return outL;
  };

  const beardTargets: Array<[ExpressionName, Float32Array]> = [
    ['mouth_open', buildBeardJawTarget(11.8, false)],
    ['mouth_oh', buildBeardJawTarget(8.2, true)],
    ['mouth_smile', buildBeardJawTarget(0.0, false)],
    ['mouth_frown', buildBeardJawTarget(2.0, false)],
  ];

  // Add subtle smile/frown corner shift onto smile/frown targets
  for (const [name, arr] of beardTargets) {
    if (name !== 'mouth_smile' && name !== 'mouth_frown') continue;
    const dir = name === 'mouth_smile' ? 1 : -1;
    const inv = headWorldInv?.elements;
    for (let i = 0; i < nv; i++) {
      const wx = worldBase[i * 3], wy = worldBase[i * 3 + 1], wz = worldBase[i * 3 + 2];
      const cx = Math.abs(wx) - anchors.mouthHalfW * 0.92;
      const cy = wy - anchors.mouthSlitY;
      const w = Math.exp(-0.5 * ((cx / 0.022) ** 2 + (cy / 0.018) ** 2));
      if (w < 1e-4) continue;
      const nwx = wx + Math.sign(wx) * (dir > 0 ? 0.003 : -0.0012) * w;
      const nwy = wy + (dir > 0 ? 0.0045 : -0.004) * w;
      const nwz = wz + (dir > 0 ? -0.0015 : 0.001) * w;
      if (inv) {
        arr[i * 3] = inv[0] * nwx + inv[4] * nwy + inv[8] * nwz + inv[12];
        arr[i * 3 + 1] = inv[1] * nwx + inv[5] * nwy + inv[9] * nwz + inv[13];
        arr[i * 3 + 2] = inv[2] * nwx + inv[6] * nwy + inv[10] * nwz + inv[14];
      } else {
        arr[i * 3] = nwx;
        arr[i * 3 + 1] = nwy;
        arr[i * 3 + 2] = nwz;
      }
    }
  }

  beardGeom.morphAttributes.position = beardTargets.map(([name, data]) => {
    const attr = new BufferAttribute(data, 3);
    attr.name = name;
    return attr;
  });
  beardGeom.morphTargetsRelative = false;
  const dict: Record<string, number> = {};
  beardTargets.forEach(([name], idx) => {
    dict[name] = idx;
  });
  (beardGeom.userData as Record<string, unknown>).expressionNames = beardTargets.map(([n]) => n);
  return dict;
}

/**
 * Build a matte dark inner-mouth backing mesh positioned strictly behind the lips inside
 * MPFB2's mouth cavity, attached to the `head` bone so open-mouth speech never reveals background sky.
 */
export function buildMouthInteriorMesh(
  morph: MorphEvaluation,
  headWorldInv: { elements: number[] },
  skinPos: Float32Array,
): Mesh {
  const anchors = measureFaceAnchors(skinPos, morph);
  const geom = new SphereGeometry(1, 12, 10);
  // Dark shaded matte interior mouth cavity (subtle warm maroon-charcoal, zero glare)
  const mat = new MeshStandardMaterial({
    name: 'mouth_interior',
    color: 0x160608,
    roughness: 1.0,
    metalness: 0.0,
  });
  const mesh = new Mesh(geom, mat);
  mesh.name = 'mouth.interior';
  const gnm = isGnmFace(morph);
  const rx = anchors.mouthHalfW * (gnm ? 0.81 : 1.12);
  const ry = anchors.headH * (gnm ? 0.059 : 0.068);
  const rz = anchors.headH * (gnm ? 0.079 : 0.045);
  mesh.scale.set(rx, ry, rz);

  // MPFB2 has a deep open throat pocket. GNM closes just behind the
  // lips, so put the backing closer and narrow it to clear the corners.
  const wx = gnm ? morph.skinPositions[26027 * 3] : 0;
  const wy = anchors.mouthSlitY - (gnm ? 0.007 : 0.005);
  const wz = anchors.mouthSlitZ - (gnm ? 0.005 : 0.024) - rz;
  const m = headWorldInv.elements;
  mesh.position.set(
    m[0] * wx + m[4] * wy + m[8] * wz + m[12],
    m[1] * wx + m[5] * wy + m[9] * wz + m[13],
    m[2] * wx + m[6] * wy + m[10] * wz + m[14],
  );
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  return mesh;
}

/** Apply eye-look rotation (in degrees) onto the `eye.L` and `eye.R` groups inside `headDetails`. */
export function applyEyeLook(headDetails: Group, yawDeg: number, pitchDeg: number): EyeLookState {
  const yClamped = clamp(yawDeg, -26, 26);
  const pClamped = clamp(pitchDeg, -16, 16);
  const yawRad = (yClamped * Math.PI) / 180;
  const pitchRad = (-pClamped * Math.PI) / 180;

  headDetails.traverse((obj) => {
    if (obj.name === 'eye.L' || obj.name === 'eye.R') {
      const baseQ = obj.userData.__asBaseEyeQuat as [number, number, number, number] | undefined;
      if (!baseQ) {
        obj.userData.__asBaseEyeQuat = obj.quaternion.toArray();
      }
      const q = obj.userData.__asBaseEyeQuat as [number, number, number, number];
      obj.quaternion.set(q[0], q[1], q[2], q[3]);
      obj.rotateY(yawRad);
      obj.rotateX(pitchRad);
    }
  });
  return { yawDeg: yClamped, pitchDeg: pClamped };
}
