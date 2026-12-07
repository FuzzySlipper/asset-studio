/**
 * Track 2 External Mesh & Rigid Plate Armor Fitting Pipeline (pure TypeScript).
 *
 * Reuses the shared `drape.ts` (`BodyField`, `Collider`, `seatSolid`, `Cloth`,
 * `buildProxy`/`bindMesh`/`applyBind`), `cover.ts` (`inspectGarmentCoverage`),
 * and `garments.ts` (`bindGarmentToBody`/`deformBoundGarment`) foundations to:
 *
 *  1. Parse & fit arbitrary external triangle meshes (`.obj` or raw buffers)
 *     in `'rigid'`, `'cloth'`, or `'conform'` modes onto any morphed MPFB body.
 *  2. Construct & rigidly seat retro-heroic fantasy plate armor kits
 *     (Cuirass, Layered Pauldrons, Tapered Bracers, Sculpted Shin Greaves +
 *     Knee Poleyns) cleanly over Track 1 draped cloth layers, bound rigidly to
 *     the 123-bone skeleton so forged steel never turns rubbery during poses.
 */

import {
  BodyField,
  Cloth,
  Collider,
  applyBind,
  bindMesh,
  buildProxy,
  meshBounds,
  seatSolid,
} from './drape';
import { inspectGarmentCoverage, type GarmentCoverageReport } from './cover';
import { bindGarmentToBody, deformBoundGarment } from './garments';
import { loadMpfbMesh } from './pack-reader';
import {
  computeNormals,
  detectBodyLandmarks,
  hull2,
  type DrapedGarmentResult,
  type Pt2,
} from './pattern-garments';
import type { MorphEvaluation } from './types';
import type { HumanQuality } from '../surfaces';

export type ArmorKitStyle = 'none' | 'scout' | 'plate';

function armorLodScale(quality: HumanQuality): number {
  return quality === 'low' ? 0.62 : quality === 'high' ? 1.38 : 1.0;
}

function scaledEven(base: number, factor: number, min = 8): number {
  const n = Math.max(min, Math.round(base * factor));
  return n % 2 === 0 ? n : n + 1;
}

export type FitAnchorRegion =
  | 'full'
  | 'torso'
  | 'chest'
  | 'shoulder.L'
  | 'shoulder.R'
  | 'forearm.L'
  | 'forearm.R'
  | 'shin.L'
  | 'shin.R'
  | 'head';

export type ExternalFitMode = 'rigid' | 'cloth' | 'conform';

export interface RawExternalMesh {
  name: string;
  positions: Float32Array;
  indices: Uint32Array;
  uvs?: Float32Array;
}

export interface FitExternalGarmentOptions {
  /** Fitting physics mode: rigid 6-DOF seating, soft XPBD cloth drape, or cage conform. */
  mode: ExternalFitMode;
  /** Target anatomical region for auto-alignment (default `'torso'`). */
  anchor?: FitAnchorRegion;
  /** Automatically scale & translate raw mesh to match the target region box (default true). */
  autoAlign?: boolean;
  /** Outward clearance in metres (default 0.008 for rigid, 0.007 for cloth). */
  clearance?: number;
  /** Optional shared BodyField (may contain stacked Track 1 cloth under-layers). */
  field?: BodyField;
  /** Maximum rigid seating shift in metres (prevents runaway drift on tight concavities). */
  maxSeatShift?: number;
  /** Optional extra under-layer triangles to include in rigid `seatSolid` collision. */
  underLayerMeshes?: ReadonlyArray<{ positions: Float32Array; indices: Uint32Array }>;
  /** Rigid bone binding(s) when `mode === 'rigid'` (e.g. `[{ bone: 'spine_03', weight: 1 }]`). */
  rigidBones?: Array<{ bone: string; weight: number }>;
  /** Optional reference neutral skin positions for `'conform'` mode. */
  referenceSkinPositions?: Float32Array;
  /** Simulation settle duration in seconds when `mode === 'cloth'` (default 0.85 s). */
  settleSecs?: number;
  /** Run cover_core coverage audit (default true). */
  runCoverage?: boolean;
}

// ── 1. Pure-TS Wavefront OBJ Parser ──────────────────────────────────────────

/**
 * Parse a Wavefront `.obj` string into an indexed triangle buffer suitable for
 * `fitExternalGarment` (supports triangles, quads/ngons via fan triangulation,
 * `v/vt/vn`, and negative indices).
 */
export function parseObjMesh(objText: string, name = 'garment.external'): RawExternalMesh {
  const vList: number[] = [];
  const vtList: number[] = [];
  const outP: number[] = [];
  const outU: number[] = [];
  const outT: number[] = [];
  const keyMap = new Map<string, number>();
  let hasUV = false;

  const lines = objText.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    const tag = parts[0];
    if (tag === 'v' && parts.length >= 4) {
      vList.push(Number(parts[1]), Number(parts[2]), Number(parts[3]));
    } else if (tag === 'vt' && parts.length >= 3) {
      vtList.push(Number(parts[1]), Number(parts[2]));
      hasUV = true;
    } else if (tag === 'f' && parts.length >= 4) {
      const nV = vList.length / 3;
      const nVT = vtList.length / 2;
      const poly: number[] = [];
      for (let k = 1; k < parts.length; k++) {
        const segs = parts[k].split('/');
        let vi = parseInt(segs[0], 10);
        if (Number.isNaN(vi)) continue;
        vi = vi < 0 ? nV + vi : vi - 1;
        let vti = -1;
        if (segs.length > 1 && segs[1] !== '') {
          vti = parseInt(segs[1], 10);
          vti = vti < 0 ? nVT + vti : vti - 1;
        }
        const key = `${vi}/${vti}`;
        let id = keyMap.get(key);
        if (id === undefined) {
          id = outP.length / 3;
          keyMap.set(key, id);
          outP.push(vList[vi * 3] ?? 0, vList[vi * 3 + 1] ?? 0, vList[vi * 3 + 2] ?? 0);
          if (vti >= 0 && vti < nVT) {
            outU.push(vtList[vti * 2], vtList[vti * 2 + 1]);
          } else {
            outU.push(0, 0);
          }
        }
        poly.push(id);
      }
      for (let k = 1; k + 1 < poly.length; k++) {
        outT.push(poly[0], poly[k], poly[k + 1]);
      }
    }
  }

  return {
    name,
    positions: new Float32Array(outP),
    indices: new Uint32Array(outT),
    uvs: hasUV ? new Float32Array(outU) : undefined,
  };
}

// ── 2. Shared Geometry & Region Helpers ──────────────────────────────────────

function hullRayR(hull: Pt2[], cx: number, cz: number, dx: number, dz: number): number {
  let bestR = 0.03;
  for (let e = 0; e < hull.length; e++) {
    const a = hull[e], b = hull[(e + 1) % hull.length];
    const ex = b[0] - a[0], ez = b[1] - a[1];
    const det = dx * (-ez) - dz * (-ex);
    if (Math.abs(det) < 1e-10) continue;
    const rx = a[0] - cx, rz = a[1] - cz;
    const t = (rx * (-ez) - rz * (-ex)) / det;
    const s = (dx * rz - dz * rx) / det;
    if (t > 0 && s >= -1e-4 && s <= 1 + 1e-4 && t > bestR) bestR = t;
  }
  return bestR;
}

function anchorTargetBox(
  morph: MorphEvaluation,
  anchor: FitAnchorRegion,
): { min: [number, number, number]; max: [number, number, number] } {
  const P = morph.skinPositions;
  const lm = morph.landmarks;
  const mpfb = loadMpfbMesh();
  const regions = mpfb.regions;
  const H = morph.heightM;

  const boxFromVerts = (pred: (v: number, x: number, y: number, z: number) => boolean) => {
    let x0 = Infinity, y0 = Infinity, z0 = Infinity;
    let x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let v = 0; v < P.length / 3; v++) {
      const x = P[v * 3], y = P[v * 3 + 1], z = P[v * 3 + 2];
      if (!pred(v, x, y, z)) continue;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (z < z0) z0 = z; if (z > z1) z1 = z;
    }
    if (!Number.isFinite(x0)) return { min: [-0.2, 0.9, -0.15] as [number, number, number], max: [0.2, 1.45, 0.15] as [number, number, number] };
    return { min: [x0, y0, z0] as [number, number, number], max: [x1, y1, z1] as [number, number, number] };
  };

  const shY = (lm.shoulderL[1] + lm.shoulderR[1]) * 0.5;
  switch (anchor) {
    case 'full':
      return boxFromVerts(() => true);
    case 'head':
      return boxFromVerts((v) => regions[v] === 1);
    case 'chest':
      return boxFromVerts((v, _x, y) => regions[v] === 0 && y >= shY - 0.25 * H && y <= lm.neck[1] - 0.01 * H);
    case 'torso':
      return boxFromVerts((v) => regions[v] === 0);
    case 'shoulder.L':
      return {
        min: [lm.shoulderL[0] - 0.06 * H, lm.shoulderL[1] - 0.07 * H, lm.shoulderL[2] - 0.07 * H],
        max: [lm.shoulderL[0] + 0.08 * H, lm.shoulderL[1] + 0.05 * H, lm.shoulderL[2] + 0.07 * H],
      };
    case 'shoulder.R':
      return {
        min: [lm.shoulderR[0] - 0.08 * H, lm.shoulderR[1] - 0.07 * H, lm.shoulderR[2] - 0.07 * H],
        max: [lm.shoulderR[0] + 0.06 * H, lm.shoulderR[1] + 0.05 * H, lm.shoulderR[2] + 0.07 * H],
      };
    case 'forearm.L':
      return boxFromVerts((v, x) => regions[v] === 3 && x >= lm.elbowL[0] - 0.02);
    case 'forearm.R':
      return boxFromVerts((v, x) => regions[v] === 4 && x <= lm.elbowR[0] + 0.02);
    case 'shin.L':
      return boxFromVerts((v, _x, y) => regions[v] === 7 && y >= lm.ankleL[1] && y <= lm.kneeL[1] + 0.03 * H);
    case 'shin.R':
      return boxFromVerts((v, _x, y) => regions[v] === 8 && y >= lm.ankleR[1] && y <= lm.kneeR[1] + 0.03 * H);
  }
}

function generateCylindricalUVs(P: Float32Array): Float32Array {
  const b = meshBounds(P);
  const cx = (b.lo[0] + b.hi[0]) * 0.5;
  const cz = (b.lo[2] + b.hi[2]) * 0.5;
  const ySpan = Math.max(1e-4, b.hi[1] - b.lo[1]);
  const nv = P.length / 3;
  const U = new Float32Array(nv * 2);
  for (let i = 0; i < nv; i++) {
    const ang = Math.atan2(P[i * 3] - cx, P[i * 3 + 2] - cz);
    U[i * 2] = Math.max(0, Math.min(1, (ang + Math.PI) / (Math.PI * 2)));
    U[i * 2 + 1] = Math.max(0, Math.min(1, (P[i * 3 + 1] - b.lo[1]) / ySpan));
  }
  return U;
}

function defaultRigidBonesForAnchor(anchor: FitAnchorRegion): Array<{ bone: string; weight: number }> {
  switch (anchor) {
    case 'chest':
    case 'torso':
      return [{ bone: 'spine_03', weight: 0.7 }, { bone: 'spine_02', weight: 0.3 }];
    case 'shoulder.L':
      return [{ bone: 'upperarm_l', weight: 0.72 }, { bone: 'clavicle_l', weight: 0.28 }];
    case 'shoulder.R':
      return [{ bone: 'upperarm_r', weight: 0.72 }, { bone: 'clavicle_r', weight: 0.28 }];
    case 'forearm.L':
      return [{ bone: 'lowerarm_l', weight: 1.0 }];
    case 'forearm.R':
      return [{ bone: 'lowerarm_r', weight: 1.0 }];
    case 'shin.L':
      return [{ bone: 'calf_l', weight: 1.0 }];
    case 'shin.R':
      return [{ bone: 'calf_r', weight: 1.0 }];
    case 'head':
      return [{ bone: 'head', weight: 1.0 }];
    default:
      return [{ bone: 'spine_02', weight: 1.0 }];
  }
}

// ── 3. Track 2 Core Pipeline: fitExternalGarment ─────────────────────────────

/**
 * Fit an external raw triangle mesh (from `.obj`, `.glb`, or procedural armor
 * authoring) onto any morphed MPFB body using the shared `drape.ts` + `cover.ts`
 * foundation.
 */
export function fitExternalGarment(
  morph: MorphEvaluation,
  bodyTris: Uint16Array | Uint32Array,
  rawMesh: RawExternalMesh,
  opts: FitExternalGarmentOptions,
): DrapedGarmentResult {
  const t0 = performance.now();
  const bodyP = morph.skinPositions;
  const anchor = opts.anchor ?? 'torso';
  const clearance = opts.clearance ?? (opts.mode === 'rigid' ? 0.008 : 0.007);
  const P = new Float32Array(rawMesh.positions);
  const T = new Uint32Array(rawMesh.indices);
  const nv = P.length / 3;

  // Stage 1: Auto-register raw mesh onto target anatomical region box
  if (opts.autoAlign !== false && nv > 0) {
    const src = meshBounds(P);
    const dst = anchorTargetBox(morph, anchor);
    const sDx = Math.max(1e-4, src.hi[0] - src.lo[0]);
    const sDy = Math.max(1e-4, src.hi[1] - src.lo[1]);
    const sDz = Math.max(1e-4, src.hi[2] - src.lo[2]);
    const dDx = Math.max(1e-4, dst.max[0] - dst.min[0]);
    const dDy = Math.max(1e-4, dst.max[1] - dst.min[1]);
    const dDz = Math.max(1e-4, dst.max[2] - dst.min[2]);

    const sx = opts.mode === 'rigid' ? (dDx + 2 * clearance) / sDx : (dDx + 0.03) / sDx;
    const sy = (dDy + (opts.mode === 'rigid' ? clearance : 0.01)) / sDy;
    const sz = opts.mode === 'rigid' ? (dDz + 2 * clearance) / sDz : (dDz + 0.03) / sDz;
    // Preserve aspect mostly for rigid items while still accommodating extreme heroic proportions
    const sMean = Math.cbrt(sx * sy * sz);
    const blend = opts.mode === 'rigid' ? 0.65 : 0.85;
    const fx = sMean + (sx - sMean) * blend;
    const fy = sMean + (sy - sMean) * blend;
    const fz = sMean + (sz - sMean) * blend;

    const sCx = (src.lo[0] + src.hi[0]) * 0.5;
    const sCy = (src.lo[1] + src.hi[1]) * 0.5;
    const sCz = (src.lo[2] + src.hi[2]) * 0.5;
    const dCx = (dst.min[0] + dst.max[0]) * 0.5;
    const dCy = (dst.min[1] + dst.max[1]) * 0.5;
    const dCz = (dst.min[2] + dst.max[2]) * 0.5;

    for (let i = 0; i < nv; i++) {
      P[i * 3] = dCx + (P[i * 3] - sCx) * fx;
      P[i * 3 + 1] = dCy + (P[i * 3 + 1] - sCy) * fy;
      P[i * 3 + 2] = dCz + (P[i * 3 + 2] - sCz) * fz;
    }
  }

  const field = opts.field ?? new BodyField(bodyP, bodyTris, 0.018, 0.14);

  // Stage 2: Mode-specific physical fitting
  if (opts.mode === 'rigid') {
    // Only collide closed solid meshes in seatSolid (open single-sided cloth sheets have ambiguous signs)
    const col = new Collider(0.03).build([{ P: bodyP, T: bodyTris, closed: true }]);
    const move = seatSolid(col, P, clearance, 18, 0.07);
    const mag = Math.hypot(move[0], move[1], move[2]);
    const cap = opts.maxSeatShift ?? (opts.autoAlign === false ? 0.016 : 0.14);
    if (mag > 1e-6) {
      const scale = mag > cap ? cap / mag : 1;
      const mx = move[0] * scale, my = move[1] * scale, mz = move[2] * scale;
      for (let i = 0; i < nv; i++) {
        P[i * 3] += mx;
        P[i * 3 + 1] += my;
        P[i * 3 + 2] += mz;
      }
    }
  } else if (opts.mode === 'conform') {
    if (opts.referenceSkinPositions && opts.referenceSkinPositions.length === bodyP.length) {
      const tri16 = bodyTris instanceof Uint16Array ? bodyTris : Uint16Array.from(bodyTris);
      const binding = bindGarmentToBody(opts.referenceSkinPositions, tri16, P);
      const graded = deformBoundGarment(binding, bodyP);
      P.set(graded);
    }
    field.exactOut(P, clearance);
    field.tipsOut(P, clearance + 0.001, 0.036);
    field.exactOut(P, clearance);
  } else {
    // 'cloth': XPBD drape directly or via coarse proxy cage when mesh is high-poly (> 2800 verts)
    field.exactOut(P, Math.max(0.010, clearance));
    const settleSecs = opts.settleSecs ?? 0.85;
    const frames = Math.round(settleSecs * 60);

    if (nv > 2800) {
      const proxy = buildProxy(P, T, 900);
      const bind = bindMesh(P, proxy, true);
      const cloth = new Cloth(
        { P: proxy.P, tris: proxy.tris },
        { bend: 0.45, gap: clearance, friction: 0.46, damping: 0.035, iters: 4 },
      );
      const bProxy = meshBounds(proxy.P);
      const topPinY = bProxy.hi[1] - 0.025;
      for (let i = 0; i < cloth.n; i++) {
        if (proxy.P[i * 3 + 1] >= topPinY) cloth.pin[i] = 1;
      }
      for (let f = 0; f < frames; f++) {
        const k = Math.min(1, f / 20);
        cloth.step(1 / 60, { gravity: [0, -9.8 * k, 0], sdf: field, floorY: 0.005, steps: 8 });
      }
      field.exactOut(cloth.x, clearance);
      applyBind(P, bind, cloth.x, proxy.tris);
      field.exactOut(P, clearance);
    } else {
      const cloth = new Cloth(
        { P, tris: T },
        { bend: 0.45, gap: clearance, friction: 0.46, damping: 0.035, iters: 4 },
      );
      const bCloth = meshBounds(P);
      const topPinY = bCloth.hi[1] - 0.025;
      for (let i = 0; i < cloth.n; i++) {
        if (P[i * 3 + 1] >= topPinY) cloth.pin[i] = 1;
      }
      for (let f = 0; f < frames; f++) {
        const k = Math.min(1, f / 20);
        cloth.step(1 / 60, { gravity: [0, -9.8 * k, 0], sdf: field, floorY: 0.005, steps: 8 });
      }
      field.exactOut(cloth.x, clearance);
      field.tipsOut(cloth.x, clearance + 0.001, 0.036);
      field.exactOut(cloth.x, clearance);
      P.set(cloth.x);
    }
  }

  // Stage 3: Normals, UVs, and cover_core coverage audit
  const normals = computeNormals(P, T);
  const U = rawMesh.uvs && rawMesh.uvs.length === nv * 2 ? new Float32Array(rawMesh.uvs) : generateCylindricalUVs(P);
  const insideCount = field.insideCount(P, 0.001);

  let coverage: GarmentCoverageReport | undefined;
  if (opts.runCoverage !== false) {
    coverage = inspectGarmentCoverage({ P: bodyP, T: bodyTris }, { P, T }, rawMesh.name);
  }

  const rigidBones = opts.mode === 'rigid' ? (opts.rigidBones ?? defaultRigidBonesForAnchor(anchor)) : undefined;

  return {
    name: rawMesh.name,
    kind: opts.mode === 'rigid' ? 'armor' : 'external',
    positions: P,
    normals,
    uvs: U,
    indices: T,
    panelSide: new Int8Array(nv),
    uvScale: 1,
    beltBandY: null,
    rigidBones,
    weightMode: opts.mode === 'rigid' ? 'rigid' : 'all',
    stats: {
      verts: nv,
      tris: T.length / 3,
      drapeMs: Math.round(performance.now() - t0),
      strain95: 0,
      insideCount,
      selfCrossings: 0,
      coverage,
    },
  };
}

// ── 4. Track 2 Built-In Retro-Heroic Plate Armor Kit ─────────────────────────

/** Extrude a single-sheet surface into a solid beveled plate shell with rim walls. */
function solidifyPlateShell(
  outerP: Float32Array,
  outerU: Float32Array,
  outerT: Uint32Array,
  thickness: number,
): { positions: Float32Array; indices: Uint32Array; uvs: Float32Array } {
  const nv = outerP.length / 3;
  const N = computeNormals(outerP, outerT);

  // Build inner shell offset inward by `thickness` along smooth vertex normal
  const P = new Float32Array(nv * 2 * 3);
  const U = new Float32Array(nv * 2 * 2);
  P.set(outerP, 0);
  U.set(outerU, 0);
  for (let i = 0; i < nv; i++) {
    P[(nv + i) * 3] = outerP[i * 3] - N[i * 3] * thickness;
    P[(nv + i) * 3 + 1] = outerP[i * 3 + 1] - N[i * 3 + 1] * thickness;
    P[(nv + i) * 3 + 2] = outerP[i * 3 + 2] - N[i * 3 + 2] * thickness;
    U[(nv + i) * 2] = outerU[i * 2];
    U[(nv + i) * 2 + 1] = outerU[i * 2 + 1];
  }

  // Find boundary directed edges (edges appearing once in outerT) to stitch solid beveled rim walls
  const dirEdges = new Map<string, [number, number, number]>();
  for (let t = 0; t < outerT.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const a = outerT[t + k], b = outerT[t + ((k + 1) % 3)];
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      const prev = dirEdges.get(key);
      if (prev) prev[2]++;
      else dirEdges.set(key, [a, b, 1]);
    }
  }

  const tris: number[] = [];
  // Outer faces
  for (let i = 0; i < outerT.length; i++) tris.push(outerT[i]);
  // Inner faces (reversed winding)
  for (let t = 0; t < outerT.length; t += 3) {
    tris.push(nv + outerT[t], nv + outerT[t + 2], nv + outerT[t + 1]);
  }
  // Rim wall quads stitching outer boundary edges to inner boundary edges
  for (const [a, b, count] of dirEdges.values()) {
    if (count !== 1) continue;
    const ia = nv + a, ib = nv + b;
    tris.push(a, ib, b, a, ia, ib);
  }

  return { positions: P, indices: new Uint32Array(tris), uvs: U };
}

/** Sculpted medieval breastplate + backplate + flared waist fauld seated over torso/under-cloth. */
function buildCuirassMesh(
  morph: MorphEvaluation,
  field: BodyField,
  underCloth: readonly Float32Array[],
  lodFactor = 1,
): RawExternalMesh {
  const bodyP = morph.skinPositions;
  const lm = morph.landmarks;
  const mpfb = loadMpfbMesh();
  const regions = mpfb.regions;
  const L = detectBodyLandmarks(field, morph);
  const H = L.H;

  const bustY = (lm.breastL[1] + lm.breastR[1]) * 0.5;
  const waistY = Math.max(L.crotchY + 0.085 * H, Math.min(L.waistY, bustY - 0.068 * H));
  const yBot = waistY - 0.026 * H;
  const yTop = Math.min(lm.neck[1] - 0.024 * H, (lm.shoulderL[1] + lm.shoulderR[1]) * 0.5 + 0.022 * H);
  const shHalfX = Math.max(Math.abs(lm.shoulderL[0]), Math.abs(lm.shoulderR[0])) * 0.85;

  const nRings = Math.max(10, Math.round(16 * lodFactor));
  const nSeg = scaledEven(48, lodFactor, 24);
  const pos: number[] = [];
  const uv: number[] = [];
  const tris: number[] = [];

  // Cache torso+cloth slice hull at arbitrary y so dipped neckline/armhole rings evaluate radius at actual py
  const sliceCache = new Map<number, { hull: Pt2[]; cx: number; cz: number }>();
  const sliceAtY = (yQuery: number) => {
    const key = Math.round(yQuery * 200);
    const hit = sliceCache.get(key);
    if (hit) return hit;
    let torsoX = 0.12 * H;
    const pts: Pt2[] = [];
    for (let v = 0; v < regions.length; v++) {
      if (regions[v] !== 0) continue;
      if (Math.abs(bodyP[v * 3 + 1] - yQuery) <= 0.026) {
        const x = bodyP[v * 3], z = bodyP[v * 3 + 2];
        if (Math.abs(x) > torsoX) torsoX = Math.abs(x);
        pts.push([x, z]);
      }
    }
    const xGate = Math.min(shHalfX, torsoX + 0.036);
    for (const cP of underCloth) {
      for (let i = 0; i < cP.length; i += 3) {
        const x = cP[i], py = cP[i + 1], z = cP[i + 2];
        if (Math.abs(py - yQuery) <= 0.026 && Math.abs(x) <= xGate) pts.push([x, z]);
      }
    }
    const hull = hull2(pts.length >= 3 ? pts : [[-0.14, -0.10], [0.14, -0.10], [0, 0.14]]);
    let cx = 0, cz = 0;
    for (const p of hull) { cx += p[0]; cz += p[1]; }
    cx /= hull.length; cz /= hull.length;
    const res = { hull, cx, cz };
    sliceCache.set(key, res);
    return res;
  };

  for (let r = 0; r < nRings; r++) {
    const vf = r / (nRings - 1);
    const y = yBot + vf * (yTop - yBot);
    const baseSl = sliceAtY(y);
    const cx = baseSl.cx, cz = baseSl.cz;

    const ringY = new Float32Array(nSeg);
    const rawR = new Float32Array(nSeg);
    for (let i = 0; i < nSeg; i++) {
      // Start seam at back centerline (Math.PI) so the sculpted front chest has zero UV/normal seam
      const ang = Math.PI + (i / nSeg) * Math.PI * 2;
      const dx = Math.sin(ang), dz = Math.cos(ang);
      let py = y;
      // Sculpted V-dipped front/back neckline & armhole clearance cutout on top rings
      if (vf > 0.72) {
        const topF = (vf - 0.72) / 0.28;
        const neckDip = Math.pow(Math.max(0, dz), 3) * 0.020 * H * topF;
        const sideCut = Math.pow(Math.abs(dx), 2.5) * 0.036 * H * topF;
        py -= Math.max(neckDip, sideCut);
      }
      // Subtle heroic V-point at the front waist hem
      if (vf < 0.22) {
        const botF = 1 - vf / 0.22;
        py -= Math.pow(Math.max(0, dz), 3) * 0.024 * H * botF;
      }
      ringY[i] = py;

      // Evaluate radius at BOTH nominal y and dipped py so neckline cuts never sink into chest/bust cloth
      const rNominal = hullRayR(baseSl.hull, cx, cz, dx, dz);
      const dippedSl = sliceAtY(py);
      const rDipped = hullRayR(dippedSl.hull, cx, cz, dx, dz);
      const frontAlign = Math.max(0, dz);
      const clear = 0.015 + frontAlign * 0.004;
      // Smooth sculpted breastbone keel (power 4 avoids sharp quad-diagonal creasing)
      const ridge = Math.pow(frontAlign, 4) * Math.sin(Math.min(1, vf * 1.15) * Math.PI) * 0.009;
      const fauld = vf < 0.16 ? (1 - vf / 0.16) * 0.010 : 0;
      rawR[i] = Math.max(rNominal, rDipped) + clear + ridge + fauld;
    }

    const smR = new Float32Array(rawR);
    for (let pass = 0; pass < 4; pass++) {
      const tmp = new Float32Array(smR);
      for (let i = 0; i < nSeg; i++) {
        smR[i] = Math.max(rawR[i], 0.25 * tmp[(i - 1 + nSeg) % nSeg] + 0.5 * tmp[i] + 0.25 * tmp[(i + 1) % nSeg]);
      }
    }

    for (let i = 0; i <= nSeg; i++) {
      const idx = i % nSeg;
      const ang = Math.PI + (idx / nSeg) * Math.PI * 2;
      const dx = Math.sin(ang), dz = Math.cos(ang);
      const rad = smR[idx];
      pos.push(cx + dx * rad, ringY[idx], cz + dz * rad);
      uv.push(i / nSeg, vf);
    }
  }

  const stride = nSeg + 1;
  for (let r = 0; r < nRings - 1; r++) {
    for (let i = 0; i < nSeg; i++) {
      const a = r * stride + i, b = a + 1, c = (r + 1) * stride + i, d = c + 1;
      // Symmetric quad diagonals across the front centerline (i = nSeg / 2)
      if (i < nSeg / 2) tris.push(a, b, c, b, d, c);
      else tris.push(a, b, d, a, d, c);
    }
  }

  const solid = solidifyPlateShell(new Float32Array(pos), new Float32Array(uv), new Uint32Array(tris), 0.0055);
  return { name: 'armor.cuirass', ...solid };
}

/** Layered domed shoulder pauldron ray-seated directly onto the deltoid + sleeve surface. */
function buildPauldronMesh(
  morph: MorphEvaluation,
  field: BodyField,
  side: 1 | -1,
  lodFactor = 1,
): RawExternalMesh {
  const lm = morph.landmarks;
  const H = morph.heightM;

  const sh = side > 0 ? lm.shoulderL : lm.shoulderR;
  const el = side > 0 ? lm.elbowL : lm.elbowR;

  // Arm axis unit frame: a = along humerus, up = upward perpendicular, fw = forward (+Z)
  let ax = el[0] - sh[0], ay = el[1] - sh[1], az = el[2] - sh[2];
  const armLen = Math.hypot(ax, ay, az) || 1;
  ax /= armLen; ay /= armLen; az /= armLen;
  let ux = -ay * ax, uy = 1 - ay * ay, uz = -ay * az;
  const ul = Math.hypot(ux, uy, uz) || 1;
  ux /= ul; uy /= ul; uz /= ul;
  let fx = ay * uz - az * uy, fy = az * ux - ax * uz, fz = ax * uy - ay * ux;
  if (fz < 0) { fx = -fx; fy = -fy; fz = -fz; }

  const nU = Math.max(6, Math.round(10 * lodFactor)); // stations along shoulder -> upper bicep
  const nV = scaledEven(18, lodFactor, 10); // wrap angle across top/front/back of deltoid
  const sStart = -0.022 * H;
  const sEnd = Math.min(0.36 * armLen, 0.092 * H);

  // Ray-sample the exact local deltoid + sleeve surface distance (field.D - field.F) at every (iu, iv)
  // so loose underarm fabric NEVER inflates the upper deltoid radius!
  const sBuf = [0, 0, 0, 0];
  const fBuf = [0, 0, 0, 0];
  const rawGrid: Float32Array[] = Array.from({ length: nU + 1 }, () => new Float32Array(nV + 1));

  for (let iu = 0; iu <= nU; iu++) {
    const tu = iu / nU;
    const s = sStart + tu * (sEnd - sStart);
    const ox = sh[0] + ax * s;
    const oy = sh[1] + ay * s;
    const oz = sh[2] + az * s;
    const halfAng = (0.38 + 0.06 * Math.sin(tu * Math.PI)) * Math.PI;

    for (let iv = 0; iv <= nV; iv++) {
      const tv = iv / nV;
      const phi = (tv * 2 - 1) * halfAng;
      const cPhi = Math.cos(phi), sPhi = Math.sin(phi);
      const dx = ux * cPhi + fx * sPhi;
      const dy = uy * cPhi + fy * sPhi;
      const dz = uz * cPhi + fz * sPhi;

      // March inward from outside the deltoid until hitting body+sleeve composite SDF (D - F <= 0.002)
      let rHit = 0.042 * H;
      for (let t = 0.145; t >= 0.015; t -= 0.003) {
        const px = ox + dx * t, py = oy + dy * t, pz = oz + dz * t;
        if (!field.sample(px, py, pz, sBuf)) continue;
        field.sample(px, py, pz, fBuf, field.F);
        const comp = sBuf[0] - fBuf[0];
        if (comp <= 0.002) {
          rHit = t + Math.max(0, 0.002 - comp);
          break;
        }
      }
      // Snug forged-plate clearance: hugs trapezius/collar closely at tu=0, crisp 8mm over deltoid
      const edgeTight = tu < 0.20 ? 0.0045 + (tu / 0.20) * 0.0035 : 0.008;
      const crest = cPhi > 0 ? Math.pow(cPhi, 4) * 0.004 : 0;
      const lameStep = tu > 0.60 ? 0.003 : 0;
      rawGrid[iu][iv] = rHit + edgeTight + crest + lameStep;
    }
  }

  // Smooth the 2D radius grid (3 passes) while never shrinking below raw surface + clearance
  const smGrid: Float32Array[] = rawGrid.map((row) => new Float32Array(row));
  for (let pass = 0; pass < 3; pass++) {
    const prev = smGrid.map((row) => new Float32Array(row));
    for (let iu = 0; iu <= nU; iu++) {
      for (let iv = 0; iv <= nV; iv++) {
        let sum = prev[iu][iv] * 4, wt = 4;
        if (iu > 0) { sum += prev[iu - 1][iv]; wt++; }
        if (iu < nU) { sum += prev[iu + 1][iv]; wt++; }
        if (iv > 0) { sum += prev[iu][iv - 1]; wt++; }
        if (iv < nV) { sum += prev[iu][iv + 1]; wt++; }
        smGrid[iu][iv] = Math.max(rawGrid[iu][iv] - 0.001, sum / wt);
      }
    }
  }

  const pos: number[] = [];
  const uv: number[] = [];
  const tris: number[] = [];

  for (let iu = 0; iu <= nU; iu++) {
    const tu = iu / nU;
    const s = sStart + tu * (sEnd - sStart);
    const ox = sh[0] + ax * s;
    const oy = sh[1] + ay * s;
    const oz = sh[2] + az * s;
    const halfAng = (0.38 + 0.06 * Math.sin(tu * Math.PI)) * Math.PI;

    for (let iv = 0; iv <= nV; iv++) {
      const tv = iv / nV;
      const phi = (tv * 2 - 1) * halfAng;
      const rLocal = smGrid[iu][iv];
      const cU = Math.cos(phi) * rLocal;
      const cF = Math.sin(phi) * rLocal;
      pos.push(
        ox + ux * cU + fx * cF,
        oy + uy * cU + fy * cF,
        oz + uz * cU + fz * cF,
      );
      uv.push(tv, tu);
    }
  }

  const stride = nV + 1;
  for (let iu = 0; iu < nU; iu++) {
    for (let iv = 0; iv < nV; iv++) {
      const a = iu * stride + iv, b = a + 1, c = (iu + 1) * stride + iv, d = c + 1;
      if (side > 0) tris.push(a, c, d, a, d, b);
      else tris.push(a, d, c, a, b, d);
    }
  }

  const solid = solidifyPlateShell(new Float32Array(pos), new Float32Array(uv), new Uint32Array(tris), 0.004);
  return { name: side > 0 ? 'armor.pauldron.L' : 'armor.pauldron.R', ...solid };
}

/** Tapered forearm vambrace / bracer seated along lowerarm (elbow -> wrist). */
function buildBracerMesh(
  morph: MorphEvaluation,
  side: 1 | -1,
  underCloth: readonly Float32Array[],
  lodFactor = 1,
): RawExternalMesh {
  const bodyP = morph.skinPositions;
  const lm = morph.landmarks;
  const mpfb = loadMpfbMesh();
  const regions = mpfb.regions;
  const armReg = side > 0 ? 3 : 4;

  const el = side > 0 ? lm.elbowL : lm.elbowR;
  const wr = side > 0 ? lm.wristL : lm.wristR;
  let ax = wr[0] - el[0], ay = wr[1] - el[1], az = wr[2] - el[2];
  const fLen = Math.hypot(ax, ay, az) || 1;
  ax /= fLen; ay /= fLen; az /= fLen;
  let ux = -ay * ax, uy = 1 - ay * ay, uz = -ay * az;
  const ul = Math.hypot(ux, uy, uz) || 1;
  ux /= ul; uy /= ul; uz /= ul;
  let fx = ay * uz - az * uy, fy = az * ux - ax * uz, fz = ax * uy - ay * ux;
  if (fz < 0) { fx = -fx; fy = -fy; fz = -fz; }

  const armPts: [number, number, number][] = [];
  for (let v = 0; v < regions.length; v++) {
    if (regions[v] !== armReg) continue;
    armPts.push([bodyP[v * 3], bodyP[v * 3 + 1], bodyP[v * 3 + 2]]);
  }
  for (const cP of underCloth) {
    for (let i = 0; i < cP.length; i += 3) {
      if (side * cP[i] > Math.abs(el[0]) * 0.7) armPts.push([cP[i], cP[i + 1], cP[i + 2]]);
    }
  }

  const s0 = fLen * 0.24;
  const s1 = fLen * 0.90;
  const nRings = Math.max(5, Math.round(8 * lodFactor));
  const nSeg = scaledEven(24, lodFactor, 12);
  const pos: number[] = [];
  const uv: number[] = [];
  const tris: number[] = [];

  for (let r = 0; r < nRings; r++) {
    const tf = r / (nRings - 1);
    const s = s0 + tf * (s1 - s0);
    // Measure cross-section radius around axis at station s
    let maxR = 0.028;
    for (const [px, py, pz] of armPts) {
      const vx = px - el[0], vy = py - el[1], vz = pz - el[2];
      const proj = vx * ax + vy * ay + vz * az;
      if (Math.abs(proj - s) > 0.025) continue;
      const rad = Math.hypot(vx - proj * ax, vy - proj * ay, vz - proj * az);
      if (rad < 0.085 && rad > maxR) maxR = rad;
    }
    const rimFlare = (r === 0 || r === nRings - 1) ? 0.004 : 0;
    const rad = maxR + 0.009 + rimFlare;

    for (let i = 0; i <= nSeg; i++) {
      const ang = (i / nSeg) * Math.PI * 2;
      const cU = Math.cos(ang) * rad;
      const cF = Math.sin(ang) * rad;
      pos.push(
        el[0] + ax * s + ux * cU + fx * cF,
        el[1] + ay * s + uy * cU + fy * cF,
        el[2] + az * s + uz * cU + fz * cF,
      );
      uv.push(i / nSeg, tf);
    }
  }

  const stride = nSeg + 1;
  for (let r = 0; r < nRings - 1; r++) {
    for (let i = 0; i < nSeg; i++) {
      const a = r * stride + i, b = a + 1, c = (r + 1) * stride + i, d = c + 1;
      if (side > 0) tris.push(a, c, d, a, d, b);
      else tris.push(a, d, c, a, b, d);
    }
  }

  const solid = solidifyPlateShell(new Float32Array(pos), new Float32Array(uv), new Uint32Array(tris), 0.004);
  return { name: side > 0 ? 'armor.bracer.L' : 'armor.bracer.R', ...solid };
}

/** Sculpted front/side shin greave + domed knee poleyn clearing shins & leather boots. */
function buildGreaveMesh(
  morph: MorphEvaluation,
  side: 1 | -1,
  underCloth: readonly Float32Array[],
  lodFactor = 1,
): RawExternalMesh {
  const bodyP = morph.skinPositions;
  const lm = morph.landmarks;
  const mpfb = loadMpfbMesh();
  const regions = mpfb.regions;
  const H = morph.heightM;
  const legReg = side > 0 ? 7 : 8;

  const ankle = side > 0 ? lm.ankleL : lm.ankleR;
  const knee = side > 0 ? lm.kneeL : lm.kneeR;
  const yBot = ankle[1] + 0.025 * H;
  const yTop = knee[1] + 0.036 * H;

  const legPts: [number, number, number][] = [];
  for (let v = 0; v < regions.length; v++) {
    if (regions[v] !== legReg) continue;
    legPts.push([bodyP[v * 3], bodyP[v * 3 + 1], bodyP[v * 3 + 2]]);
  }
  for (const cP of underCloth) {
    for (let i = 0; i < cP.length; i += 3) {
      if (side * cP[i] > 0.005 && cP[i + 1] >= yBot - 0.03 && cP[i + 1] <= yTop + 0.03) {
        legPts.push([cP[i], cP[i + 1], cP[i + 2]]);
      }
    }
  }

  const nRings = Math.max(7, Math.round(11 * lodFactor));
  const nSeg = scaledEven(16, lodFactor, 10); // wraps ~210 degrees around front and sides of shin/knee
  const halfAng = Math.PI * 0.60;
  const pos: number[] = [];
  const uv: number[] = [];
  const tris: number[] = [];

  for (let r = 0; r < nRings; r++) {
    const tf = r / (nRings - 1);
    const y = yBot + tf * (yTop - yBot);
    const pts: Pt2[] = [];
    for (const [px, py, pz] of legPts) {
      if (Math.abs(py - y) <= 0.024) pts.push([px, pz]);
    }
    const hull = hull2(pts.length >= 3 ? pts : [[ankle[0] - 0.04, ankle[2] - 0.04], [ankle[0] + 0.04, ankle[2] - 0.04], [ankle[0], ankle[2] + 0.06]]);
    let cx = 0, cz = 0;
    for (const p of hull) { cx += p[0]; cz += p[1]; }
    cx /= hull.length; cz /= hull.length;

    // Domed knee poleyn protrusion at the upper 25% of the greave
    const kneeDome = tf > 0.72 ? Math.sin(((tf - 0.72) / 0.28) * Math.PI) * 0.014 : 0;

    for (let i = 0; i <= nSeg; i++) {
      const tv = i / nSeg;
      const ang = (tv * 2 - 1) * halfAng; // 0 = straight forward (+Z)
      const dx = Math.sin(ang), dz = Math.cos(ang);
      const rBase = hullRayR(hull, cx, cz, dx, dz);
      // Raised central shin ridge along +Z
      const crest = Math.pow(Math.max(0, dz), 6) * (0.007 + kneeDome);
      const rad = rBase + 0.010 + crest;
      pos.push(cx + dx * rad, y, cz + dz * rad);
      uv.push(tv, tf);
    }
  }

  const stride = nSeg + 1;
  for (let r = 0; r < nRings - 1; r++) {
    for (let i = 0; i < nSeg; i++) {
      const a = r * stride + i, b = a + 1, c = (r + 1) * stride + i, d = c + 1;
      tris.push(a, b, d, a, d, c);
    }
  }

  const solid = solidifyPlateShell(new Float32Array(pos), new Float32Array(uv), new Uint32Array(tris), 0.0045);
  return { name: side > 0 ? 'armor.greave.L' : 'armor.greave.R', ...solid };
}

/**
 * Build and rigidly seat a full Track 2 fantasy plate armor kit (`'scout'` or
 * `'plate'`) cleanly over any morphed MPFB body and Track 1 cloth under-layers.
 */
export function buildPlateArmorKit(
  morph: MorphEvaluation,
  bodyTris: Uint16Array | Uint32Array,
  style: ArmorKitStyle,
  opts: {
    field?: BodyField;
    underGarments?: readonly DrapedGarmentResult[];
    quality?: HumanQuality;
    runCoverage?: boolean;
  } = {},
): DrapedGarmentResult[] {
  if (style === 'none') return [];
  const lodFactor = armorLodScale(opts.quality ?? 'medium');
  const field = opts.field ?? new BodyField(morph.skinPositions, bodyTris, 0.018, 0.14);
  const underGarments = opts.underGarments ?? [];
  // Torso/arm armor clears tight torso/sleeve layers; greaves clear ONLY boots/trousers/breeches (NEVER flared skirts/robes!)
  const torsoClothPos = underGarments
    .filter((g) => g.kind === 'tunic' || g.kind === 'shirt' || g.kind === 'jerkin' || g.kind === 'robe')
    .map((g) => g.positions);
  const shinLayerPos = underGarments
    .filter((g) => g.kind === 'boots' || g.kind === 'trousers' || g.kind === 'breeches')
    .map((g) => g.positions);

  const pieces: Array<{
    raw: RawExternalMesh;
    anchor: FitAnchorRegion;
    clearance: number;
    maxSeatShift: number;
    rigidBones: Array<{ bone: string; weight: number }>;
  }> = [];

  if (style === 'plate') {
    pieces.push({
      raw: buildCuirassMesh(morph, field, torsoClothPos, lodFactor),
      anchor: 'chest',
      clearance: 0.008,
      maxSeatShift: 0.012,
      rigidBones: [{ bone: 'spine_03', weight: 0.72 }, { bone: 'spine_02', weight: 0.28 }],
    });
  }

  // Both 'scout' and 'plate' include domed shoulder pauldrons & forearm bracers
  pieces.push(
    {
      raw: buildPauldronMesh(morph, field, 1, lodFactor),
      anchor: 'shoulder.L',
      clearance: 0.005,
      maxSeatShift: 0.004,
      rigidBones: [{ bone: 'upperarm_l', weight: 0.72 }, { bone: 'clavicle_l', weight: 0.28 }],
    },
    {
      raw: buildPauldronMesh(morph, field, -1, lodFactor),
      anchor: 'shoulder.R',
      clearance: 0.005,
      maxSeatShift: 0.004,
      rigidBones: [{ bone: 'upperarm_r', weight: 0.72 }, { bone: 'clavicle_r', weight: 0.28 }],
    },
    {
      raw: buildBracerMesh(morph, 1, torsoClothPos, lodFactor),
      anchor: 'forearm.L',
      clearance: 0.005,
      maxSeatShift: 0.010,
      rigidBones: [{ bone: 'lowerarm_l', weight: 1.0 }],
    },
    {
      raw: buildBracerMesh(morph, -1, torsoClothPos, lodFactor),
      anchor: 'forearm.R',
      clearance: 0.005,
      maxSeatShift: 0.010,
      rigidBones: [{ bone: 'lowerarm_r', weight: 1.0 }],
    },
  );

  if (style === 'plate') {
    pieces.push(
      {
        raw: buildGreaveMesh(morph, 1, shinLayerPos, lodFactor),
        anchor: 'shin.L',
        clearance: 0.006,
        maxSeatShift: 0.012,
        rigidBones: [{ bone: 'calf_l', weight: 1.0 }],
      },
      {
        raw: buildGreaveMesh(morph, -1, shinLayerPos, lodFactor),
        anchor: 'shin.R',
        clearance: 0.006,
        maxSeatShift: 0.012,
        rigidBones: [{ bone: 'calf_r', weight: 1.0 }],
      },
    );
  }

  return pieces.map((piece) =>
    fitExternalGarment(morph, bodyTris, piece.raw, {
      mode: 'rigid',
      anchor: piece.anchor,
      autoAlign: false, // already drafted directly in target body coordinates
      clearance: piece.clearance,
      maxSeatShift: piece.maxSeatShift,
      field,
      rigidBones: piece.rigidBones,
      runCoverage: opts.runCoverage,
    }),
  );
}
