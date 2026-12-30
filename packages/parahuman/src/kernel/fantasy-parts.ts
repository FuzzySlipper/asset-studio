/**
 * Procedural, surface-measured & physics-grounded fantasy parts (`tusks`, `fangs`,
 * `horns`, `antlers`, `wings`, `tail`) for GNM Body v4, MetaHuman, and MPFB2.
 *
 * Design principles (mirroring `hatter.ts`, `lasted-shoes.ts`, and `scalp-hair.ts`):
 *  - Every root is measured directly on the figure's evaluated skin surface (`fantasy-anchors.ts`),
 *    so parts seat flush across bases, statures, gender, fat, hunch, and brute bulk.
 *  - Every part is emitted as a `SkinnedMesh` bound to the single unified skeleton (`liveRig.skeleton`),
 *    with optional `kind: 'appendage'` bone chains (`wing_*`, `tail_*`) appended only when active.
 *  - Lower tusks carry jaw-hinged expression morphs (`mouth_open`, `mouth_oh`, `mouth_smile`, `mouth_frown`)
 *    around the measured TMJ pivot so they track speech/expressions without floating.
 *  - Clean `[0, 1]^2` UV layouts allow the brushwork painter (`paint/figure.ts`) to paint every part natively.
 */
import {
  AnimationClip,
  BufferAttribute,
  BufferGeometry,
  Euler,
  Matrix4,
  Quaternion,
  QuaternionKeyframeTrack,
  Vector3,
} from 'three';
import type { HumanParams, HornStyle, LowerBodyStyle, TailStyle, TuskStyle, WingStyle } from '../params';
import type { HumanQuality } from '../surfaces';
import { isGnmFace } from './gnm-face';
import {
  measureFantasyAnchors,
  type FantasyAnchors,
} from './fantasy-anchors';
import type { FittedBone, FittedMpfbSkeleton, LiveMpfbRig } from './rig';
import { add, clamp, cross, dot, ease, lerp, scale, sub, unit, type V3 } from './skull';
import type { MorphEvaluation } from './types';

export type FantasyMaterialKind =
  | 'ivory'
  | 'horn'
  | 'wing'
  | 'wingMembrane'
  | 'wingFeather'
  | 'tail'
  | 'hair'
  | 'lowerBody'
  | 'lowerBodyAccent';

export interface FantasyPartMesh {
  name: string;
  slot: 'tusks' | 'horns' | 'wings' | 'tail' | 'lowerBody';
  materialKind: FantasyMaterialKind;
  geometry: BufferGeometry;
  /** Optional facial expression dictionary (`mouth_open`, `mouth_oh`, etc.). */
  expressionDict?: Record<string, number>;
}

export interface HornExclusion {
  center: V3;
  radius: number;
}

export interface WingJointPlan {
  parentBone: string;
  midRoot: V3;
  left: { shoulder: V3; elbow: V3; wrist: V3 };
  right: { shoulder: V3; elbow: V3; wrist: V3 };
}

export interface TailJointPlan {
  parentBone: string;
  /** 5 bone pivot positions (`tail_01..tail_05`) plus final tip point. */
  joints: V3[];
  tip: V3;
}

export interface SerpentJointPlan {
  parentBone: string;
  /** 10 bone pivots (`coil_01..coil_10`) from waist down to the sinuous ground-resting S-coil. */
  joints: V3[];
  /** Final tail whip tip resting on the ground. */
  tip: V3;
}

export interface ArachnidLegPlan {
  index: 1 | 2 | 3 | 4;
  side: 'l' | 'r';
  socket: V3;
  knee: V3;
  mid: V3;
  foot: V3;
}

export interface ArachnidJointPlan {
  parentBone: string;
  prosomaCenter: V3;
  abdomen1: V3;
  abdomen2: V3;
  abdomenTip: V3;
  legs: ArachnidLegPlan[];
}

export interface FantasyAppendageState {
  wings: boolean;
  tail: boolean;
  lowerBody: LowerBodyStyle;
}

export interface FantasyMotionState {
  /** Idle / general energy intensity in `[0, 1]` (default `0.25`). */
  activity?: number;
  /** Forward ground locomotion speed in m/s (`0` = idle stance/coil, `> 0` = slither or tetrapod scuttle). */
  speed?: number;
  /** Turning yaw rate in rad/s (curves serpent body / biases spider stride). */
  turnRate?: number;
}

export type FantasyMotionInput = number | FantasyMotionState;

export interface BakeFantasyClipOptions {
  /** Seamless loop duration in seconds (default `2.0`). */
  durationSec?: number;
  /** Keyframe sample rate in Hz (default `30`). */
  fps?: number;
  /** Motion parameters baked across the loop. */
  motion?: FantasyMotionInput;
}

const TAU = Math.PI * 2;
const smoothstep = (e0: number, e1: number, x: number): number => ease(e0, e1, x);

export function hasFantasyAppendageBones(
  params: Pick<HumanParams, 'fantasy.wings' | 'fantasy.tail' | 'fantasy.lowerBody'>,
): FantasyAppendageState {
  const lowerBody = (params['fantasy.lowerBody'] ?? 'biped') as LowerBodyStyle;
  return {
    wings: (params['fantasy.wings'] ?? 'none') !== 'none',
    // Suppress separate mammal/demon tail when replaced by a serpent coil or spider abdomen
    tail: lowerBody === 'biped' && (params['fantasy.tail'] ?? 'none') !== 'none',
    lowerBody,
  };
}

/** Deterministic unit-rotation world rest matrix at `p` so appendage local axes match model space on every basis. */
function worldAt(p: V3): number[] {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, p[0], p[1], p[2], 1];
}

// ── Indexed Skinned Geometry Builder ─────────────────────────────────────────

interface SkinWeightEntry {
  ids: [number, number, number, number];
  ws: [number, number, number, number];
}

function normalizeWeights(pairs: readonly [number, number][]): SkinWeightEntry {
  const merged = new Map<number, number>();
  for (const [b, w] of pairs) {
    if (w > 1e-6 && b >= 0) merged.set(b, (merged.get(b) ?? 0) + w);
  }
  const sorted = [...merged.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
  const sum = sorted.reduce((acc, [, w]) => acc + w, 0);
  const ids: [number, number, number, number] = [0, 0, 0, 0];
  const ws: [number, number, number, number] = [1, 0, 0, 0];
  if (sum > 1e-6) {
    for (let k = 0; k < 4; k++) {
      ids[k] = k < sorted.length ? sorted[k]![0] : 0;
      ws[k] = k < sorted.length ? sorted[k]![1] / sum : 0;
    }
  }
  return { ids, ws };
}

class SkinnedPartBuilder {
  readonly pos: number[] = [];
  readonly uv: number[] = [];
  readonly idx: number[] = [];
  readonly si: number[] = [];
  readonly sw: number[] = [];

  pushVert(p: V3, u: number, v: number, skin: SkinWeightEntry): number {
    const id = this.pos.length / 3;
    this.pos.push(p[0], p[1], p[2]);
    this.uv.push(clamp(u, 0, 1), clamp(v, 0, 1));
    this.si.push(skin.ids[0], skin.ids[1], skin.ids[2], skin.ids[3]);
    this.sw.push(skin.ws[0], skin.ws[1], skin.ws[2], skin.ws[3]);
    return id;
  }

  pushTri(a: number, b: number, c: number): void {
    this.idx.push(a, b, c);
  }

  /**
   * Sweep a Bishop (parallel-transport, Frenet-twist-free) closed or tapered tube along `spine`.
   */
  addSweptTube(opts: {
    spine: readonly V3[];
    radii: readonly [number, number][];
    skins: readonly SkinWeightEntry[];
    radialSegs: number;
    uRange?: [number, number];
    vRange?: [number, number];
    capStart?: boolean;
    capEnd?: boolean;
    /** Optional cross-section modulation `(t, angleRad, rx, ry) -> [rx, ry]` for flutes/ridges/flattening. */
    mod?: (t: number, ang: number, rx: number, ry: number) => [number, number];
    /** Reference up hint for initial Bishop frame. */
    upHint?: V3;
  }): void {
    const { spine, radii, skins, radialSegs } = opts;
    const n = spine.length;
    if (n < 2 || radialSegs < 3) return;
    const [u0, u1] = opts.uRange ?? [0, 1];
    const [v0, v1] = opts.vRange ?? [0, 1];

    // Compute tangents & parallel-transport (Bishop) orthonormal frames
    const tangents: V3[] = [];
    for (let i = 0; i < n; i++) {
      const a = spine[Math.max(0, i - 1)]!;
      const b = spine[Math.min(n - 1, i + 1)]!;
      tangents.push(unit(sub(b, a)));
    }
    const hint = opts.upHint ?? [0, 1, 0];
    let n0 = sub(hint, scale(tangents[0]!, dot(hint, tangents[0]!)));
    if (Math.hypot(...n0) < 1e-4) {
      const alt: V3 = Math.abs(tangents[0]![0]) < 0.8 ? [1, 0, 0] : [0, 0, 1];
      n0 = sub(alt, scale(tangents[0]!, dot(alt, tangents[0]!)));
    }
    const framesN: V3[] = [unit(n0)];
    const framesB: V3[] = [unit(cross(tangents[0]!, framesN[0]!))];
    for (let i = 1; i < n; i++) {
      const tPrev = tangents[i - 1]!;
      const tCur = tangents[i]!;
      const prevN = framesN[i - 1]!;
      // Parallel-transport prevN onto plane perpendicular to tCur
      const rotAxis = cross(tPrev, tCur);
      const sinA = Math.hypot(...rotAxis);
      const cosA = clamp(dot(tPrev, tCur), -1, 1);
      let nextN: V3;
      if (sinA > 1e-5) {
        const k = scale(rotAxis, 1 / sinA);
        // Rodrigues rotation of prevN by acos(cosA) around k
        const kCrossN = cross(k, prevN);
        const kDotN = dot(k, prevN);
        nextN = unit([
          prevN[0] * cosA + kCrossN[0] * sinA + k[0] * kDotN * (1 - cosA),
          prevN[1] * cosA + kCrossN[1] * sinA + k[1] * kDotN * (1 - cosA),
          prevN[2] * cosA + kCrossN[2] * sinA + k[2] * kDotN * (1 - cosA),
        ]);
      } else {
        nextN = unit(sub(prevN, scale(tCur, dot(prevN, tCur))));
      }
      framesN.push(nextN);
      framesB.push(unit(cross(tCur, nextN)));
    }

    const cols = radialSegs + 1;
    const baseVert = this.pos.length / 3;
    for (let r = 0; r < n; r++) {
      const t = r / (n - 1);
      const c = spine[r]!;
      const fN = framesN[r]!;
      const fB = framesB[r]!;
      const [rx0, ry0] = radii[r]!;
      const skin = skins[r]!;
      const vCoord = lerp(v0, v1, t);
      for (let a = 0; a <= radialSegs; a++) {
        const frac = a / radialSegs;
        const ang = frac * TAU;
        const [rx, ry] = opts.mod ? opts.mod(t, ang, rx0, ry0) : [rx0, ry0];
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        const px = c[0] + fB[0] * ca * rx + fN[0] * sa * ry;
        const py = c[1] + fB[1] * ca * rx + fN[1] * sa * ry;
        const pz = c[2] + fB[2] * ca * rx + fN[2] * sa * ry;
        this.pushVert([px, py, pz], lerp(u0, u1, frac), vCoord, skin);
      }
    }

    for (let r = 0; r < n - 1; r++) {
      for (let a = 0; a < radialSegs; a++) {
        const v00 = baseVert + r * cols + a;
        const v01 = v00 + 1;
        const v10 = baseVert + (r + 1) * cols + a;
        const v11 = v10 + 1;
        this.pushTri(v00, v10, v11);
        this.pushTri(v00, v11, v01);
      }
    }

    if (opts.capStart) {
      const ctr = this.pushVert(spine[0]!, 0.5 * (u0 + u1), v0, skins[0]!);
      for (let a = 0; a < radialSegs; a++) {
        this.pushTri(ctr, baseVert + a, baseVert + a + 1);
      }
    }
    if (opts.capEnd) {
      const lastRow = baseVert + (n - 1) * cols;
      const ctr = this.pushVert(spine[n - 1]!, 0.5 * (u0 + u1), v1, skins[n - 1]!);
      for (let a = 0; a < radialSegs; a++) {
        this.pushTri(ctr, lastRow + a + 1, lastRow + a);
      }
    }
  }

  /**
   * Build a smooth grid patch (used for tensioned catenary wing membranes, feather blades,
   * fairy wing lobes, and beveled demon tail spade).
   */
  addGridPatch(
    rows: number,
    cols: number,
    evalPt: (u: number, v: number) => { p: V3; uv: [number, number]; skin: SkinWeightEntry },
    flip = false,
  ): void {
    const base = this.pos.length / 3;
    const stride = cols + 1;
    for (let j = 0; j <= rows; j++) {
      const v = j / rows;
      for (let i = 0; i <= cols; i++) {
        const u = i / cols;
        const s = evalPt(u, v);
        this.pushVert(s.p, s.uv[0], s.uv[1], s.skin);
      }
    }
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        const a = base + j * stride + i;
        const b = a + 1;
        const c = a + stride;
        const d = c + 1;
        if (flip) {
          this.pushTri(a, c, d);
          this.pushTri(a, d, b);
        } else {
          this.pushTri(a, d, c);
          this.pushTri(a, b, d);
        }
      }
    }
  }

  toGeometry(): BufferGeometry {
    const nv = this.pos.length / 3;
    const geom = new BufferGeometry();
    geom.setAttribute('position', new BufferAttribute(new Float32Array(this.pos), 3));
    geom.setAttribute('uv', new BufferAttribute(new Float32Array(this.uv), 2));
    geom.setIndex(new BufferAttribute(nv > 65535 ? new Uint32Array(this.idx) : new Uint16Array(this.idx), 1));
    geom.setAttribute('skinIndex', new BufferAttribute(new Uint16Array(this.si), 4));
    geom.setAttribute('skinWeight', new BufferAttribute(new Float32Array(this.sw), 4));
    // Pad secondary 8-weight attributes with zeros so enable8WeightSkinning works uniformly
    geom.setAttribute('JOINTS_1', new BufferAttribute(new Uint16Array(nv * 4), 4));
    geom.setAttribute('WEIGHTS_1', new BufferAttribute(new Float32Array(nv * 4), 4));
    geom.computeVertexNormals();
    const normAttr = geom.getAttribute('normal') as BufferAttribute;
    for (let i = 0; i < normAttr.count; i++) {
      const nx = normAttr.getX(i), ny = normAttr.getY(i), nz = normAttr.getZ(i);
      const l = Math.hypot(nx, ny, nz);
      if (l < 1e-5) {
        normAttr.setXYZ(i, 0, 1, 0);
      } else if (Math.abs(l - 1) > 1e-4) {
        normAttr.setXYZ(i, nx / l, ny / l, nz / l);
      }
    }
    normAttr.needsUpdate = true;
    geom.computeBoundingBox();
    geom.computeBoundingSphere();
    return geom;
  }
}

// ── 1. Unified Skeleton Extension (Wing & Tail Bone Chains) ──────────────────

/** Plan anatomical wing bone positions in world rest space respecting `wingSpan` & `wingFold`. */
export function planWingSkeleton(
  anchors: FantasyAnchors,
  params: Pick<HumanParams, 'fantasy.wings' | 'fantasy.wingSpan' | 'fantasy.wingFold'>,
): WingJointPlan {
  const hs = anchors.heightScale;
  const style = (params['fantasy.wings'] ?? 'none') as WingStyle;
  const span = clamp(params['fantasy.wingSpan'] ?? 1, 0.5, 1.6);
  const fold = clamp(params['fantasy.wingFold'] ?? 0.15, 0, 1);
  const w = anchors.wings;
  const s = hs * span;

  // Style-calibrated proportions (metres at 1.78m, span=1)
  const isFairy = style === 'fairy';
  const humLen = (isFairy ? 0.18 : style === 'feathered' ? 0.30 : 0.34) * s;
  const foreLen = (isFairy ? 0.24 : style === 'feathered' ? 0.36 : 0.42) * s;

  const sideJoints = (side: 1 | -1) => {
    const sh = side > 0 ? w.leftRoot : w.rightRoot;
    // Shoulder -> elbow sweeps out (+X*side), up (+Y), and back (-Z); folding pulls inward & down
    const shOut = lerp(0.70, 0.24, fold);
    const shUp = lerp(0.46, 0.16, fold);
    const shBack = lerp(-0.55, -0.95, fold);
    const dir1 = unit([side * shOut, shUp, shBack]);
    const elbow: V3 = add(sh, dir1, humLen);

    // Elbow -> wrist reaches high & wide when spread, folds tightly downward & inward when folded
    const wrOut = lerp(0.84, 0.16, fold);
    const wrUp = lerp(0.44, -0.58, fold);
    const wrBack = lerp(-0.32, -0.78, fold);
    const dir2 = unit([side * wrOut, wrUp, wrBack]);
    const wrist: V3 = add(elbow, dir2, foreLen);

    return { shoulder: sh, elbow, wrist };
  };

  return {
    parentBone: w.boneName,
    midRoot: w.midRoot,
    left: sideJoints(1),
    right: sideJoints(-1),
  };
}

/**
 * Plan a physics-inspired gravity-settled 5-bone caudal spine (`tail_01..tail_05`).
 * Integrates cantilever root stiffness against downward gravity droop with floor & leg clearance.
 */
export function planTailSkeleton(
  anchors: FantasyAnchors,
  params: Pick<HumanParams, 'fantasy.tail' | 'fantasy.tailLength'>,
): TailJointPlan {
  const hs = anchors.heightScale;
  const style = (params['fantasy.tail'] ?? 'none') as TailStyle;
  const lenScale = clamp(params['fantasy.tailLength'] ?? 1, 0.5, 1.5);
  const totalLen = (style === 'reptile' ? 1.05 : style === 'feline' ? 0.96 : 0.92) * hs * lenScale;
  const segLen = totalLen / 5;
  const root = anchors.tail.root;
  const floorMinY = 0.085 * hs;

  // Cantilever beam angle schedule (elevation angle in radians relative to -Z rearward axis)
  // Negative = drooping down under gravity; positive = curling back up at tip.
  const pitchCurve: readonly number[] =
    style === 'reptile'
      ? [-0.22, -0.42, -0.46, -0.26, 0.08]
      : style === 'feline'
        ? [-0.52, -0.82, -0.60, 0.08, 0.62]
        : style === 'tufted'
          ? [-0.62, -1.02, -1.16, -0.86, -0.32]
          : /* demon */ [-0.36, -0.74, -0.78, -0.22, 0.42];
  // Subtle natural asymmetry / S-curve lateral sway at rest so the silhouette reads alive from front & back
  const yawCurve: readonly number[] =
    style === 'reptile'
      ? [0, 0.04, 0.08, 0.04, -0.06]
      : [0, 0.06, 0.14, 0.10, -0.08];

  const joints: V3[] = [root];
  let cur: V3 = [...root];
  for (let i = 0; i < 5; i++) {
    let pitch = pitchCurve[i]!;
    const yaw = yawCurve[i]!;
    const horiz = Math.cos(pitch);
    let dy = Math.sin(pitch) * segLen;
    // Soft ground repulsion so long tails on short characters curl upward instead of clipping the floor
    if (cur[1] + dy < floorMinY) {
      const avail = Math.max(-0.15, (floorMinY - cur[1]) / segLen);
      pitch = Math.asin(clamp(avail, -0.95, 0.95));
      dy = Math.sin(pitch) * segLen;
    }
    const hNow = Math.cos(pitch) * segLen;
    const dx = Math.sin(yaw) * hNow;
    const dz = -Math.cos(yaw) * hNow;
    const next: V3 = [cur[0] + dx, Math.max(floorMinY, cur[1] + dy), cur[2] + dz];
    cur = next;
    if (i < 4) joints.push(next);
  }
  return {
    parentBone: anchors.tail.boneName,
    joints,
    tip: cur,
  };
}

/** Plan a 10-bone ground-resting serpentine lower body (`coil_01..coil_10`) collared onto the measured waist. */
export function planSerpentSkeleton(
  anchors: FantasyAnchors,
  params: Pick<HumanParams, 'fantasy.lowerBodyLength'>,
): SerpentJointPlan {
  const hs = anchors.heightScale;
  const w = anchors.waist;
  const lenScale = clamp(params['fantasy.lowerBodyLength'] ?? 1, 0.6, 1.5);
  const gSpan = 1.85 * hs * lenScale;
  const lat = hs * Math.sqrt(lenScale);
  const mz = w.center[2];
  const cutY = w.cutY;

  // Vertical muscular column curving smoothly onto Y = 0 and sweeping into a natural resting S-coil
  const joints: V3[] = [
    [0, cutY, mz],                                              // coil_01 (waist root)
    [0, cutY * 0.66, mz - 0.03 * hs],                           // coil_02 (lower abdomen drop)
    [0.03 * lat, cutY * 0.30, mz - 0.14 * hs],                  // coil_03 (cobra rearing bend)
    [0.12 * lat, 0.132 * hs, mz - 0.38 * hs],                   // coil_04 (ground contact)
    [0.30 * lat, 0.118 * hs, mz - 0.38 * hs - 0.20 * gSpan],    // coil_05 (outer right sweep)
    [0.34 * lat, 0.102 * hs, mz - 0.38 * hs - 0.42 * gSpan],    // coil_06 (peak right lobe)
    [0.12 * lat, 0.086 * hs, mz - 0.38 * hs - 0.62 * gSpan],    // coil_07 (inflection)
    [-0.18 * lat, 0.068 * hs, mz - 0.38 * hs - 0.78 * gSpan],   // coil_08 (left counter-loop)
    [-0.26 * lat, 0.050 * hs, mz - 0.38 * hs - 0.90 * gSpan],   // coil_09 (outer left curve)
    [-0.12 * lat, 0.030 * hs, mz - 0.38 * hs - 0.98 * gSpan],   // coil_10 (tapering whip)
  ];
  const tip: V3 = [0.06 * lat, 0.012 * hs, mz - 0.38 * hs - 1.03 * gSpan];
  return { parentBone: w.boneName, joints, tip };
}

/** Plan a 27-bone arachnid / drider lower body (`spider_body`, `spider_abdomen_01..02`, 8× `coxa/femur/tibia`). */
export function planArachnidSkeleton(
  anchors: FantasyAnchors,
  params: Pick<HumanParams, 'fantasy.lowerBodyLength'>,
): ArachnidJointPlan {
  const hs = anchors.heightScale;
  const w = anchors.waist;
  const lenScale = clamp(params['fantasy.lowerBodyLength'] ?? 1, 0.6, 1.5);
  const s = hs * Math.sqrt(lenScale);
  const cutY = w.cutY;
  const mz = w.center[2];

  const prosomaCenter: V3 = [0, cutY - 0.14 * hs, mz - 0.07 * hs];
  const abdomen1: V3 = [0, cutY - 0.12 * hs, prosomaCenter[2] - 0.24 * hs];
  const abdomen2: V3 = [0, cutY - 0.02 * hs, abdomen1[2] - 0.36 * s];
  const abdomenTip: V3 = [0, cutY - 0.08 * hs, abdomen1[2] - 0.74 * s];

  // Four bilateral leg pairs (front-to-rear), arched high above the prosoma and grounded cleanly at Y = 0
  const templates: ReadonlyArray<{
    index: 1 | 2 | 3 | 4;
    sx: number; sy: number; sz: number;
    kx: number; ky: number; kz: number;
    mx: number; my: number; mz: number;
    fx: number; fz: number;
  }> = [
    { index: 1, sx: 0.15, sy: -0.02, sz: 0.11, kx: 0.44, ky: 0.22, kz: 0.42, mx: 0.64, my: 0.54, mz: 0.60, fx: 0.62, fz: 0.65 },
    { index: 2, sx: 0.17, sy: -0.02, sz: 0.02, kx: 0.54, ky: 0.25, kz: 0.14, mx: 0.76, my: 0.54, mz: 0.22, fx: 0.78, fz: 0.22 },
    { index: 3, sx: 0.17, sy: -0.03, sz: -0.06, kx: 0.56, ky: 0.24, kz: -0.22, mx: 0.78, my: 0.53, mz: -0.34, fx: 0.80, fz: -0.38 },
    { index: 4, sx: 0.15, sy: -0.03, sz: -0.14, kx: 0.48, ky: 0.27, kz: -0.56, mx: 0.68, my: 0.53, mz: -0.78, fx: 0.66, fz: -0.86 },
  ];

  const legs: ArachnidLegPlan[] = [];
  for (const t of templates) {
    for (const [sideName, sign] of [['l', 1], ['r', -1]] as const) {
      legs.push({
        index: t.index,
        side: sideName,
        socket: [sign * Math.max(w.rx * 0.85, t.sx * hs), prosomaCenter[1] + t.sy * hs, prosomaCenter[2] + t.sz * hs],
        knee: [sign * t.kx * s, cutY + t.ky * hs, prosomaCenter[2] + t.kz * s],
        mid: [sign * t.mx * s, cutY * t.my, prosomaCenter[2] + t.mz * s],
        foot: [sign * t.fx * s, 0, prosomaCenter[2] + t.fz * s],
      });
    }
  }

  return {
    parentBone: w.boneName,
    prosomaCenter,
    abdomen1,
    abdomen2,
    abdomenTip,
    legs,
  };
}

/**
 * Append optional `kind: 'appendage'` bone chains (`wing_*`, `tail_*`, `coil_*`, `spider_*`) onto
 * `fitted.bones` ONLY when active, keeping default human skeletons bit-for-bit identical.
 */
export function appendFantasyBones(
  fitted: FittedMpfbSkeleton,
  morph: MorphEvaluation,
  params: HumanParams,
): {
  anchors: FantasyAnchors;
  wingPlan?: WingJointPlan;
  tailPlan?: TailJointPlan;
  serpentPlan?: SerpentJointPlan;
  arachnidPlan?: ArachnidJointPlan;
} {
  const active = hasFantasyAppendageBones(params);
  const boneNames = fitted.bones.map((b) => b.name);
  const anchors = measureFantasyAnchors(morph, boneNames);
  if (!active.wings && !active.tail && active.lowerBody === 'biped') return { anchors };

  const indexByName = new Map<string, number>();
  fitted.bones.forEach((b, i) => indexByName.set(b.name, i));
  const pushBone = (name: string, parentIdx: number, pos: V3): number => {
    const idx = fitted.bones.length;
    fitted.bones.push({ name, parent: parentIdx, kind: 'appendage', world: worldAt(pos) });
    indexByName.set(name, idx);
    return idx;
  };

  let wingPlan: WingJointPlan | undefined;
  let tailPlan: TailJointPlan | undefined;
  let serpentPlan: SerpentJointPlan | undefined;
  let arachnidPlan: ArachnidJointPlan | undefined;

  if (active.wings) {
    wingPlan = planWingSkeleton(anchors, params);
    const parentIdx = indexByName.get(wingPlan.parentBone) ?? indexByName.get('spine_04') ?? indexByName.get('spine_03') ?? 0;
    const rootIdx = pushBone('wing_root', parentIdx, wingPlan.midRoot);
    for (const [suffix, side] of [['l', wingPlan.left], ['r', wingPlan.right]] as const) {
      const b1 = pushBone(`wing_01_${suffix}`, rootIdx, side.shoulder);
      const b2 = pushBone(`wing_02_${suffix}`, b1, side.elbow);
      pushBone(`wing_03_${suffix}`, b2, side.wrist);
    }
  }

  if (active.tail) {
    tailPlan = planTailSkeleton(anchors, params);
    let prevIdx = indexByName.get(tailPlan.parentBone) ?? indexByName.get('pelvis') ?? 0;
    for (let i = 0; i < tailPlan.joints.length; i++) {
      prevIdx = pushBone(`tail_0${i + 1}`, prevIdx, tailPlan.joints[i]!);
    }
  }

  if (active.lowerBody === 'serpent') {
    serpentPlan = planSerpentSkeleton(anchors, params);
    let prevIdx = indexByName.get(serpentPlan.parentBone) ?? indexByName.get('pelvis') ?? 0;
    for (let i = 0; i < serpentPlan.joints.length; i++) {
      const tag = i + 1 < 10 ? `0${i + 1}` : `${i + 1}`;
      prevIdx = pushBone(`coil_${tag}`, prevIdx, serpentPlan.joints[i]!);
    }
  } else if (active.lowerBody === 'arachnid') {
    arachnidPlan = planArachnidSkeleton(anchors, params);
    const pelvisIdx = indexByName.get(arachnidPlan.parentBone) ?? indexByName.get('pelvis') ?? 0;
    const bodyIdx = pushBone('spider_body', pelvisIdx, arachnidPlan.prosomaCenter);
    const abd1 = pushBone('spider_abdomen_01', bodyIdx, arachnidPlan.abdomen1);
    pushBone('spider_abdomen_02', abd1, arachnidPlan.abdomen2);
    for (const leg of arachnidPlan.legs) {
      const pfx = `spider_leg_0${leg.index}`;
      const cIdx = pushBone(`${pfx}_coxa_${leg.side}`, bodyIdx, leg.socket);
      const fIdx = pushBone(`${pfx}_femur_${leg.side}`, cIdx, leg.knee);
      pushBone(`${pfx}_tibia_${leg.side}`, fIdx, leg.mid);
    }
  }

  return { anchors, wingPlan, tailPlan, serpentPlan, arachnidPlan };
}

/**
 * Cleanly strip human legs & feet (regions `7..10` and triangles below the iliac cut plane)
 * from `body.skin` and redirect residual lower-limb bone weights near the cut onto `pelvis`
 * so non-bipedal lower bodies (`serpent`, `arachnid`) seat cleanly with zero thigh tearing.
 */
export function applyLowerBodyCutToSkin(
  skinGeom: BufferGeometry,
  anchors: FantasyAnchors,
  liveRig: LiveMpfbRig,
): void {
  const idx = skinGeom.getIndex();
  const pos = skinGeom.getAttribute('position') as BufferAttribute | undefined;
  const regions = (skinGeom.userData as { mpfbRegions?: Uint8Array }).mpfbRegions;
  if (!idx || !pos) return;

  const hs = anchors.heightScale;
  const cutY = anchors.waist.cutY - 0.008 * hs;
  const hipKeepY = anchors.waist.cutY + 0.036 * hs;
  const kept: number[] = [];
  for (let t = 0; t + 2 < idx.count; t += 3) {
    const a = idx.getX(t);
    const b = idx.getX(t + 1);
    const c = idx.getX(t + 2);
    const cy = (pos.getY(a) + pos.getY(b) + pos.getY(c)) / 3;
    if (cy < cutY) continue;
    if (regions && cy < hipKeepY) {
      const ra = regions[a]!, rb = regions[b]!, rc = regions[c]!;
      if (ra >= 7 || rb >= 7 || rc >= 7) continue;
    }
    kept.push(a, b, c);
  }
  const nextArr = idx.array instanceof Uint32Array ? new Uint32Array(kept) : new Uint16Array(kept);
  skinGeom.setIndex(new BufferAttribute(nextArr, 1));

  // Scrub residual thigh/glute/hipside weights on remaining lower-torso ring -> pelvis
  const pelvisIdx = liveRig.indexByName.get('pelvis') ?? 0;
  const legBoneIndices = new Set<number>();
  liveRig.bonesByName.forEach((_b, name) => {
    if (/^(thigh|calf|foot|ball|toe|h_glute|h_groin|h_hipside|h_thigh|h_hamstring|h_knee)/i.test(name)) {
      const bi = liveRig.indexByName.get(name);
      if (bi !== undefined) legBoneIndices.add(bi);
    }
  });
  if (legBoneIndices.size === 0) return;

  const si0 = skinGeom.getAttribute('skinIndex') as BufferAttribute | undefined;
  const sw0 = skinGeom.getAttribute('skinWeight') as BufferAttribute | undefined;
  const si1 = skinGeom.getAttribute('JOINTS_1') as BufferAttribute | undefined;
  const sw1 = skinGeom.getAttribute('WEIGHTS_1') as BufferAttribute | undefined;
  if (!si0 || !sw0) return;

  const scrubTopY = anchors.waist.cutY + 0.14 * hs;
  for (let v = 0; v < pos.count; v++) {
    if (pos.getY(v) > scrubTopY) continue;
    const pairs: [number, number][] = [];
    let touched = false;
    const read4 = (si: BufferAttribute | undefined, sw: BufferAttribute | undefined) => {
      if (!si || !sw) return;
      for (let k = 0; k < 4; k++) {
        const w = sw.getComponent(v, k);
        if (w <= 1e-6) continue;
        let b = si.getComponent(v, k);
        if (legBoneIndices.has(b)) {
          b = pelvisIdx;
          touched = true;
        }
        pairs.push([b, w]);
      }
    };
    read4(si0, sw0);
    read4(si1, sw1);
    if (!touched) continue;
    const merged = new Map<number, number>();
    for (const [b, w] of pairs) merged.set(b, (merged.get(b) ?? 0) + w);
    const sorted = [...merged.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    const sum = sorted.reduce((acc, [, w]) => acc + w, 0) || 1;
    for (let k = 0; k < 4; k++) {
      si0.setComponent(v, k, sorted[k]?.[0] ?? 0);
      sw0.setComponent(v, k, (sorted[k]?.[1] ?? 0) / sum);
      if (si1 && sw1) {
        si1.setComponent(v, k, sorted[k + 4]?.[0] ?? 0);
        sw1.setComponent(v, k, (sorted[k + 4]?.[1] ?? 0) / sum);
      }
    }
  }
  si0.needsUpdate = true;
  sw0.needsUpdate = true;
  if (si1) si1.needsUpdate = true;
  if (sw1) sw1.needsUpdate = true;
}

// ── 2. Tusks & Fangs (Jaw-Tracked, Surface-Anchored) ─────────────────────────

function buildFantasyTusks(
  anchors: FantasyAnchors,
  morph: MorphEvaluation,
  liveRig: LiveMpfbRig,
  params: HumanParams,
  quality: HumanQuality,
): FantasyPartMesh | null {
  const s = clamp(params['head.tusks'] ?? 0, 0, 1);
  if (s <= 0.02) return null;

  const style = (params['fantasy.tuskStyle'] ?? 'orc-lower') as TuskStyle;
  const isUpper = style === 'upper-fangs' || style === 'sabre';
  const headIdx = liveRig.indexByName.get('head') ?? 0;
  const headSkin = normalizeWeights([[headIdx, 1]]);
  const c = anchors.canine;
  const hs = anchors.heightScale;

  const radialSegs = quality === 'low' ? 6 : quality === 'high' ? 12 : 9;
  const lengthSegs = quality === 'low' ? 6 : quality === 'high' ? 12 : 8;

  const builder = new SkinnedPartBuilder();

  for (const side of [-1, 1] as const) {
    const socket = isUpper ? (side > 0 ? c.upperL : c.upperR) : (side > 0 ? c.lowerL : c.lowerR);
    // Root sits recessed behind the vermilion lip border so the tusk emerges organically from inside the mouth
    const rootX = socket[0] * (style === 'boar-curved' ? 1.12 : 1.0);
    const rootY = socket[1] + (isUpper ? 0.0015 * hs : 0.001 * hs);
    const rootZ = socket[2] - (isUpper ? 0.013 * hs : 0.015 * hs);

    const len =
      style === 'sabre'
        ? c.faceH * (0.20 + 0.24 * s)
        : style === 'upper-fangs'
          ? c.faceH * (0.08 + 0.11 * s)
          : style === 'boar-curved'
            ? c.faceH * (0.15 + 0.22 * s)
            : /* orc-lower */ c.faceH * (0.105 + 0.145 * s);
    const baseR =
      style === 'sabre'
        ? c.faceH * (0.032 + 0.022 * s)
        : style === 'upper-fangs'
          ? c.faceH * (0.022 + 0.015 * s)
          : style === 'boar-curved'
            ? c.faceH * (0.040 + 0.028 * s)
            : /* orc-lower */ c.faceH * (0.034 + 0.023 * s);

    const spine: V3[] = [];
    const radii: [number, number][] = [];
    const skins: SkinWeightEntry[] = [];

    for (let i = 0; i <= lengthSegs; i++) {
      const t = i / lengthSegs;
      let cx: number, cy: number, cz: number;
      if (style === 'orc-lower') {
        // Emerges from behind lower lip, sweeps smoothly forward & upward past the upper lip border
        cx = rootX + side * len * (0.14 * t + 0.08 * Math.sin(t * Math.PI * 0.85));
        cy = rootY + len * (0.18 * t + 0.82 * t * t);
        cz = rootZ + 0.015 * hs * Math.sin(t * Math.PI * 0.65) + len * (0.34 * Math.sin(t * Math.PI * 0.66) + 0.05 * t);
      } else if (style === 'boar-curved') {
        // Heavy outward-sweeping tusks emerging from mouth corners and curling up & slightly back
        cx = rootX + side * len * (0.58 * t + 0.16 * Math.sin(t * Math.PI * 0.75));
        cy = rootY + len * (0.12 * t + 0.86 * t * t);
        cz = rootZ + 0.016 * hs * Math.sin(t * Math.PI * 0.58) + len * (0.38 * Math.sin(t * Math.PI * 0.64) - 0.12 * t * t);
      } else if (style === 'upper-fangs') {
        // Crisp predatory upper canines descending cleanly from under the upper lip
        cx = rootX + side * len * 0.06 * t;
        cy = rootY - len * (0.86 * t + 0.14 * t * t);
        cz = rootZ + 0.013 * hs * Math.sin(t * Math.PI * 0.6) + len * 0.20 * Math.sin(t * Math.PI * 0.75);
      } else {
        // Sabre fangs: compressed blade-like canines curving down & subtly inward past chin
        cx = rootX + side * len * (0.09 * Math.sin(t * Math.PI * 0.65));
        cy = rootY - len * (0.94 * t + 0.08 * t * t);
        cz = rootZ + 0.015 * hs * Math.sin(t * Math.PI * 0.48) + len * (0.28 * Math.sin(t * Math.PI * 0.58) - 0.10 * t * t);
      }
      spine.push([cx, cy, cz]);
      // Slight root collar taper + sharp conical tip; sabre fangs are laterally compressed blades
      const taper = Math.pow(Math.max(0.015, 1 - t), 0.76) * (0.92 + 0.08 * Math.sin(Math.min(1, t * 4) * Math.PI * 0.5));
      const rx = baseR * taper * (style === 'sabre' ? 0.62 : 0.88);
      const ry = baseR * taper * (style === 'sabre' ? 1.18 : 1.0);
      radii.push([rx, ry]);
      skins.push(headSkin);
    }

    builder.addSweptTube({
      spine,
      radii,
      skins,
      radialSegs,
      uRange: side < 0 ? [0, 0.48] : [0.52, 1],
      vRange: [0.02, 0.98],
      capStart: true,
      capEnd: true,
      upHint: [0, 0, 1],
      // Subtle longitudinal enamel flutes
      mod: (t, ang, rx, ry) => {
        const flute = 1 + 0.045 * Math.cos(ang * 3) * (1 - t);
        return [rx * flute, ry * flute];
      },
    });
  }

  const geom = builder.toGeometry();

  // Attach jaw-hinged facial expression morphs so lower tusks move in exact lockstep with the lower lip
  const basePos = geom.getAttribute('position') as BufferAttribute;
  const nv = basePos.count;
  const gnm = isGnmFace(morph);
  const { tmjY, tmjZ } = c.face;

  const rotateAroundTmj = (angleRad: number, shiftZ = 0, shiftY = 0): Float32Array => {
    const out = new Float32Array(nv * 3);
    const ca = Math.cos(angleRad);
    const sa = Math.sin(angleRad);
    for (let i = 0; i < nv; i++) {
      const x = basePos.getX(i);
      const y = basePos.getY(i);
      const z = basePos.getZ(i);
      if (isUpper || Math.abs(angleRad) < 1e-6) {
        out[i * 3] = x;
        out[i * 3 + 1] = y + shiftY;
        out[i * 3 + 2] = z + shiftZ;
      } else {
        const ry = y - tmjY;
        const rz = z - tmjZ;
        // Positive angle opens jaw downward/backward matching gnmExpressions & attachFacialExpressions
        out[i * 3] = x;
        out[i * 3 + 1] = tmjY + ry * ca - rz * sa + shiftY;
        out[i * 3 + 2] = tmjZ + ry * sa + rz * ca + shiftZ;
      }
    }
    return out;
  };

  // Match exact jaw opening angles used in gnm-face.ts (0.154 / 0.108 rad) and expressions.ts (11.8° / 8.2°)
  const openAng = gnm ? 0.154 : (11.8 * Math.PI) / 180;
  const ohAng = gnm ? 0.108 : (8.2 * Math.PI) / 180;
  const exprTargets: Array<[string, Float32Array]> = [
    ['mouth_open', rotateAroundTmj(openAng)],
    ['mouth_oh', rotateAroundTmj(ohAng, isUpper ? 0.001 : 0.002)],
    ['mouth_smile', rotateAroundTmj(0, 0, isUpper ? 0.0012 : 0)],
    ['mouth_frown', rotateAroundTmj(isUpper ? 0 : (1.8 * Math.PI) / 180)],
  ];

  geom.morphAttributes.position = exprTargets.map(([name, data]) => {
    const attr = new BufferAttribute(data, 3);
    attr.name = name;
    return attr;
  });
  geom.morphTargetsRelative = false;
  const expressionDict: Record<string, number> = {};
  exprTargets.forEach(([name], idx) => {
    expressionDict[name] = idx;
  });
  (geom.userData as Record<string, unknown>).expressionNames = exprTargets.map(([n]) => n);

  return {
    name: 'head.tusks',
    slot: 'tusks',
    materialKind: 'ivory',
    geometry: geom,
    expressionDict,
  };
}

// ── 3. Horns & Antlers (Skull-Surface Seated, Keratin Ridges, Hair Exclusions) ──

interface HornRootSpec {
  dir: V3;
  baseRadius: number;
  embed: number;
}

function hornRootSpecFor(style: Exclude<HornStyle, 'none'>, size: number, skullSize: number): HornRootSpec {
  const s = size * skullSize;
  if (style === 'oni') return { dir: unit([0.34, 0.56, 0.76]), baseRadius: 0.023 * s, embed: 0.014 * s };
  if (style === 'ram') return { dir: unit([0.58, 0.62, 0.52]), baseRadius: 0.029 * s, embed: 0.016 * s };
  if (style === 'swept') return { dir: unit([0.42, 0.64, 0.64]), baseRadius: 0.020 * s, embed: 0.013 * s };
  if (style === 'antlers') return { dir: unit([0.44, 0.78, 0.44]), baseRadius: 0.016 * s, embed: 0.012 * s };
  /* devil */ return { dir: unit([0.44, 0.60, 0.66]), baseRadius: 0.022 * s, embed: 0.014 * s };
}

/**
 * Compute world-space skull exclusion circles around horn roots so `scalp-hair.ts`
 * parts grown locks cleanly around the bases of horns and antlers.
 */
export function getHornExclusions(morph: MorphEvaluation, params: HumanParams): HornExclusion[] {
  const style = (params['fantasy.horns'] ?? 'none') as HornStyle;
  if (style === 'none') return [];
  const anchors = measureFantasyAnchors(morph);
  const size = clamp(params['fantasy.hornSize'] ?? 1, 0.5, 1.6);
  const spec = hornRootSpecFor(style, size, anchors.skull.size);
  const out: HornExclusion[] = [];
  for (const side of [-1, 1] as const) {
    const dir: V3 = [side * spec.dir[0], spec.dir[1], spec.dir[2]];
    const surfacePt = anchors.skull.on(dir, 0);
    out.push({ center: surfacePt, radius: spec.baseRadius * 1.35 });
  }
  return out;
}

function buildFantasyHorns(
  anchors: FantasyAnchors,
  liveRig: LiveMpfbRig,
  params: HumanParams,
  quality: HumanQuality,
): FantasyPartMesh | null {
  const style = (params['fantasy.horns'] ?? 'none') as HornStyle;
  if (style === 'none') return null;

  const size = clamp(params['fantasy.hornSize'] ?? 1, 0.5, 1.6);
  const sk = anchors.skull;
  const s = size * sk.size;
  const headIdx = liveRig.indexByName.get('head') ?? 0;
  const headSkin = normalizeWeights([[headIdx, 1]]);
  const spec = hornRootSpecFor(style, size, sk.size);

  const radialSegs = quality === 'low' ? 7 : quality === 'high' ? 14 : 10;
  const steps = quality === 'low' ? 12 : quality === 'high' ? 24 : 16;
  const builder = new SkinnedPartBuilder();

  const addBranch = (
    origin: V3,
    len: number,
    r0: number,
    pathFn: (t: number) => V3,
    branchSteps: number,
    uRange: [number, number],
    ridgeAmp: number,
    ridgeFreq: number,
    flareRoot: boolean,
  ) => {
    const spine: V3[] = [];
    const radii: [number, number][] = [];
    const skins: SkinWeightEntry[] = [];
    for (let i = 0; i <= branchSteps; i++) {
      const t = i / branchSteps;
      const off = pathFn(t);
      spine.push([origin[0] + off[0] * len, origin[1] + off[1] * len, origin[2] + off[2] * len]);
      const collar = flareRoot ? 1 + 0.24 * Math.exp(-t * 14) : 1;
      const ridge = 1 + ridgeAmp * Math.sin(t * ridgeFreq * Math.PI) * smoothstep(0.05, 0.16, t) * (1 - 0.7 * t);
      const r = Math.max(0.002 * sk.size, r0 * collar * ridge * Math.pow(Math.max(0.02, 1 - t * 0.94), 0.95));
      radii.push([r * 0.94, r * 1.04]);
      skins.push(headSkin);
    }
    builder.addSweptTube({
      spine,
      radii,
      skins,
      radialSegs,
      uRange,
      vRange: [0.02, 0.98],
      capStart: true,
      capEnd: true,
      upHint: [0, 0, 1],
    });
  };

  for (const side of [-1, 1] as const) {
    const uRange: [number, number] = side < 0 ? [0.01, 0.48] : [0.52, 0.99];
    const dir: V3 = [side * spec.dir[0], spec.dir[1], spec.dir[2]];
    const root = sk.on(dir, -spec.embed);

    if (style === 'devil') {
      const len = 0.24 * s;
      addBranch(
        root,
        len,
        spec.baseRadius,
        (t) => [
          side * (0.42 * t + 0.16 * Math.sin(t * Math.PI)),
          0.56 * t + 0.34 * t * t,
          0.16 * Math.sin(t * Math.PI * 0.65) - 0.56 * t + 0.36 * t * t * t,
        ],
        steps,
        uRange,
        0.065,
        22,
        true,
      );
    } else if (style === 'oni') {
      const len = 0.155 * s;
      addBranch(
        root,
        len,
        spec.baseRadius,
        (t) => [
          side * (0.18 * t + 0.08 * Math.sin(t * Math.PI)),
          0.62 * t + 0.34 * t * t,
          0.44 * t - 0.22 * t * t,
        ],
        Math.max(10, Math.round(steps * 0.75)),
        uRange,
        0.075,
        14,
        true,
      );
    } else if (style === 'ram') {
      // Iconic tight lateral helical coil: rises off temple, wraps back behind ear, drops below ear, curls forward past cheek
      const R0 = 0.092 * s;
      const phi0 = 0.40;
      const phi1 = Math.PI * 1.92;
      const yStart = R0 * Math.sin(phi0);
      const zStart = R0 * Math.cos(phi0);
      addBranch(
        root,
        1,
        spec.baseRadius,
        (t) => {
          const phi = lerp(phi0, phi1, t);
          const r = R0 * (1 - 0.24 * t);
          return [
            side * (0.044 * s * Math.sin(t * Math.PI * 0.78) + 0.072 * s * t + 0.018 * s * t * t),
            r * Math.sin(phi) - yStart,
            r * Math.cos(phi) - zStart,
          ];
        },
        Math.round(steps * 1.5),
        uRange,
        0.12,
        32,
        true,
      );
    } else if (style === 'swept') {
      const len = 0.34 * s;
      addBranch(
        root,
        len,
        spec.baseRadius,
        (t) => [
          side * (0.36 * t + 0.12 * Math.sin(t * Math.PI)),
          0.44 * t + 0.16 * Math.sin(t * Math.PI * 0.8),
          -0.82 * t + 0.18 * t * t,
        ],
        steps,
        uRange,
        0.06,
        28,
        true,
      );
    } else {
      // Antlers: main sweeping beam + brow, bez, trez, and crown fork tines
      const len = 0.34 * s;
      const beamFn = (t: number): V3 => [
        side * (0.56 * t + 0.24 * Math.sin(t * Math.PI * 0.9)),
        0.72 * t + 0.24 * t * t,
        -0.44 * t + 0.34 * t * t,
      ];
      addBranch(root, len, spec.baseRadius, beamFn, steps, uRange, 0.035, 16, true);
      const ptOnBeam = (t: number): V3 => {
        const off = beamFn(t);
        return [root[0] + off[0] * len, root[1] + off[1] * len, root[2] + off[2] * len];
      };
      const tineSteps = Math.max(6, Math.round(steps * 0.45));
      // Brow tine (forward)
      addBranch(
        ptOnBeam(0.22),
        len * 0.36,
        spec.baseRadius * 0.54,
        (t) => [side * 0.18 * t, 0.48 * t + 0.18 * t * t, 0.84 * t],
        tineSteps,
        uRange,
        0.025,
        8,
        false,
      );
      // Bez/trez tine (up & forward)
      addBranch(
        ptOnBeam(0.52),
        len * 0.42,
        spec.baseRadius * 0.48,
        (t) => [side * 0.22 * t, 0.84 * t + 0.12 * t * t, 0.46 * t],
        tineSteps,
        uRange,
        0.025,
        8,
        false,
      );
      // Crown fork tine (rear-upward)
      addBranch(
        ptOnBeam(0.76),
        len * 0.34,
        spec.baseRadius * 0.42,
        (t) => [side * 0.34 * t, 0.86 * t, -0.34 * t],
        tineSteps,
        uRange,
        0.02,
        6,
        false,
      );
    }
  }

  return {
    name: 'fantasy.horns',
    slot: 'horns',
    materialKind: 'horn',
    geometry: builder.toGeometry(),
  };
}

// ── 4. Articulated Wings (Bat/Dragon, Feathered, Fairy, Bone) ────────────────

function buildFantasyWings(
  anchors: FantasyAnchors,
  wingPlan: WingJointPlan | undefined,
  liveRig: LiveMpfbRig,
  params: HumanParams,
  quality: HumanQuality,
): FantasyPartMesh[] {
  const style = (params['fantasy.wings'] ?? 'none') as WingStyle;
  if (style === 'none' || !wingPlan) return [];

  const hs = anchors.heightScale;
  const span = clamp(params['fantasy.wingSpan'] ?? 1, 0.5, 1.6);
  const fold = clamp(params['fantasy.wingFold'] ?? 0.15, 0, 1);
  const s = hs * span;

  const spineIdx = liveRig.indexByName.get(wingPlan.parentBone) ?? liveRig.indexByName.get('spine_04') ?? 0;
  const rootIdx = liveRig.indexByName.get('wing_root') ?? spineIdx;
  const bone = (name: string, fb: number) => liveRig.indexByName.get(name) ?? fb;

  const frameBuilder = new SkinnedPartBuilder();
  const membraneBuilder = new SkinnedPartBuilder();
  const featherBuilder = new SkinnedPartBuilder();
  const clawBuilder = new SkinnedPartBuilder();

  const tubeSegs = quality === 'low' ? 6 : quality === 'high' ? 10 : 8;
  const patchU = quality === 'low' ? 5 : quality === 'high' ? 10 : 7;
  const patchV = quality === 'low' ? 5 : quality === 'high' ? 10 : 7;

  for (const side of [1, -1] as const) {
    const suf = side > 0 ? 'l' : 'r';
    const b1 = bone(`wing_01_${suf}`, rootIdx);
    const b2 = bone(`wing_02_${suf}`, b1);
    const b3 = bone(`wing_03_${suf}`, b2);
    const j = side > 0 ? wingPlan.left : wingPlan.right;
    const uOff = side > 0 ? 0.52 : 0.02;
    const uSpan = 0.46;

    const skinRoot = normalizeWeights([[spineIdx, 0.55], [b1, 0.45]]);
    const skinHumMid = normalizeWeights([[b1, 0.85], [b2, 0.15]]);
    const skinElbow = normalizeWeights([[b1, 0.45], [b2, 0.55]]);
    const skinForeMid = normalizeWeights([[b2, 0.80], [b3, 0.20]]);
    const skinWrist = normalizeWeights([[b2, 0.25], [b3, 0.75]]);
    const skinDist = normalizeWeights([[b3, 1.0]]);

    // Scapular base anchor pad seated into back muscle (all wing styles)
    const rootBack: V3 = [
      j.shoulder[0] - side * 0.012 * hs,
      j.shoulder[1] - 0.008 * hs,
      j.shoulder[2] + 0.010 * hs,
    ];

    if (style === 'bat' || style === 'bone') {
      const isBone = style === 'bone';
      const armRad = (isBone ? 0.018 : 0.026) * hs * Math.sqrt(span);
      // 1. Wing arm: root -> shoulder -> elbow -> wrist
      const armSpine: V3[] = [
        rootBack,
        j.shoulder,
        [lerp(j.shoulder[0], j.elbow[0], 0.5), lerp(j.shoulder[1], j.elbow[1], 0.5) + 0.01 * s, lerp(j.shoulder[2], j.elbow[2], 0.5)],
        j.elbow,
        [lerp(j.elbow[0], j.wrist[0], 0.5), lerp(j.elbow[1], j.wrist[1], 0.5) + 0.015 * s, lerp(j.elbow[2], j.wrist[2], 0.5)],
        j.wrist,
      ];
      const armRadii: [number, number][] = [
        [armRad * 1.45, armRad * 1.35],
        [armRad * 1.15, armRad * 1.10],
        [armRad * (isBone ? 0.72 : 0.94), armRad * (isBone ? 0.72 : 0.92)],
        [armRad * (isBone ? 1.05 : 0.90), armRad * (isBone ? 1.02 : 0.88)],
        [armRad * (isBone ? 0.62 : 0.76), armRad * (isBone ? 0.62 : 0.74)],
        [armRad * (isBone ? 0.94 : 0.80), armRad * (isBone ? 0.92 : 0.78)],
      ];
      const armSkins = [skinRoot, skinRoot, skinHumMid, skinElbow, skinForeMid, skinWrist];
      frameBuilder.addSweptTube({
        spine: armSpine,
        radii: armRadii,
        skins: armSkins,
        radialSegs: tubeSegs,
        uRange: [uOff, uOff + uSpan * 0.45],
        vRange: [0.02, 0.98],
        capStart: true,
        capEnd: true,
        upHint: [0, 1, 0],
      });

      // Carpal thumb claw at wrist apex
      const clawDir = unit([side * 0.35, 0.88, 0.32]);
      const clawLen = 0.075 * s;
      const clawSpine: V3[] = [0, 0.35, 0.7, 1].map((t) => [
        j.wrist[0] + clawDir[0] * clawLen * t + side * 0.012 * s * t * t,
        j.wrist[1] + clawDir[1] * clawLen * t,
        j.wrist[2] + clawDir[2] * clawLen * t + 0.022 * s * t * t,
      ]);
      (isBone ? frameBuilder : clawBuilder).addSweptTube({
        spine: clawSpine,
        radii: [0, 0.35, 0.7, 1].map((t) => {
          const r = armRad * 0.46 * Math.pow(Math.max(0.05, 1 - t), 0.82);
          return [r, r];
        }),
        skins: [skinWrist, skinDist, skinDist, skinDist],
        radialSegs: Math.max(5, tubeSegs - 2),
        uRange: [uOff, uOff + uSpan * 0.2],
        vRange: [0.02, 0.98],
        capStart: true,
        capEnd: true,
      });

      // 2. Four radiating finger phalangeal spars from wrist (`wing_03`)
      const armDir = unit(sub(j.wrist, j.elbow));
      const fingerSpecs: ReadonlyArray<{ len: number; out: number; up: number; back: number }> = [
        // Leading-edge outer digit (longest wingtip)
        { len: 0.68 * s, out: lerp(0.92, 0.28, fold), up: lerp(0.14, -0.78, fold), back: lerp(-0.34, -0.52, fold) },
        // Second digit
        { len: 0.66 * s, out: lerp(0.72, 0.20, fold), up: lerp(-0.46, -0.90, fold), back: lerp(-0.48, -0.38, fold) },
        // Third digit
        { len: 0.58 * s, out: lerp(0.42, 0.12, fold), up: lerp(-0.78, -0.94, fold), back: lerp(-0.48, -0.30, fold) },
        // Fourth digit (trailing inner strut sweeping down toward waist)
        { len: 0.46 * s, out: lerp(0.10, 0.04, fold), up: lerp(-0.92, -0.96, fold), back: lerp(-0.42, -0.26, fold) },
      ];

      const fingerChains: V3[][] = [];
      const fSteps = quality === 'low' ? 4 : 6;
      for (let fi = 0; fi < fingerSpecs.length; fi++) {
        const fs = fingerSpecs[fi]!;
        const d = unit([side * fs.out, fs.up, fs.back]);
        const chain: V3[] = [];
        const fRadii: [number, number][] = [];
        const fSkins: SkinWeightEntry[] = [];
        const rBase = armRad * (0.48 - fi * 0.05);
        for (let k = 0; k <= fSteps; k++) {
          const t = k / fSteps;
          // Gentle natural anatomical bow along each phalanx spar
          const bow = Math.sin(t * Math.PI) * 0.045 * fs.len;
          const pt: V3 = [
            j.wrist[0] + d[0] * fs.len * t + armDir[0] * bow * 0.35,
            j.wrist[1] + d[1] * fs.len * t + bow * (fi === 0 ? 0.55 : 0.20),
            j.wrist[2] + d[2] * fs.len * t - bow * 0.35,
          ];
          chain.push(pt);
          const knuckle = isBone ? 1 + 0.28 * Math.exp(-Math.pow((t - 0.52) / 0.07, 2)) : 1;
          const r = Math.max(0.0025 * hs, rBase * knuckle * Math.pow(Math.max(0.08, 1 - t * 0.86), 0.85));
          fRadii.push([r, r]);
          fSkins.push(t < 0.15 ? skinWrist : skinDist);
        }
        fingerChains.push(chain);
        frameBuilder.addSweptTube({
          spine: chain,
          radii: fRadii,
          skins: fSkins,
          radialSegs: Math.max(5, tubeSegs - 2),
          uRange: [uOff + uSpan * (0.48 + fi * 0.12), uOff + uSpan * (0.59 + fi * 0.12)],
          vRange: [0.02, 0.98],
          capStart: true,
          capEnd: true,
          upHint: [0, 0, -1],
        });
      }

      // 3. Tensioned catenary patagium membrane panels (bat / dragon only)
      if (!isBone) {
        const sampleChain = (chain: readonly V3[], t: number): V3 => {
          const f = clamp(t, 0, 1) * (chain.length - 1);
          const i0 = Math.floor(f);
          const i1 = Math.min(chain.length - 1, i0 + 1);
          const a = chain[i0]!;
          const b = chain[i1]!;
          const frac = f - i0;
          return [lerp(a[0], b[0], frac), lerp(a[1], b[1], frac), lerp(a[2], b[2], frac)];
        };

        const addMembranePanel = (
          chainA: readonly V3[],
          chainB: readonly V3[],
          skinA: (v: number) => SkinWeightEntry,
          skinB: (v: number) => SkinWeightEntry,
          scallopDepth: number,
          billow: number,
          panelIdx: number,
        ) => {
          const pU0 = uOff + (panelIdx / 5) * uSpan;
          const pU1 = uOff + ((panelIdx + 1) / 5) * uSpan;
          const evalSurface = (u: number, v: number) => {
            // Parabolic catenary scallop pulls trailing edge (v -> 1) inward along finger length
            const arch = 4 * u * (1 - u);
            const vEff = v * (1 - scallopDepth * arch * v);
            const pA = sampleChain(chainA, vEff);
            const pB = sampleChain(chainB, vEff);
            const basePt: V3 = [lerp(pA[0], pB[0], u), lerp(pA[1], pB[1], u), lerp(pA[2], pB[2], u)];
            // Subtle aerodynamic camber billow forward-upward in membrane belly
            const camber = billow * arch * Math.sin(v * Math.PI * 0.85);
            const pt: V3 = [basePt[0], basePt[1] + camber * 0.35, basePt[2] + camber];
            const sA = skinA(vEff);
            const sB = skinB(vEff);
            const pairs: [number, number][] = [];
            for (let k = 0; k < 4; k++) {
              if (sA.ws[k] > 0) pairs.push([sA.ids[k], sA.ws[k] * (1 - u)]);
              if (sB.ws[k] > 0) pairs.push([sB.ids[k], sB.ws[k] * u]);
            }
            return { p: pt, uv: [lerp(pU0, pU1, u), clamp(v, 0.02, 0.98)] as [number, number], skin: normalizeWeights(pairs) };
          };
          membraneBuilder.addGridPatch(patchV, patchU, evalSurface, side < 0);
        };

        // Interdigital panels (digits 0-1, 1-2, 2-3)
        for (let p = 0; p < 3; p++) {
          addMembranePanel(
            fingerChains[p]!,
            fingerChains[p + 1]!,
            (v) => (v < 0.2 ? skinWrist : skinDist),
            (v) => (v < 0.2 ? skinWrist : skinDist),
            0.22,
            0.018 * s,
            p,
          );
        }

        // Plagiopatagium: connects inner digit 3 back to elbow & lower flank below scapula
        const flankAnchor: V3 = [
          j.shoulder[0] * 0.90,
          j.shoulder[1] - 0.28 * hs,
          anchors.wings.backZ + 0.008 * hs,
        ];
        const innerBodyEdge: V3[] = [
          j.wrist,
          j.elbow,
          [lerp(j.shoulder[0], flankAnchor[0], 0.45), lerp(j.shoulder[1], flankAnchor[1], 0.45), lerp(j.shoulder[2], flankAnchor[2], 0.45)],
          flankAnchor,
        ];
        addMembranePanel(
          fingerChains[3]!,
          innerBodyEdge,
          (v) => (v < 0.2 ? skinWrist : skinDist),
          (v) =>
            v < 0.34
              ? normalizeWeights([[b3, 1 - v * 2.5], [b2, v * 2.5]])
              : v < 0.68
                ? normalizeWeights([[b2, 1 - (v - 0.34) * 2.5], [b1, (v - 0.34) * 2.5]])
                : normalizeWeights([[b1, 0.4], [spineIdx, 0.6]]),
          0.26,
          0.022 * s,
          3,
        );

        // Leading-edge propatagium between shoulder -> elbow -> wrist
        const leadA: V3[] = [j.shoulder, j.elbow];
        const leadB: V3[] = [j.shoulder, j.wrist];
        addMembranePanel(
          leadA,
          leadB,
          (v) => normalizeWeights([[b1, 1 - v * 0.6], [b2, v * 0.6]]),
          (v) => normalizeWeights([[b1, 1 - v], [b3, v]]),
          0.08,
          0.008 * s,
          4,
        );
      }
    } else if (style === 'feathered') {
      // Feathered avian/angel wings: sculpted covert arm + lush layered overlapping shingles (zero comb gaps)
      const armRad = 0.036 * hs * Math.sqrt(span);
      frameBuilder.addSweptTube({
        spine: [rootBack, j.shoulder, j.elbow, j.wrist],
        radii: [
          [armRad * 1.45, armRad * 1.25],
          [armRad * 1.35, armRad * 1.12],
          [armRad * 1.12, armRad * 0.92],
          [armRad * 0.68, armRad * 0.58],
        ],
        skins: [skinRoot, skinRoot, skinElbow, skinWrist],
        radialSegs: tubeSegs,
        uRange: [uOff, uOff + uSpan * 0.35],
        vRange: [0.02, 0.98],
        capStart: true,
        capEnd: true,
      });

      const addFeather = (
        target: SkinnedPartBuilder,
        origin: V3,
        dir: V3,
        widthVec: V3,
        length: number,
        width: number,
        droop: number,
        skin: SkinWeightEntry,
        uvBand: [number, number],
      ) => {
        const d = unit(dir);
        const wv = unit(sub(widthVec, scale(d, dot(widthVec, d))));
        const nv = unit(cross(d, wv));
        const fRows = quality === 'low' ? 4 : 6;
        const fCols = 4;
        target.addGridPatch(
          fRows,
          fCols,
          (u, v) => {
            // Broad overlapping vane along inner 78%, gently tapering to a rounded/feathered tip
            const baseRamp = smoothstep(0.0, 0.14, v);
            const tipTaper = 1 - Math.pow(Math.max(0, (v - 0.58) / 0.42), 1.85) * 0.88;
            const profile = Math.max(0.08, (0.35 + 0.65 * baseRamp) * tipTaper);
            const halfW = 0.5 * width * profile;
            const across = (u - 0.5) * 2;
            const camber = (1 - across * across) * 0.009 * hs;
            const sag = droop * v * v;
            const p: V3 = [
              origin[0] + d[0] * length * v + wv[0] * across * halfW + nv[0] * camber,
              origin[1] + d[1] * length * v + wv[1] * across * halfW + nv[1] * camber - sag,
              origin[2] + d[2] * length * v + wv[2] * across * halfW + nv[2] * camber - sag * 0.25,
            ];
            return {
              p,
              uv: [lerp(uvBand[0], uvBand[1], u), clamp(v, 0.02, 0.98)],
              skin,
            };
          },
          side < 0,
        );
      };

      const numPrimaries = quality === 'low' ? 8 : quality === 'high' ? 14 : 11;
      const numSecondaries = quality === 'low' ? 7 : quality === 'high' ? 12 : 10;
      const numTertials = quality === 'low' ? 5 : quality === 'high' ? 8 : 6;

      // Primaries: lush shingled flight fan from wrist (`wing_03`)
      for (let i = 0; i < numPrimaries; i++) {
        const f = i / Math.max(1, numPrimaries - 1);
        const org: V3 = [
          lerp(j.elbow[0], j.wrist[0], 0.68 + 0.32 * f),
          lerp(j.elbow[1], j.wrist[1], 0.68 + 0.32 * f),
          lerp(j.elbow[2], j.wrist[2], 0.68 + 0.32 * f) - 0.0025 * i * hs,
        ];
        const out = lerp(0.36, 0.96, f) * lerp(1, 0.30, fold);
        const up = lerp(-0.88, 0.14, f) - fold * 0.52;
        const back = lerp(-0.34, -0.24, f) - fold * 0.24;
        const fLen = lerp(0.50, 0.72, Math.sin(f * Math.PI * 0.72 + 0.28)) * s;
        const fWidth = 0.115 * s;
        addFeather(
          featherBuilder,
          org,
          [side * out, up, back],
          [side * 0.28, 0.85, -0.35],
          fLen,
          fWidth,
          0.055 * s,
          skinDist,
          [uOff + uSpan * 0.4, uOff + uSpan],
        );
        // Primary upper coverts layered cleanly over the quill roots
        addFeather(
          frameBuilder,
          [org[0], org[1] + 0.012 * hs, org[2] - 0.012 * hs],
          [side * out, up, back - 0.05],
          [side * 0.28, 0.85, -0.35],
          fLen * 0.46,
          fWidth * 0.98,
          0.018 * s,
          skinWrist,
          [uOff, uOff + uSpan * 0.38],
        );
      }

      // Secondaries + tiered median & lesser coverts along forearm (`wing_02` -> `wing_03`)
      for (let i = 0; i < numSecondaries; i++) {
        const f = i / Math.max(1, numSecondaries - 1);
        const org: V3 = [
          lerp(j.elbow[0], j.wrist[0], f * 0.88),
          lerp(j.elbow[1], j.wrist[1], f * 0.88),
          lerp(j.elbow[2], j.wrist[2], f * 0.88) - 0.002 * i * hs,
        ];
        const skin = normalizeWeights([[b2, 1 - f * 0.7], [b3, f * 0.7]]);
        const dir: V3 = [side * lerp(0.14, 0.42, f) * lerp(1, 0.35, fold), lerp(-0.94, -0.80, f), -0.32 - fold * 0.18];
        const sLen = lerp(0.46, 0.56, f) * s;
        // Main secondary flight feather
        addFeather(
          featherBuilder,
          org,
          dir,
          [side * 0.88, 0.22, -0.18],
          sLen,
          0.118 * s,
          0.042 * s,
          skin,
          [uOff + uSpan * 0.35, uOff + uSpan * 0.95],
        );
        // Median covert row (shingled over top 58% of secondaries)
        addFeather(
          frameBuilder,
          [org[0], org[1] + 0.010 * hs, org[2] - 0.012 * hs],
          dir,
          [side * 0.88, 0.22, -0.18],
          sLen * 0.58,
          0.115 * s,
          0.022 * s,
          skin,
          [uOff, uOff + uSpan * 0.38],
        );
        // Lesser upper shoulder covert row (plush leading-edge volume)
        if (i % 2 === 0) {
          addFeather(
            frameBuilder,
            [org[0], org[1] + 0.018 * hs, org[2] - 0.022 * hs],
            dir,
            [side * 0.88, 0.22, -0.18],
            sLen * 0.32,
            0.125 * s,
            0.010 * s,
            skin,
            [uOff, uOff + uSpan * 0.38],
          );
        }
      }

      // Tertials bridging humerus (`wing_01` -> `wing_02`) into the back
      for (let i = 0; i < numTertials; i++) {
        const f = i / Math.max(1, numTertials - 1);
        const org: V3 = [
          lerp(j.shoulder[0], j.elbow[0], 0.10 + 0.90 * f),
          lerp(j.shoulder[1], j.elbow[1], 0.10 + 0.90 * f),
          lerp(j.shoulder[2], j.elbow[2], 0.10 + 0.90 * f) - 0.008 * hs,
        ];
        const skin = normalizeWeights([[spineIdx, (1 - f) * 0.35], [b1, 0.65 - f * 0.3], [b2, f * 0.65]]);
        const tDir: V3 = [side * 0.12 * lerp(1, 0.35, fold), -0.95, -0.28];
        const tLen = lerp(0.32, 0.44, f) * s;
        addFeather(
          featherBuilder,
          org,
          tDir,
          [side * 0.88, 0.2, -0.18],
          tLen,
          0.115 * s,
          0.026 * s,
          skin,
          [uOff + uSpan * 0.35, uOff + uSpan * 0.95],
        );
        addFeather(
          frameBuilder,
          [org[0], org[1] + 0.014 * hs, org[2] - 0.016 * hs],
          tDir,
          [side * 0.88, 0.2, -0.18],
          tLen * 0.56,
          0.112 * s,
          0.014 * s,
          skin,
          [uOff, uOff + uSpan * 0.38],
        );
      }
    } else if (style === 'fairy') {
      // Paired graceful translucent butterfly/fae forewing & hindwing lobes with crisp vein framing
      const foreTip: V3 = [
        j.shoulder[0] + side * lerp(0.74, 0.26, fold) * s,
        j.shoulder[1] + lerp(0.52, 0.24, fold) * s,
        j.shoulder[2] - lerp(0.32, 0.46, fold) * s,
      ];
      const foreMid: V3 = [
        j.shoulder[0] + side * lerp(0.62, 0.20, fold) * s,
        j.shoulder[1] + lerp(0.08, 0.02, fold) * s,
        j.shoulder[2] - lerp(0.34, 0.44, fold) * s,
      ];
      const hindOut: V3 = [
        j.shoulder[0] + side * lerp(0.46, 0.16, fold) * s,
        j.shoulder[1] - lerp(0.08, 0.10, fold) * s,
        j.shoulder[2] - lerp(0.32, 0.42, fold) * s,
      ];
      const hindTip: V3 = [
        j.shoulder[0] + side * lerp(0.34, 0.12, fold) * s,
        j.shoulder[1] - lerp(0.42, 0.46, fold) * s,
        j.shoulder[2] - lerp(0.28, 0.38, fold) * s,
      ];

      // Sculpted ornamental vein ribs on both forewing and hindwing so the wing outline reads crisply from every view
      const addVein = (tip: V3, liftY: number, r0: number, u0: number, u1: number) => {
        const mid: V3 = [
          lerp(j.shoulder[0], tip[0], 0.52),
          lerp(j.shoulder[1], tip[1], 0.52) + liftY * s,
          lerp(j.shoulder[2], tip[2], 0.52) - 0.015 * s,
        ];
        frameBuilder.addSweptTube({
          spine: [rootBack, j.shoulder, mid, tip],
          radii: [[r0 * 1.1, r0 * 1.1], [r0, r0], [r0 * 0.65, r0 * 0.65], [r0 * 0.28, r0 * 0.28]],
          skins: [skinRoot, skinRoot, skinElbow, skinDist],
          radialSegs: 5,
          uRange: [u0, u1],
          capStart: true,
          capEnd: true,
        });
      };
      addVein(foreTip, 0.045, 0.009 * hs, uOff, uOff + uSpan * 0.24);
      addVein(foreMid, 0.012, 0.0065 * hs, uOff + uSpan * 0.25, uOff + uSpan * 0.48);
      addVein(hindOut, 0.005, 0.006 * hs, uOff + uSpan * 0.50, uOff + uSpan * 0.72);
      addVein(hindTip, -0.018, 0.0065 * hs, uOff + uSpan * 0.74, uOff + uSpan * 0.98);

      const addLobe = (apex: V3, outer: V3, lobeIdx: number) => {
        const lU0 = uOff + (lobeIdx === 0 ? 0 : uSpan * 0.5);
        const lU1 = uOff + (lobeIdx === 0 ? uSpan * 0.48 : uSpan);
        membraneBuilder.addGridPatch(
          patchV,
          patchU,
          (u, v) => {
            // Butterfly petal envelope with crisp rounded margin and waist pinch between lobes
            const bulge = Math.sin(u * Math.PI);
            const reach = Math.pow(v, 0.80) * (0.68 + 0.34 * Math.pow(bulge, 0.45));
            const edgePt: V3 = [
              lerp(apex[0], outer[0], u),
              lerp(apex[1], outer[1], u),
              lerp(apex[2], outer[2], u),
            ];
            const p: V3 = [
              lerp(j.shoulder[0], edgePt[0], reach),
              lerp(j.shoulder[1], edgePt[1], reach) + 0.022 * s * bulge * Math.sin(v * Math.PI),
              lerp(j.shoulder[2], edgePt[2], reach) - 0.012 * s * bulge * Math.sin(v * Math.PI),
            ];
            const skin =
              v < 0.25
                ? skinRoot
                : v < 0.65
                  ? normalizeWeights([[b1, 0.45], [b2, 0.55]])
                  : skinDist;
            return { p, uv: [lerp(lU0, lU1, u), clamp(v, 0.02, 0.98)], skin };
          },
          side < 0,
        );
      };
      addLobe(foreTip, foreMid, 0);
      addLobe(hindOut, hindTip, 1);
    }
  }

  const out: FantasyPartMesh[] = [];
  if (frameBuilder.pos.length > 0) {
    out.push({
      name: 'fantasy.wings',
      slot: 'wings',
      materialKind: style === 'bone' ? 'ivory' : style === 'feathered' ? 'wingFeather' : 'wing',
      geometry: frameBuilder.toGeometry(),
    });
  }
  if (clawBuilder.pos.length > 0) {
    out.push({
      name: 'fantasy.wings.claws',
      slot: 'wings',
      materialKind: 'horn',
      geometry: clawBuilder.toGeometry(),
    });
  }
  if (membraneBuilder.pos.length > 0) {
    out.push({
      name: 'fantasy.wings.membrane',
      slot: 'wings',
      materialKind: 'wingMembrane',
      geometry: membraneBuilder.toGeometry(),
    });
  }
  if (featherBuilder.pos.length > 0) {
    out.push({
      name: 'fantasy.wings.feathers',
      slot: 'wings',
      materialKind: 'wingFeather',
      geometry: featherBuilder.toGeometry(),
    });
  }
  return out;
}

// ── 5. Articulated Gravity-Settled Tail (Demon, Reptile, Feline, Tufted) ─────

function buildFantasyTail(
  anchors: FantasyAnchors,
  tailPlan: TailJointPlan | undefined,
  liveRig: LiveMpfbRig,
  params: HumanParams,
  quality: HumanQuality,
): FantasyPartMesh[] {
  const style = (params['fantasy.tail'] ?? 'none') as TailStyle;
  if (style === 'none' || !tailPlan) return [];

  const hs = anchors.heightScale;
  const thick = clamp(params['fantasy.tailThickness'] ?? 1, 0.6, 1.5);
  const pelvisIdx = liveRig.indexByName.get(tailPlan.parentBone) ?? liveRig.indexByName.get('pelvis') ?? 0;
  const chainBones = [1, 2, 3, 4, 5].map((n) => liveRig.indexByName.get(`tail_0${n}`) ?? pelvisIdx);

  // Smooth Catmull-Rom interpolation across the 5 gravity-settled bone pivots + tip
  const ctrl: V3[] = [...tailPlan.joints, tailPlan.tip];
  const evalCtrl = (t: number): V3 => {
    const segs = ctrl.length - 1;
    const f = clamp(t, 0, 1) * segs;
    const i1 = Math.min(segs - 1, Math.floor(f));
    const u = f - i1;
    const p0 = ctrl[Math.max(0, i1 - 1)]!;
    const p1 = ctrl[i1]!;
    const p2 = ctrl[Math.min(segs, i1 + 1)]!;
    const p3 = ctrl[Math.min(segs, i1 + 2)]!;
    const u2 = u * u;
    const u3 = u2 * u;
    const out: V3 = [0, 0, 0];
    for (let k = 0; k < 3; k++) {
      out[k] =
        0.5 *
        (2 * p1[k]! +
          (-p0[k]! + p2[k]!) * u +
          (2 * p0[k]! - 5 * p1[k]! + 4 * p2[k]! - p3[k]!) * u2 +
          (-p0[k]! + 3 * p1[k]! - 3 * p2[k]! + p3[k]!) * u3);
    }
    return out;
  };

  const skinAtT = (t: number): SkinWeightEntry => {
    if (t < 0.06) {
      const wTail = smoothstep(0, 0.06, t);
      return normalizeWeights([[pelvisIdx, 1 - wTail], [chainBones[0]!, wTail]]);
    }
    const f = clamp(t, 0, 1) * (chainBones.length - 1);
    const b0 = Math.floor(f);
    const b1 = Math.min(chainBones.length - 1, b0 + 1);
    const frac = smoothstep(0, 1, f - b0);
    return normalizeWeights([[chainBones[b0]!, 1 - frac], [chainBones[b1]!, frac]]);
  };

  const shaftSteps = quality === 'low' ? 14 : quality === 'high' ? 30 : 22;
  const radialSegs = quality === 'low' ? 7 : quality === 'high' ? 14 : 10;

  const baseR =
    (style === 'reptile' ? 0.048 : style === 'feline' ? 0.023 : style === 'tufted' ? 0.018 : /* demon */ 0.026) *
    hs *
    thick;

  const spine: V3[] = [];
  const radii: [number, number][] = [];
  const skins: SkinWeightEntry[] = [];

  for (let i = 0; i <= shaftSteps; i++) {
    const t = i / shaftSteps;
    spine.push(evalCtrl(t));
    // Fleshy root collar flares into the sacrum so the join sits smoothly under clothes or bare skin
    const collar = 1 + 0.30 * Math.exp(-t * 14);
    const taper =
      style === 'feline'
        ? 0.58 + 0.42 * (1 - t * 0.55)
        : style === 'reptile'
          ? Math.pow(Math.max(0.08, 1 - t * 0.90), 1.15)
          : Math.pow(Math.max(0.16, 1 - t * 0.80), 0.85);
    const rx = baseR * collar * taper * (style === 'reptile' ? 0.92 : 1.0);
    const ry = baseR * collar * taper * (style === 'reptile' ? 1.10 : 1.0);
    radii.push([rx, ry]);
    skins.push(skinAtT(t));
  }

  const tailBuilder = new SkinnedPartBuilder();
  const accentBuilder = new SkinnedPartBuilder();

  tailBuilder.addSweptTube({
    spine,
    radii,
    skins,
    radialSegs,
    uRange: [0.02, 0.72],
    vRange: [0.02, 0.98],
    capStart: true,
    capEnd: true,
    upHint: [0, 1, 0],
    // Reptile tails get a subtle dorsal keel & flattened ventral belly
    mod:
      style === 'reptile'
        ? (t, ang, rx, ry) => {
            const sa = Math.sin(ang);
            const keel = sa > 0.5 ? 1 + 0.16 * (sa - 0.5) * (1 - t * 0.5) : sa < -0.3 ? 0.88 : 1;
            return [rx, ry * keel];
          }
        : undefined,
  });

  // Style-specific tip & dorsal sculpts
  const tipPos = spine[spine.length - 1]!;
  const tipTan = unit(sub(tipPos, spine[spine.length - 2]!));
  const tipRight = unit(cross(tipTan, [0, 1, 0]));
  const tipUp = unit(cross(tipRight, tipTan));
  const tipSkin = normalizeWeights([[chainBones[4]!, 1]]);

  if (style === 'demon') {
    // Beveled diamond / heart-spade arrowhead fluke at the tail tip
    const spadeLen = 0.115 * hs * thick;
    const spadeHalfW = 0.052 * hs * thick;
    const spadeThick = 0.014 * hs * thick;
    const spadeStart = add(tipPos, tipTan, -0.018 * hs);
    const addSpadeFace = (faceSign: 1 | -1) => {
      tailBuilder.addGridPatch(
        6,
        4,
        (u, v) => {
          // Heart-barbed diamond outline: flares outward at v=0.32, tapers sharply to point at v=1
          const halfW =
            v < 0.32
              ? spadeHalfW * Math.sin((v / 0.32) * Math.PI * 0.5) * 1.05
              : spadeHalfW * Math.pow(Math.max(0, 1 - (v - 0.32) / 0.68), 0.85);
          const across = (u - 0.5) * 2; // -1..+1
          const ridge = (1 - Math.abs(across)) * spadeThick * (1 - v * 0.72);
          // Slight rearward barb sweep at widest shoulders
          const barbBack = -Math.abs(across) * 0.022 * hs * Math.exp(-Math.pow((v - 0.25) / 0.18, 2));
          const p: V3 = [
            spadeStart[0] + tipTan[0] * (spadeLen * v + barbBack) + tipRight[0] * across * halfW + tipUp[0] * faceSign * ridge,
            spadeStart[1] + tipTan[1] * (spadeLen * v + barbBack) + tipRight[1] * across * halfW + tipUp[1] * faceSign * ridge,
            spadeStart[2] + tipTan[2] * (spadeLen * v + barbBack) + tipRight[2] * across * halfW + tipUp[2] * faceSign * ridge,
          ];
          return {
            p,
            uv: [lerp(0.75, 0.98, u), clamp(v, 0.02, 0.98)],
            skin: tipSkin,
          };
        },
        faceSign < 0,
      );
    };
    addSpadeFace(1);
    addSpadeFace(-1);
  } else if (style === 'reptile') {
    // Dorsal osteoderm ridge spines marching down the upper crest of the reptile tail
    const spineCount = quality === 'low' ? 6 : 10;
    for (let k = 0; k < spineCount; k++) {
      const t = 0.10 + (k / Math.max(1, spineCount - 1)) * 0.78;
      const p0 = evalCtrl(t);
      const tan = unit(sub(evalCtrl(Math.min(1, t + 0.03)), p0));
      const right = unit(cross(tan, [0, 1, 0]));
      const up = unit(cross(right, tan));
      const rLocal = baseR * Math.pow(Math.max(0.12, 1 - t * 0.9), 1.15);
      const rootPt = add(p0, up, rLocal * 0.85);
      const spikeLen = (0.038 * (1 - 0.55 * t)) * hs * thick;
      const spikeDir = unit(add(up, tan, 0.45));
      const spikeSkin = skinAtT(t);
      accentBuilder.addSweptTube({
        spine: [
          rootPt,
          add(rootPt, spikeDir, spikeLen * 0.55),
          add(rootPt, spikeDir, spikeLen),
        ],
        radii: [
          [rLocal * 0.24, rLocal * 0.48],
          [rLocal * 0.14, rLocal * 0.28],
          [0.0015 * hs, 0.002 * hs],
        ],
        skins: [spikeSkin, spikeSkin, spikeSkin],
        radialSegs: 5,
        uRange: [0.02, 0.98],
        vRange: [0.02, 0.98],
        capStart: true,
        capEnd: true,
      });
    }
  } else if (style === 'tufted') {
    // Layered radiating fur/hair tuft at the tail tip (inherits `style.hairColor`)
    const tuftLen = 0.125 * hs * thick;
    const lockCount = quality === 'low' ? 6 : 10;
    for (let k = 0; k < lockCount; k++) {
      const ang = (k / lockCount) * TAU;
      const ringDir = add(scale(tipRight, Math.cos(ang)), scale(tipUp, Math.sin(ang)));
      const lockSpine: V3[] = [0, 0.35, 0.72, 1].map((t) => {
        const flare = Math.sin(t * Math.PI * 0.75) * 0.028 * hs * thick;
        return add(add(tipPos, tipTan, tuftLen * t), ringDir, flare);
      });
      accentBuilder.addSweptTube({
        spine: lockSpine,
        radii: [
          [0.009 * hs * thick, 0.009 * hs * thick],
          [0.011 * hs * thick, 0.011 * hs * thick],
          [0.007 * hs * thick, 0.007 * hs * thick],
          [0.0015 * hs, 0.0015 * hs],
        ],
        skins: [tipSkin, tipSkin, tipSkin, tipSkin],
        radialSegs: 5,
        uRange: [k / lockCount, (k + 1) / lockCount],
        vRange: [0.02, 0.98],
        capStart: true,
        capEnd: true,
      });
    }
  }

  const out: FantasyPartMesh[] = [
    {
      name: 'fantasy.tail',
      slot: 'tail',
      materialKind: 'tail',
      geometry: tailBuilder.toGeometry(),
    },
  ];
  if (accentBuilder.pos.length > 0) {
    out.push({
      name: 'fantasy.tail.accent',
      slot: 'tail',
      materialKind: style === 'tufted' ? 'hair' : 'horn',
      geometry: accentBuilder.toGeometry(),
    });
  }
  return out;
}

// ── 6. Non-Bipedal Lower Bodies (Serpent / Naga & Arachnid / Drider) ─────────

function sampleWaistContour(contour: readonly number[], theta: number): number {
  const n = contour.length;
  let a = theta % TAU;
  if (a < 0) a += TAU;
  const f = (a / TAU) * n;
  const i0 = Math.floor(f) % n;
  const i1 = (i0 + 1) % n;
  return lerp(contour[i0]!, contour[i1]!, f - Math.floor(f));
}

function evalCatmullRom(pts: readonly V3[], t: number): V3 {
  const segs = pts.length - 1;
  const f = clamp(t, 0, 1) * segs;
  const i1 = Math.min(segs - 1, Math.floor(f));
  const u = f - i1;
  const p0 = pts[Math.max(0, i1 - 1)]!;
  const p1 = pts[i1]!;
  const p2 = pts[Math.min(segs, i1 + 1)]!;
  const p3 = pts[Math.min(segs, i1 + 2)]!;
  const u2 = u * u;
  const u3 = u2 * u;
  const out: V3 = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    out[k] =
      0.5 *
      (2 * p1[k]! +
        (-p0[k]! + p2[k]!) * u +
        (2 * p0[k]! - 5 * p1[k]! + 4 * p2[k]! - p3[k]!) * u2 +
        (-p0[k]! + 3 * p1[k]! - 3 * p2[k]! + p3[k]!) * u3);
  }
  return out;
}

function buildFantasySerpent(
  anchors: FantasyAnchors,
  plan: SerpentJointPlan,
  liveRig: LiveMpfbRig,
  quality: HumanQuality,
): FantasyPartMesh[] {
  const hs = anchors.heightScale;
  const w = anchors.waist;
  const pelvisIdx = liveRig.indexByName.get(plan.parentBone) ?? liveRig.indexByName.get('pelvis') ?? 0;
  const coilBones = plan.joints.map((_, i) => {
    const tag = i + 1 < 10 ? `0${i + 1}` : `${i + 1}`;
    return liveRig.indexByName.get(`coil_${tag}`) ?? pelvisIdx;
  });

  // Prepend a collar cap 5.2 cm above cutY so the scaled serpent body seats cleanly over GNM & MetaHuman hips
  const ctrl: V3[] = [[0, w.cutY + 0.052 * hs, w.center[2]], ...plan.joints, plan.tip];
  const steps = quality === 'low' ? 32 : quality === 'high' ? 68 : 48;
  const radialSegs = quality === 'low' ? 14 : quality === 'high' ? 24 : 18;

  const skinAtT = (t: number): SkinWeightEntry => {
    if (t < 0.06) {
      const a = smoothstep(0, 0.06, t);
      return normalizeWeights([[pelvisIdx, 1 - a], [coilBones[0]!, a]]);
    }
    const f = clamp((t - 0.04) / 0.96, 0, 1) * (coilBones.length - 1);
    const b0 = Math.floor(f);
    const b1 = Math.min(coilBones.length - 1, b0 + 1);
    const frac = smoothstep(0, 1, f - b0);
    return normalizeWeights([[coilBones[b0]!, 1 - frac], [coilBones[b1]!, frac]]);
  };

  // Sample smooth centerline & Bishop frames anchored so local "front/ventral" aligns cleanly along +Z (vertical) -> -Y (floor)!
  const centers: V3[] = [];
  const tangents: V3[] = [];
  const rights: V3[] = [];
  const ventrals: V3[] = [];
  for (let i = 0; i <= steps; i++) centers.push(evalCatmullRom(ctrl, i / steps));
  for (let i = 0; i <= steps; i++) {
    const prev = centers[Math.max(0, i - 1)]!;
    const next = centers[Math.min(steps, i + 1)]!;
    const tan = unit(sub(next, prev));
    tangents.push(tan);
    // Keep right vector horizontal (+X) and ventral vector facing forward (+Z) when upright, downward (-Y) on ground
    const worldUp: V3 = [0, 1, 0];
    const worldFwd: V3 = [0, 0, 1];
    const blend = smoothstep(0.05, 0.34, i / steps);
    // Desired ventral direction: +Z at waist, transitioning smoothly to -Y against ground
    const wantVent = unit([0, -blend, 1 - blend]);
    let right = cross(wantVent, tan);
    if (Math.hypot(right[0], right[1], right[2]) < 1e-4) right = cross(worldUp, tan);
    if (Math.hypot(right[0], right[1], right[2]) < 1e-4) right = cross(worldFwd, tan);
    right = unit(right);
    if (right[0] < 0) right = [-right[0], -right[1], -right[2]];
    const vent = unit(cross(tan, right));
    rights.push(right);
    ventrals.push(vent);
  }

  const bodyBuilder = new SkinnedPartBuilder();
  const scuteBuilder = new SkinnedPartBuilder();

  const evalRingPoint = (i: number, ang: number, radialPush = 0): V3 => {
    const t = i / steps;
    const c = centers[i]!;
    const rVec = rights[i]!;
    const vVec = ventrals[i]!;
    const ca = Math.cos(ang); // +1 = right (+X)
    const sa = Math.sin(ang); // +1 = ventral (+Z at waist, -Y on floor)

    // Blend smoothly from exact measured 24-bin human hip contour at t=0 into muscular serpent cross-section
    const waistBlend = 1 - smoothstep(0.0, 0.16, t);
    const contourR = sampleWaistContour(w.contour, ang) * 1.02;

    const taper = Math.pow(Math.max(0.06, 1 - t * 0.90), 0.70);
    const baseRx = w.rx * 0.96 * taper;
    const baseRv = w.rz * 1.06 * taper;
    // Slightly flattened ventral belly against the floor & subtle dorsal keel ridge
    const flatBelly = sa > 0 ? 1 - 0.14 * sa * sa * smoothstep(0.12, 0.35, t) : 1;
    const dorsalKeel = sa < 0 ? 1 + 0.06 * Math.pow(-sa, 3) * (1 - 0.5 * t) : 1;
    // Subtle repeating scale-band rib texture
    const rib = 1 + 0.018 * Math.sin(t * 72 * Math.PI) * smoothstep(0.04, 0.12, t) * (1 - 0.6 * t);
    const snakeRx = baseRx * rib;
    const snakeRv = baseRv * flatBelly * dorsalKeel * rib;

    const lx = lerp(snakeRx * ca, contourR * ca, waistBlend);
    const lv = lerp(snakeRv * sa, contourR * sa, waistBlend);
    const rad = Math.hypot(lx, lv) || 1;
    const px = lx + (lx / rad) * radialPush;
    const pv = lv + (lv / rad) * radialPush;
    // Dip the top waist collar into an organic anatomical V in front (lower over belly, wrapping higher on hips)
    const collarDip = i === 0 ? (-0.022 * hs * Math.max(0, sa) + 0.010 * hs * Math.max(0, -sa)) : 0;
    const pt: V3 = [
      c[0] + rVec[0] * px + vVec[0] * pv,
      Math.max(0, c[1] + rVec[1] * px + vVec[1] * pv + collarDip),
      c[2] + rVec[2] * px + vVec[2] * pv,
    ];
    return pt;
  };

  // Main dorsal + lateral scaled serpent body (closed tube with bottom tip cap)
  const ringStarts: number[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const skin = skinAtT(t);
    const start = bodyBuilder.pos.length / 3;
    ringStarts.push(start);
    for (let s = 0; s <= radialSegs; s++) {
      const u = s / radialSegs;
      const ang = u * TAU;
      bodyBuilder.pushVert(evalRingPoint(i, ang, 0), u, clamp(t, 0.01, 0.99), skin);
    }
  }
  const stride = radialSegs + 1;
  for (let i = 0; i < steps; i++) {
    const r0 = ringStarts[i]!;
    const r1 = ringStarts[i + 1]!;
    for (let s = 0; s < radialSegs; s++) {
      // (+dTheta) x (+tan) points strictly outward around the serpent tube
      const a = r0 + s;
      const b = r0 + s + 1;
      const c = r1 + s + 1;
      const d = r1 + s;
      bodyBuilder.pushTri(a, b, c);
      bodyBuilder.pushTri(a, c, d);
    }
  }
  // Close top inside pelvis & tip at tail end (outward winding)
  const topCenter = bodyBuilder.pushVert(centers[0]!, 0.5, 0, skinAtT(0));
  for (let s = 0; s < radialSegs; s++) bodyBuilder.pushTri(topCenter, ringStarts[0]! + s + 1, ringStarts[0]! + s);
  const tipCenter = bodyBuilder.pushVert(centers[steps]!, 0.5, 1, skinAtT(1));
  const lastR = ringStarts[steps]!;
  for (let s = 0; s < radialSegs; s++) bodyBuilder.pushTri(tipCenter, lastR + s, lastR + s + 1);

  // Ventral belly scutes strip (`fantasy.lower.accent`) spanning the anterior/underside 112° arc (flip=false -> outward normals!)
  const scuteCols = quality === 'low' ? 6 : 10;
  scuteBuilder.addGridPatch(
    steps,
    scuteCols,
    (u, v) => {
      const i = Math.min(steps, Math.round(v * steps));
      const ang = lerp(Math.PI * 0.5 - 0.95, Math.PI * 0.5 + 0.95, u);
      const fadeIn = smoothstep(0.02, 0.09, v);
      const plateStep = 0.005 * hs * (0.5 + 0.5 * Math.sin(v * 58 * Math.PI)) * (1 - 0.72 * v) * Math.sin(u * Math.PI);
      const p = evalRingPoint(i, ang, (0.004 * hs + plateStep) * fadeIn);
      return { p, uv: [lerp(0.05, 0.65, u), clamp(v, 0.02, 0.98)], skin: skinAtT(v) };
    },
    false,
  );

  // Sculpted waist transition scale collar belt hugging flush to bare skin so tight tops drape cleanly over it
  const collarCols = radialSegs;
  scuteBuilder.addGridPatch(
    4,
    collarCols,
    (u, v) => {
      const ang = u * TAU;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      const profile = lerp(0.992, 1.014, v) + 0.010 * Math.sin(v * Math.PI);
      const rad = sampleWaistContour(w.contour, ang) * profile;
      const dip = -0.022 * hs * Math.max(0, sa) + 0.008 * hs * Math.max(0, -sa);
      const y = w.cutY + lerp(0.044, -0.024, v) * hs + dip;
      const p: V3 = [rad * ca, y, w.center[2] + rad * sa];
      return { p, uv: [lerp(0.70, 0.98, u), lerp(0.05, 0.95, v)], skin: normalizeWeights([[pelvisIdx, 0.8], [coilBones[0]!, 0.2]]) };
    },
    false,
  );

  return [
    { name: 'fantasy.lower', slot: 'lowerBody', materialKind: 'lowerBody', geometry: bodyBuilder.toGeometry() },
    { name: 'fantasy.lower.accent', slot: 'lowerBody', materialKind: 'lowerBodyAccent', geometry: scuteBuilder.toGeometry() },
  ];
}

function buildFantasyArachnid(
  anchors: FantasyAnchors,
  plan: ArachnidJointPlan,
  liveRig: LiveMpfbRig,
  params: HumanParams,
  quality: HumanQuality,
): FantasyPartMesh[] {
  const hs = anchors.heightScale;
  const w = anchors.waist;
  const lenScale = clamp(params['fantasy.lowerBodyLength'] ?? 1, 0.6, 1.5);
  const s = hs * Math.sqrt(lenScale);

  const pelvisIdx = liveRig.indexByName.get(plan.parentBone) ?? liveRig.indexByName.get('pelvis') ?? 0;
  const bodyIdx = liveRig.indexByName.get('spider_body') ?? pelvisIdx;
  const abd1Idx = liveRig.indexByName.get('spider_abdomen_01') ?? bodyIdx;
  const abd2Idx = liveRig.indexByName.get('spider_abdomen_02') ?? abd1Idx;

  const skinBody = normalizeWeights([[bodyIdx, 0.85], [pelvisIdx, 0.15]]);
  const skinPelvis = normalizeWeights([[pelvisIdx, 0.7], [bodyIdx, 0.3]]);

  const mainBuilder = new SkinnedPartBuilder();
  const accentBuilder = new SkinnedPartBuilder();

  const segBody = quality === 'low' ? 12 : quality === 'high' ? 22 : 16;
  const segLeg = quality === 'low' ? 6 : quality === 'high' ? 10 : 8;

  // 1. Form-fitting waist-to-prosoma chitin transition collar (wraps exact measured human waist contour)
  const collarRings = 6;
  const pc = plan.prosomaCenter;
  const collarVerts: number[] = [];
  for (let r = 0; r <= collarRings; r++) {
    const v = r / collarRings;
    const start = mainBuilder.pos.length / 3;
    collarVerts.push(start);
    const sk = normalizeWeights([[pelvisIdx, 1 - v * 0.85], [bodyIdx, v * 0.85]]);
    for (let k = 0; k <= segBody; k++) {
      const u = k / segBody;
      const ang = u * TAU;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      const waistR = sampleWaistContour(w.contour, ang) * 1.03;
      const prosomaR = 1 / Math.hypot(ca / (w.rx * 1.28), sa / (w.rz * 1.48));
      const rad = lerp(waistR, prosomaR, smoothstep(0.0, 1.0, v));
      const dip = -0.022 * hs * Math.max(0, sa) * (1 - v);
      const y = lerp(w.cutY + 0.054 * hs, pc[1] + 0.06 * hs, v) + dip;
      const cz = lerp(w.center[2], pc[2], v);
      mainBuilder.pushVert([rad * ca, y, cz + rad * sa], u * 0.25, clamp(v, 0.02, 0.98), sk);
    }
  }
  for (let r = 0; r < collarRings; r++) {
    const r0 = collarVerts[r]!;
    const r1 = collarVerts[r + 1]!;
    for (let k = 0; k < segBody; k++) {
      // Outward winding around waist-to-prosoma collar
      mainBuilder.pushTri(r0 + k, r0 + k + 1, r1 + k + 1);
      mainBuilder.pushTri(r0 + k, r1 + k + 1, r1 + k);
    }
  }
  // Raised accent chitin waist rim flush to bare skin so jerkins/shirts drape cleanly over it
  accentBuilder.addGridPatch(
    4,
    segBody,
    (u, v) => {
      const ang = u * TAU;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      const profile = lerp(0.992, 1.022, v) + 0.010 * Math.sin(v * Math.PI);
      const rad = sampleWaistContour(w.contour, ang) * profile;
      const dip = -0.022 * hs * Math.max(0, sa) + 0.008 * hs * Math.max(0, -sa);
      const y = w.cutY + lerp(0.044, -0.018, v) * hs + dip;
      return { p: [rad * ca, y, w.center[2] + rad * sa], uv: [lerp(0.02, 0.35, u), lerp(0.02, 0.98, v)], skin: skinPelvis };
    },
    false,
  );

  // 2. Armored Prosoma (Cephalothorax) running front-to-back underneath the waist to the pedicel
  const prosSteps = quality === 'low' ? 10 : 14;
  const prosSpine: V3[] = [];
  const prosRadii: [number, number][] = [];
  const prosSkins: SkinWeightEntry[] = [];
  for (let i = 0; i <= prosSteps; i++) {
    const t = i / prosSteps; // 0 = front prow, 1 = rear pedicel
    const z = lerp(pc[2] + 0.24 * hs, plan.abdomen1[2], t);
    const y = pc[1] + Math.sin(t * Math.PI) * 0.03 * hs - (t < 0.2 ? (0.2 - t) * 0.14 * hs : 0);
    const prof = Math.sin(Math.pow(t, 0.72) * Math.PI);
    const rx = Math.max(0.048 * hs, (w.rx * 1.32) * (0.36 + 0.68 * prof));
    const ry = Math.max(0.042 * hs, 0.135 * hs * (0.38 + 0.66 * prof));
    prosSpine.push([0, y, z]);
    prosRadii.push([rx, ry]);
    prosSkins.push(t > 0.82 ? normalizeWeights([[bodyIdx, 0.65], [abd1Idx, 0.35]]) : skinBody);
  }
  mainBuilder.addSweptTube({
    spine: prosSpine,
    radii: prosRadii,
    skins: prosSkins,
    radialSegs: segBody,
    uRange: [0.26, 0.50],
    vRange: [0.02, 0.98],
    capStart: true,
    capEnd: true,
    upHint: [0, 1, 0],
    mod: (_t, ang, rx, ry) => {
      // Slightly flatter underside & armored dorsal dome
      const sa = Math.sin(ang);
      return [rx, sa < 0 ? ry * 0.82 : ry * 1.06];
    },
  });

  // Anterior paired curved chelicerae / pedipalp fangs tucked cleanly beneath the front prosoma prow
  for (const side of [-1, 1] as const) {
    const pSpine: V3[] = [0, 0.35, 0.72, 1].map((t) => [
      side * (0.068 * hs + 0.025 * hs * Math.sin(t * Math.PI) - 0.028 * hs * t * t),
      pc[1] - 0.03 * hs - 0.11 * hs * t - 0.03 * hs * t * t,
      pc[2] + 0.21 * hs + 0.095 * hs * Math.sin(t * Math.PI * 0.72) - 0.02 * hs * t,
    ]);
    accentBuilder.addSweptTube({
      spine: pSpine,
      radii: [0, 0.35, 0.72, 1].map((t) => {
        const r = 0.022 * hs * Math.pow(Math.max(0.08, 1 - t), 0.78);
        return [r, r];
      }),
      skins: [skinBody, skinBody, skinBody, skinBody],
      radialSegs: 6,
      uRange: [0.36, 0.46],
      vRange: [0.02, 0.98],
      capStart: true,
      capEnd: true,
    });
  }

  // 3. Bulbous Spider Abdomen (Opisthosoma) sweeping rearward & slightly upward behind the pedicel
  const abdSteps = quality === 'low' ? 14 : quality === 'high' ? 26 : 18;
  const abdCtrl: V3[] = [plan.abdomen1, [0, plan.abdomen2[1] + 0.04 * s, lerp(plan.abdomen1[2], plan.abdomen2[2], 0.55)], plan.abdomen2, plan.abdomenTip];
  const abdSpine: V3[] = [];
  const abdRadii: [number, number][] = [];
  const abdSkins: SkinWeightEntry[] = [];
  for (let i = 0; i <= abdSteps; i++) {
    const t = i / abdSteps;
    abdSpine.push(evalCatmullRom(abdCtrl, t));
    // Plump orb-weaver / black-widow opisthosoma: narrow pedicel -> rounded bulbous body -> organic rear dome
    const bulb = Math.sin(Math.pow(t, 0.78) * Math.PI);
    const rx = Math.max(0.024 * s, 0.30 * s * Math.pow(bulb, 0.64));
    const ry = Math.max(0.022 * s, 0.27 * s * Math.pow(bulb, 0.64));
    abdRadii.push([rx, ry]);
    const w2 = smoothstep(0.32, 0.78, t);
    const wBody = 1 - smoothstep(0.0, 0.14, t);
    abdSkins.push(normalizeWeights([[bodyIdx, wBody * 0.4], [abd1Idx, (1 - wBody * 0.4) * (1 - w2)], [abd2Idx, (1 - wBody * 0.4) * w2]]));
  }
  mainBuilder.addSweptTube({
    spine: abdSpine,
    radii: abdRadii,
    skins: abdSkins,
    radialSegs: segBody,
    uRange: [0.52, 0.78],
    vRange: [0.02, 0.98],
    capStart: true,
    capEnd: true,
    upHint: [0, 1, 0],
    mod: (t, ang, rx, ry) => {
      // Subtle chitin segmentation ribs on dorsal crest + gently flattened underside
      const sa = Math.sin(ang);
      const seg = 1 + 0.024 * Math.sin(t * 14 * Math.PI) * Math.max(0, sa);
      return [rx * seg, (sa < 0 ? ry * 0.88 : ry * 1.04) * seg];
    },
  });

  // Sculpted dorsal hourglass / chevron carapace plates on the abdomen (`fantasy.lower.accent`)
  for (let c = 0; c < 3; c++) {
    const t0 = 0.22 + c * 0.19;
    const t1 = t0 + 0.14;
    const chevW = (0.14 - c * 0.025) * s;
    const pMid = evalCatmullRom(abdCtrl, (t0 + t1) * 0.5);
    const bulb = Math.sin(Math.pow((t0 + t1) * 0.5, 0.62) * Math.PI);
    const ry = 0.25 * s * Math.pow(bulb, 0.85) * 1.05;
    const w2 = smoothstep(0.32, 0.78, (t0 + t1) * 0.5);
    const sk = normalizeWeights([[abd1Idx, 1 - w2], [abd2Idx, w2]]);
    accentBuilder.addGridPatch(
      4,
      6,
      (u, v) => {
        const across = (u - 0.5) * 2; // -1..+1
        const tCur = lerp(t0, t1, v) - Math.abs(across) * 0.06;
        const ctr = evalCatmullRom(abdCtrl, clamp(tCur, 0.05, 0.95));
        const bCur = Math.sin(Math.pow(clamp(tCur, 0.05, 0.95), 0.78) * Math.PI);
        const rxCur = 0.30 * s * Math.pow(bCur, 0.64);
        const ryCur = 0.27 * s * Math.pow(bCur, 0.64) * 1.04;
        const x = across * chevW * Math.sin(v * Math.PI * 0.85 + 0.15);
        const xn = clamp(x / Math.max(0.02, rxCur), -0.85, 0.85);
        const ySurf = ctr[1] + ryCur * Math.sqrt(Math.max(0.1, 1 - xn * xn)) + 0.008 * hs * Math.sin(v * Math.PI);
        return { p: [x, ySurf, ctr[2]], uv: [lerp(0.48, 0.74, u), lerp(0.1, 0.9, v)], skin: sk };
      },
      false,
    );
    void pMid;
    void ry;
  }

  // Paired rear spinneret nozzles
  const tipSkin = normalizeWeights([[abd2Idx, 1]]);
  for (const side of [-1, 1] as const) {
    const spBase: V3 = [side * 0.024 * s, plan.abdomenTip[1] - 0.01 * s, plan.abdomenTip[2] + 0.02 * s];
    const spEnd: V3 = [side * 0.036 * s, plan.abdomenTip[1] - 0.035 * s, plan.abdomenTip[2] - 0.065 * s];
    mainBuilder.addSweptTube({
      spine: [spBase, spEnd],
      radii: [[0.016 * s, 0.016 * s], [0.006 * s, 0.006 * s]],
      skins: [tipSkin, tipSkin],
      radialSegs: 6,
      uRange: [0.78, 0.84],
      capStart: true,
      capEnd: true,
    });
  }

  // 4. Eight Articulated Armored Arachnid Legs (coxa -> muscular femur -> knee cap -> slender tibia -> sharp tarsus at Y=0)
  for (const leg of plan.legs) {
    const pfx = `spider_leg_0${leg.index}`;
    const cIdx = liveRig.indexByName.get(`${pfx}_coxa_${leg.side}`) ?? bodyIdx;
    const fIdx = liveRig.indexByName.get(`${pfx}_femur_${leg.side}`) ?? cIdx;
    const tIdx = liveRig.indexByName.get(`${pfx}_tibia_${leg.side}`) ?? fIdx;

    const skRoot = normalizeWeights([[bodyIdx, 0.35], [cIdx, 0.65]]);
    const skCoxa = normalizeWeights([[cIdx, 1]]);
    const skKnee = normalizeWeights([[cIdx, 0.35], [fIdx, 0.65]]);
    const skFemur = normalizeWeights([[fIdx, 1]]);
    const skMid = normalizeWeights([[fIdx, 0.35], [tIdx, 0.65]]);
    const skTibia = normalizeWeights([[tIdx, 1]]);

    const lScale = leg.index === 1 || leg.index === 4 ? 1.06 : 0.98;
    const rBase = 0.044 * hs * lScale;
    const u0 = 0.80 + ((leg.index - 1) / 4) * 0.18;
    const u1 = u0 + 0.04;

    // Socket-to-knee curved femur segment
    const femMid: V3 = [
      lerp(leg.socket[0], leg.knee[0], 0.52),
      lerp(leg.socket[1], leg.knee[1], 0.52) + 0.035 * s,
      lerp(leg.socket[2], leg.knee[2], 0.52),
    ];
    mainBuilder.addSweptTube({
      spine: [
        [leg.socket[0] * 0.78, leg.socket[1], leg.socket[2]],
        leg.socket,
        femMid,
        leg.knee,
      ],
      radii: [
        [rBase * 1.15, rBase * 1.15],
        [rBase * 1.05, rBase * 1.05],
        [rBase * 0.92, rBase * 1.02],
        [rBase * 0.78, rBase * 0.84],
      ],
      skins: [skRoot, skCoxa, skCoxa, skKnee],
      radialSegs: segLeg,
      uRange: [u0, u1],
      vRange: [0.02, 0.50],
      capStart: true,
      capEnd: true,
    });

    // Knee-to-mid-to-foot slender arched tibia & sharp tarsus claw grounded cleanly at Y = 0
    const tibMid: V3 = [
      lerp(leg.knee[0], leg.mid[0], 0.5),
      lerp(leg.knee[1], leg.mid[1], 0.5) + 0.015 * s,
      lerp(leg.knee[2], leg.mid[2], 0.5),
    ];
    const tarsusMid: V3 = [
      lerp(leg.mid[0], leg.foot[0], 0.55),
      lerp(leg.mid[1], leg.foot[1], 0.55),
      lerp(leg.mid[2], leg.foot[2], 0.55),
    ];
    mainBuilder.addSweptTube({
      spine: [leg.knee, tibMid, leg.mid, tarsusMid, leg.foot],
      radii: [
        [rBase * 0.76, rBase * 0.80],
        [rBase * 0.58, rBase * 0.60],
        [rBase * 0.46, rBase * 0.48],
        [rBase * 0.28, rBase * 0.28],
        [0.004 * hs, 0.004 * hs],
      ],
      skins: [skKnee, skFemur, skMid, skTibia, skTibia],
      radialSegs: segLeg,
      uRange: [u0, u1],
      vRange: [0.50, 0.99],
      capStart: true,
      capEnd: true,
    });

    // Sculpted contrasting patella knee-cap plate + mid-joint collar (`fantasy.lower.accent`)
    const capDir = unit(sub(leg.knee, femMid));
    accentBuilder.addSweptTube({
      spine: [add(leg.knee, capDir, -0.028 * s), leg.knee, add(leg.knee, unit(sub(leg.mid, leg.knee)), 0.032 * s)],
      radii: [
        [rBase * 0.86, rBase * 0.90],
        [rBase * 1.02, rBase * 1.06],
        [rBase * 0.68, rBase * 0.72],
      ],
      skins: [skKnee, skKnee, skFemur],
      radialSegs: segLeg,
      uRange: [0.76, 0.98],
      vRange: [0.05, 0.95],
      capStart: true,
      capEnd: true,
    });
  }

  return [
    { name: 'fantasy.lower', slot: 'lowerBody', materialKind: 'lowerBody', geometry: mainBuilder.toGeometry() },
    { name: 'fantasy.lower.accent', slot: 'lowerBody', materialKind: 'lowerBodyAccent', geometry: accentBuilder.toGeometry() },
  ];
}

/** Build all active procedural fantasy parts for a figure (empty array when all fantasy part params are off). */
export function buildFantasyParts(
  morph: MorphEvaluation,
  liveRig: LiveMpfbRig,
  params: HumanParams,
  quality: HumanQuality,
  plans?: {
    anchors?: FantasyAnchors;
    wingPlan?: WingJointPlan;
    tailPlan?: TailJointPlan;
    serpentPlan?: SerpentJointPlan;
    arachnidPlan?: ArachnidJointPlan;
  },
): FantasyPartMesh[] {
  const anchors = plans?.anchors ?? measureFantasyAnchors(morph, liveRig.bonesByName.keys());
  const lowerStyle = (params['fantasy.lowerBody'] ?? 'biped') as LowerBodyStyle;
  const out: FantasyPartMesh[] = [];

  const tusks = buildFantasyTusks(anchors, morph, liveRig, params, quality);
  if (tusks) out.push(tusks);

  const horns = buildFantasyHorns(anchors, liveRig, params, quality);
  if (horns) out.push(horns);

  const wings = buildFantasyWings(
    anchors,
    plans?.wingPlan ?? (params['fantasy.wings'] !== 'none' ? planWingSkeleton(anchors, params) : undefined),
    liveRig,
    params,
    quality,
  );
  out.push(...wings);

  if (lowerStyle === 'biped') {
    const tail = buildFantasyTail(
      anchors,
      plans?.tailPlan ?? (params['fantasy.tail'] !== 'none' ? planTailSkeleton(anchors, params) : undefined),
      liveRig,
      params,
      quality,
    );
    out.push(...tail);
  } else if (lowerStyle === 'serpent') {
    const sPlan = plans?.serpentPlan ?? planSerpentSkeleton(anchors, params);
    out.push(...buildFantasySerpent(anchors, sPlan, liveRig, quality));
  } else if (lowerStyle === 'arachnid') {
    const aPlan = plans?.arachnidPlan ?? planArachnidSkeleton(anchors, params);
    out.push(...buildFantasyArachnid(anchors, aPlan, liveRig, params, quality));
  }

  return out;
}

// ── 7. Runtime Secondary & Locomotion Motion + AnimationClip Baker ───────────

const _mEuler = new Euler();
const _mQuat = new Quaternion();
const _mInv = new Quaternion();

function applyAppendageDelta(liveRig: LiveMpfbRig, boneName: string, rx: number, ry: number, rz: number): void {
  const bone = liveRig.bonesByName.get(boneName);
  const lRest = liveRig.restLocalQuat.get(boneName);
  const wRest = liveRig.restWorldQuat.get(boneName);
  if (!bone || !lRest || !wRest) return;
  _mEuler.set(rx, ry, rz, 'XYZ');
  _mQuat.setFromEuler(_mEuler);
  // Model-space delta mapped into bone local frame: lRest * wRest^-1 * qModel * wRest
  _mInv.copy(wRest).invert();
  bone.quaternion.copy(lRest).multiply(_mInv).multiply(_mQuat).multiply(wRest);
}

/**
 * Drive phased procedural motion directly on the unified skeleton's appendage bones:
 * - `wing_01..03_l/r`: phased wingbeats
 * - `tail_01..05`: traveling caudal S-wave
 * - `coil_01..10`: idle breathing coil sway (`speed === 0`) or traveling lateral slither wave (`speed > 0`)
 * - `spider_*`: idle breathing crouch (`speed === 0`) or alternating-tetrapod 8-leg scuttle (`speed > 0`)
 */
export function updateFantasyAppendages(
  liveRig: LiveMpfbRig | undefined | null,
  timeSec: number,
  motion: FantasyMotionInput = 0.25,
): void {
  if (!liveRig) return;
  const state: FantasyMotionState = typeof motion === 'number' ? { activity: motion } : motion;
  const speed = Math.max(0, state.speed ?? 0);
  const turnRate = clamp(state.turnRate ?? 0, -3, 3);
  const act = clamp(state.activity ?? (speed > 0.05 ? clamp(0.35 + speed * 0.35, 0, 1) : 0.25), 0, 1);
  const amp = 0.65 + 0.95 * act;
  const freqScale = 0.85 + 0.65 * act;
  const DEG = Math.PI / 180;

  if (liveRig.bonesByName.has('wing_01_l')) {
    const w = timeSec * TAU * 0.48 * freqScale;
    const flap1 = 11 * DEG * amp * Math.sin(w);
    const sweep1 = 4 * DEG * amp * Math.cos(w);
    const flap2 = 9 * DEG * amp * Math.sin(w - 0.65);
    const flap3 = 7 * DEG * amp * Math.sin(w - 1.25);

    applyAppendageDelta(liveRig, 'wing_01_l', sweep1 * 0.35, -flap1, flap1 * 0.42);
    applyAppendageDelta(liveRig, 'wing_02_l', 0, -flap2 * 0.65, flap2 * 0.50);
    applyAppendageDelta(liveRig, 'wing_03_l', 0, -flap3 * 0.55, flap3 * 0.45);

    applyAppendageDelta(liveRig, 'wing_01_r', sweep1 * 0.35, flap1, -flap1 * 0.42);
    applyAppendageDelta(liveRig, 'wing_02_r', 0, flap2 * 0.65, -flap2 * 0.50);
    applyAppendageDelta(liveRig, 'wing_03_r', 0, flap3 * 0.55, -flap3 * 0.45);
  }

  if (liveRig.bonesByName.has('tail_01')) {
    const w = timeSec * TAU * 0.68 * freqScale;
    const swayMax = 10 * DEG * amp;
    const pitchMax = 3.5 * DEG * amp;
    for (let i = 0; i < 5; i++) {
      const gain = 0.55 + 0.65 * (i / 4);
      const yaw = swayMax * gain * Math.sin(w - i * 0.68);
      const pitch = pitchMax * gain * Math.sin(w * 2 - i * 0.55);
      applyAppendageDelta(liveRig, `tail_0${i + 1}`, pitch, yaw, yaw * 0.18);
    }
  }

  if (liveRig.bonesByName.has('coil_01')) {
    const moving = clamp(speed / 1.2, 0, 1.5);
    const freq = moving > 0.05 ? 0.65 + 0.55 * moving : 0.42 * freqScale;
    const w = timeSec * TAU * freq;
    const baseYaw = (moving > 0.05 ? 16 * Math.min(1.3, 0.75 + 0.4 * moving) : 5.5 * amp) * DEG;
    const turnBias = turnRate * 6 * DEG;
    for (let i = 0; i < 10; i++) {
      const tag = i + 1 < 10 ? `0${i + 1}` : `${i + 1}`;
      // Grounded rear segments carry wider lateral wave; upper waist column counter-balances smoothly
      const gain = i === 0 ? 0.22 : i === 1 ? 0.45 : i === 2 ? 0.72 : 0.85 + 0.35 * ((i - 3) / 6);
      const yaw = baseYaw * gain * Math.sin(w - i * 0.72) + (i >= 2 ? turnBias * (0.25 + 0.12 * i) : 0);
      const pitch = (i <= 2 ? 2.2 * DEG * amp * Math.sin(w * 2 - i * 0.4) : 1.0 * DEG * moving * Math.cos(w * 2 - i * 0.7));
      applyAppendageDelta(liveRig, `coil_${tag}`, pitch, yaw, 0);
    }
  }

  if (liveRig.bonesByName.has('spider_body')) {
    const moving = clamp(speed / 1.2, 0, 1.5);
    const freq = moving > 0.05 ? 1.15 + 0.75 * moving : 0.48 * freqScale;
    const w = timeSec * TAU * freq;

    // Subtle prosoma counter-bob & abdomen breathing/gait sway
    const bodyPitch = (moving > 0.05 ? 2.2 * moving : 1.2 * amp) * DEG * Math.sin(w * 2);
    const bodyRoll = (moving > 0.05 ? 2.0 * moving : 0.6 * amp) * DEG * Math.sin(w);
    applyAppendageDelta(liveRig, 'spider_body', bodyPitch, 0, bodyRoll);
    applyAppendageDelta(liveRig, 'spider_abdomen_01', (3.5 * amp + 2.5 * moving) * DEG * Math.sin(w * 2 - 0.5), -bodyRoll * 1.4, 0);
    applyAppendageDelta(liveRig, 'spider_abdomen_02', 2.5 * DEG * amp * Math.sin(w * 2 - 1.1), -bodyRoll * 1.2, 0);

    // Alternating tetrapod gait: Group A = (1L, 2R, 3L, 4R), Group B = (1R, 2L, 3R, 4L)
    for (let idx = 1; idx <= 4; idx++) {
      for (const side of ['l', 'r'] as const) {
        const sign = side === 'l' ? 1 : -1;
        const isGroupA = (idx % 2 === 1) === (side === 'l');
        const phase = w + (isGroupA ? 0 : Math.PI) + (idx - 1) * 0.14;
        const pfx = `spider_leg_0${idx}`;
        if (moving <= 0.05) {
          // Subtle idle stance breathing flex across knees
          const breath = 2.2 * DEG * amp * Math.sin(w + idx * 0.35);
          applyAppendageDelta(liveRig, `${pfx}_coxa_${side}`, 0, 0, sign * breath * 0.5);
          applyAppendageDelta(liveRig, `${pfx}_femur_${side}`, 0, 0, -sign * breath);
          applyAppendageDelta(liveRig, `${pfx}_tibia_${side}`, 0, 0, sign * breath * 0.5);
        } else {
          // Turn steering scales left vs right stride symmetrically
          const sideDrive = clamp(moving * (1 + sign * turnRate * 0.25), 0.15, 1.6);
          const strideYaw = 14 * DEG * sideDrive * Math.cos(phase);
          // Swing phase (sin > 0) lifts femur/knee cleanly off ground; stance phase (sin <= 0) plants flat
          const swingLift = Math.max(0, Math.sin(phase));
          const liftRad = 16 * DEG * Math.min(1.2, sideDrive) * swingLift * swingLift;
          const kneeComp = -liftRad * 1.15;
          const tibiaComp = liftRad * 0.45;
          applyAppendageDelta(liveRig, `${pfx}_coxa_${side}`, 0, strideYaw, sign * liftRad * 0.72);
          applyAppendageDelta(liveRig, `${pfx}_femur_${side}`, 0, 0, sign * kneeComp * 0.72);
          applyAppendageDelta(liveRig, `${pfx}_tibia_${side}`, 0, 0, sign * tibiaComp * 0.72);
        }
      }
    }
  }
}

/** Snap all unified fantasy appendage bones back to exact bind rest pose (before export/refit). */
export function resetFantasyAppendages(liveRig: LiveMpfbRig | undefined | null): void {
  if (!liveRig) return;
  for (const b of liveRig.fitted.bones) {
    if (b.kind !== 'appendage') continue;
    const bone = liveRig.bonesByName.get(b.name);
    const lq = liveRig.restLocalQuat.get(b.name);
    const lp = liveRig.restLocalPos.get(b.name);
    if (bone && lq && lp) {
      bone.position.copy(lp);
      bone.quaternion.copy(lq);
    }
  }
}

/**
 * Sample procedural fantasy appendage motion (`wings`, `tail`, `serpent` slither, `arachnid`
 * tetrapod scuttle) into a seamless standard `THREE.AnimationClip` targeting the unified
 * skeleton's `appendage` bones — ready for glTF export or `AnimationMixer` playback.
 */
export function bakeFantasyMotionClip(
  liveRig: LiveMpfbRig,
  name = 'fantasy_motion',
  options: BakeFantasyClipOptions = {},
): AnimationClip {
  const appendageBones = liveRig.fitted.bones
    .filter((b) => b.kind === 'appendage')
    .map((b) => b.name);
  const fps = Math.max(10, Math.min(60, Math.round(options.fps ?? 30)));
  const durationSec = Math.max(0.25, options.durationSec ?? 2.0);
  const steps = Math.max(4, Math.round(durationSec * fps));
  const times = new Float32Array(steps + 1);
  const buffers = new Map<string, Float32Array>();
  for (const bName of appendageBones) buffers.set(bName, new Float32Array((steps + 1) * 4));

  const motion = options.motion ?? { activity: 0.65, speed: 1.0 };

  try {
    for (let s = 0; s <= steps; s++) {
      const t = (s / steps) * durationSec;
      times[s] = t;
      // Seamless loop: last keyframe copies exact t=0 sample
      updateFantasyAppendages(liveRig, s === steps ? 0 : t, motion);
      for (const bName of appendageBones) {
        const bone = liveRig.bonesByName.get(bName);
        const buf = buffers.get(bName)!;
        if (bone) {
          buf[s * 4] = bone.quaternion.x;
          buf[s * 4 + 1] = bone.quaternion.y;
          buf[s * 4 + 2] = bone.quaternion.z;
          buf[s * 4 + 3] = bone.quaternion.w;
        } else {
          buf[s * 4 + 3] = 1;
        }
      }
    }
  } finally {
    resetFantasyAppendages(liveRig);
  }

  const tracks: QuaternionKeyframeTrack[] = [];
  for (const bName of appendageBones) {
    tracks.push(new QuaternionKeyframeTrack(`${bName}.quaternion`, times, buffers.get(bName)!));
  }
  return new AnimationClip(name, durationSec, tracks);
}
