/**
 * Hybrid Sculpted Hair, 1D `BodyField` Strand Draping, Eyebrows & Facial Hair
 * for the MPFB morph kernel (pure TypeScript, zero external runtime assets).
 *
 * Layer 1 — Morphed-scalp base cap + tapered sculpted hair clumps (`buzz`,
 *           `crop`, `bob`, `bun`, `curly`, `mohawk`) + HM08-anchored sculpted
 *           eyebrows and facial hair (`stubble`, `moustache`, `beard`).
 * Layer 2 — Fast 1D XPBD strand-draping solver over the shared stacked
 *           `BodyField` (`body + cloth + plate armor + cloak`) so `long` hair
 *           and `ponytail` tails flow cleanly over shoulders, chests, robes,
 *           and pauldrons without clipping, then skin smoothly across
 *           `head -> neck_01 -> spine_03`.
 */

import { BodyField } from './drape';
import { measureFaceAnchors } from './expressions';
import { loadMpfbMesh } from './pack-reader';
import type { HumanParams } from '../params';
import type { HumanQuality } from '../surfaces';
import type { MorphEvaluation } from './types';

export interface HairMeshData {
  name: string;
  materialKind: 'hair' | 'brow' | 'facialHair' | 'accent';
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  colors: Float32Array;
  indices: Uint32Array;
  /**
   * Per-vertex blend factor in [0, 1]:
   *  - 0 = 100% rigid `head` bone
   *  - >0 = progressive blend into `neck_01` / `spine_03` for lower draped locks
   */
  torsoBlend: Float32Array;
}

export interface MpfbHairBundle {
  parts: HairMeshData[];
  stats: {
    style: string;
    facialHair: string;
    totalVerts: number;
    totalTris: number;
    drapedStrands: number;
    buildMs: number;
  };
}

const TAU = Math.PI * 2;
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / (e1 - e0 || 1));
  return t * t * (3 - 2 * t);
};

function makeRng(seed: number): () => number {
  let s = (seed * 2654435761) >>> 0;
  if (s === 0) s = 1337;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

// ── 1. Morphed MPFB Skull & Face Surface Sampler ─────────────────────────────

export interface SkullSampler {
  cx: number;
  cy: number;
  cz: number;
  headH: number;
  headW: number;
  headD: number;
  eyeY: number;
  eyeZ: number;
  crownY: number;
  jawY: number;
  earY: number;
  earZ: number;
  earX: number;
  /** Sample exact morphed skull surface position & outward normal at azimuth `az` (0=front, +-pi=back) and elevation `el` (-pi/2..pi/2). */
  surface(az: number, el: number, loft: number): { p: [number, number, number]; n: [number, number, number]; r: number };
  /** Raw spherical radius of skull at (az, el). */
  radiusAt(az: number, el: number): number;
}

export function buildSkullSampler(morph: MorphEvaluation): SkullSampler {
  const mesh = loadMpfbMesh();
  const P = morph.skinPositions;
  const regions = mesh.regions;
  const eyeY = (morph.eyeL.center[1] + morph.eyeR.center[1]) * 0.5;
  const eyeZ = (morph.eyeL.center[2] + morph.eyeR.center[2]) * 0.5;
  const crownY = morph.landmarks.crown[1];
  const jawY = morph.landmarks.jaw[1];
  const headH = Math.max(0.18, crownY - jawY);

  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let v = 0; v < regions.length; v++) {
    if (regions[v] !== 1) continue;
    const x = P[v * 3], z = P[v * 3 + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const headW = Math.max(0.12, (maxX - minX) * 0.5);
  const headD = Math.max(0.14, (maxZ - minZ) * 0.5);

  const cx = 0;
  const cy = eyeY + headH * 0.06;
  const cz = (minZ + maxZ) * 0.5 - headD * 0.06;

  // Ear landmark (HM08 left ear helix outer vertex 12038)
  const earX = Math.max(0.068, Math.abs(P[12038 * 3]));
  const earY = P[12038 * 3 + 1];
  const earZ = P[12038 * 3 + 2];

  // Build spherical radius lookup grid R[iel * nAz + iaz] excluding protruding ear geometry
  const nAz = 48;
  const nEl = 28;
  const sumR = new Float32Array(nAz * nEl);
  const cntR = new Float32Array(nAz * nEl);
  const maxR = new Float32Array(nAz * nEl);

  const elMin = -0.45 * Math.PI;
  const elMax = 0.5 * Math.PI;

  for (let v = 0; v < regions.length; v++) {
    if (regions[v] !== 1) continue;
    const x = P[v * 3], y = P[v * 3 + 1], z = P[v * 3 + 2];
    // Exclude protruding ears (including elf ear tips) so scalp caps glide smoothly behind ears
    if (
      Math.abs(x) > earX * 0.78 &&
      y > earY - headH * 0.24 &&
      y < earY + headH * 0.26 &&
      z > earZ - headD * 0.34 &&
      z < earZ + headD * 0.24
    ) {
      continue;
    }
    const dx = x - cx, dy = y - cy, dz = z - cz;
    const r = Math.hypot(dx, dy, dz);
    if (r < 0.03) continue;
    const az = Math.atan2(dx, dz); // [-pi, pi]
    const el = Math.asin(clamp(dy / r, -1, 1));
    if (el < elMin) continue;

    const u = ((az + Math.PI) / TAU) * nAz;
    const t = ((el - elMin) / (elMax - elMin)) * (nEl - 1);
    const ia = ((Math.floor(u) % nAz) + nAz) % nAz;
    const ie = clamp(Math.round(t), 0, nEl - 1);
    const cell = ie * nAz + ia;
    sumR[cell] += r;
    cntR[cell] += 1;
    if (r > maxR[cell]) maxR[cell] = r;
  }

  const grid = new Float32Array(nAz * nEl);
  const fallbackR = (headW + headD) * 0.45;
  for (let i = 0; i < grid.length; i++) {
    grid[i] = cntR[i] > 0 ? 0.35 * (sumR[i] / cntR[i]) + 0.65 * maxR[i] : 0;
  }

  // Fill empty cells (near poles & ear cutouts) from neighbors, then smooth lightly
  for (let pass = 0; pass < 6; pass++) {
    const prev = Float32Array.from(grid);
    for (let ie = 0; ie < nEl; ie++) {
      for (let ia = 0; ia < nAz; ia++) {
        const idx = ie * nAz + ia;
        if (prev[idx] > 0) continue;
        let s = 0, w = 0;
        const dirs = [[-1, 0], [1, 0], [0, -1], [0, 1]];
        for (const [de, da] of dirs) {
          const ne = ie + de;
          if (ne < 0 || ne >= nEl) continue;
          const na = (ia + da + nAz) % nAz;
          const val = prev[ne * nAz + na];
          if (val > 0) { s += val; w += 1; }
        }
        if (w > 0) grid[idx] = s / w;
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] <= 0) grid[i] = fallbackR;

  // Pole consistency on top ring
  let topAvg = 0;
  for (let ia = 0; ia < nAz; ia++) topAvg += grid[(nEl - 1) * nAz + ia];
  topAvg /= nAz;
  for (let ia = 0; ia < nAz; ia++) grid[(nEl - 1) * nAz + ia] = topAvg;

  // Two light smoothing passes (preserving max outer envelope so cap never clips inside skull)
  for (let pass = 0; pass < 2; pass++) {
    const prev = Float32Array.from(grid);
    for (let ie = 1; ie < nEl - 1; ie++) {
      for (let ia = 0; ia < nAz; ia++) {
        const l = prev[ie * nAz + ((ia - 1 + nAz) % nAz)];
        const r = prev[ie * nAz + ((ia + 1) % nAz)];
        const u = prev[(ie + 1) * nAz + ia];
        const d = prev[(ie - 1) * nAz + ia];
        const c = prev[ie * nAz + ia];
        grid[ie * nAz + ia] = Math.max(c * 0.992, 0.44 * c + 0.14 * (l + r + u + d));
      }
    }
  }

  const radiusAt = (az: number, el: number): number => {
    const aNorm = ((((az + Math.PI) % TAU) + TAU) % TAU) / TAU;
    const fa = aNorm * nAz;
    const ia0 = Math.floor(fa) % nAz;
    const ia1 = (ia0 + 1) % nAz;
    const wa = fa - Math.floor(fa);

    const fe = clamp((el - elMin) / (elMax - elMin), 0, 1) * (nEl - 1);
    const ie0 = Math.min(nEl - 2, Math.floor(fe));
    const ie1 = ie0 + 1;
    const we = fe - ie0;

    const r00 = grid[ie0 * nAz + ia0];
    const r10 = grid[ie0 * nAz + ia1];
    const r01 = grid[ie1 * nAz + ia0];
    const r11 = grid[ie1 * nAz + ia1];
    const r0 = r00 + (r10 - r00) * wa;
    const r1 = r01 + (r11 - r01) * wa;
    return r0 + (r1 - r0) * we;
  };

  const surface = (az: number, el: number, loft: number) => {
    const ce = Math.cos(el);
    const nx = ce * Math.sin(az);
    const ny = Math.sin(el);
    const nz = ce * Math.cos(az);
    const r = radiusAt(az, el);
    const rr = r + loft;
    return {
      p: [cx + nx * rr, cy + ny * rr, cz + nz * rr] as [number, number, number],
      n: [nx, ny, nz] as [number, number, number],
      r,
    };
  };

  return { cx, cy, cz, headH, headW, headD, eyeY, eyeZ, crownY, jawY, earY, earZ, earX, surface, radiusAt };
}

// ── 2. Mesh Accumulator & Sculpted Lock Geometry Primitive ───────────────────

class HairGeomBuilder {
  private pos: number[] = [];
  private uv: number[] = [];
  private col: number[] = [];
  private idx: number[] = [];
  private blend: number[] = [];

  get vertCount(): number {
    return this.pos.length / 3;
  }

  pushVert(
    x: number, y: number, z: number,
    u: number, v: number,
    r: number, g: number, b: number,
    torsoBlend = 0,
  ): number {
    const id = this.pos.length / 3;
    this.pos.push(x, y, z);
    this.uv.push(u, v);
    this.col.push(r, g, b);
    this.blend.push(torsoBlend);
    return id;
  }

  pushTri(a: number, b: number, c: number): void {
    this.idx.push(a, b, c);
  }

  pushQuad(a: number, b: number, c: number, d: number): void {
    this.idx.push(a, b, c, a, c, d);
  }

  /**
   * Sweep a sculpted tapered hair clump / ribbon along a 3D centerline `pts`.
   * Cross-section has a softly ridged diamond/almond profile that reads crisply
   * in both clay blockout and styled PBR, tapering to a clean point at the tip.
   */
  addSculptedLock(opts: {
    pts: readonly [number, number, number][];
    /** Outward surface normal reference per station (or single fallback). */
    outNormals: readonly [number, number, number][];
    width: (t: number) => number;
    thickness: (t: number) => number;
    sides: number;
    toneShift?: number;
    /** Optional per-station torso skinning blend factor (0=head, 1=upper torso). */
    blendAt?: (t: number, y: number) => number;
    /** Subtle twist angle along the strand (radians). */
    twist?: number;
  }): void {
    const { pts, outNormals, width, thickness, sides } = opts;
    const n = pts.length;
    if (n < 2) return;
    const tone = opts.toneShift ?? 1.0;
    const twistTotal = opts.twist ?? 0;

    // Precompute smooth parallel-transport frames (tangent T, outward normal N, ribbon width axis B)
    const tangents: [number, number, number][] = [];
    for (let i = 0; i < n; i++) {
      const pPrev = pts[Math.max(0, i - 1)];
      const pNext = pts[Math.min(n - 1, i + 1)];
      let tx = pNext[0] - pPrev[0];
      let ty = pNext[1] - pPrev[1];
      let tz = pNext[2] - pPrev[2];
      const tl = Math.hypot(tx, ty, tz) || 1;
      tangents.push([tx / tl, ty / tl, tz / tl]);
    }

    const baseStart = this.vertCount;
    const stride = sides + 1;

    // Build profile rings (0..n-2 have full rings, n-1 collapses cleanly to tip apex)
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      const [px, py, pz] = pts[i];
      const [tx, ty, tz] = tangents[i];
      const [onx, ony, onz] = outNormals[Math.min(i, outNormals.length - 1)];

      // Gram-Schmidt outward normal perpendicular to tangent
      const dot = onx * tx + ony * ty + onz * tz;
      let nx = onx - dot * tx;
      let ny = ony - dot * ty;
      let nz = onz - dot * tz;
      let nl = Math.hypot(nx, ny, nz);
      if (nl < 1e-4) {
        // Fallback perpendicular vector
        const refX = Math.abs(ty) < 0.9 ? 0 : 1;
        const refY = Math.abs(ty) < 0.9 ? 1 : 0;
        nx = ty * 0 - tz * refY;
        ny = tz * refX - tx * 0;
        nz = tx * refY - ty * refX;
        nl = Math.hypot(nx, ny, nz) || 1;
      }
      nx /= nl; ny /= nl; nz /= nl;

      // Width axis B = T x N
      let bx = ty * nz - tz * ny;
      let by = tz * nx - tx * nz;
      let bz = tx * ny - ty * nx;
      const bl = Math.hypot(bx, by, bz) || 1;
      bx /= bl; by /= bl; bz /= bl;

      if (Math.abs(twistTotal) > 1e-4) {
        const ang = twistTotal * t;
        const ca = Math.cos(ang), sa = Math.sin(ang);
        const rbx = bx * ca + nx * sa, rby = by * ca + ny * sa, rbz = bz * ca + nz * sa;
        const rnx = -bx * sa + nx * ca, rny = -by * sa + ny * ca, rnz = -bz * sa + nz * ca;
        bx = rbx; by = rby; bz = rbz;
        nx = rnx; ny = rny; nz = rnz;
      }

      const w = i === n - 1 ? 0.0004 : Math.max(0.0005, width(t));
      const h = i === n - 1 ? 0.0003 : Math.max(0.0004, thickness(t));
      const tb = opts.blendAt ? opts.blendAt(t, py) : 0;

      // Root darkening -> glossy mid-length highlight -> subtle tip depth
      const shade = tone * (0.80 + 0.24 * Math.sin(Math.min(1, t * 1.15) * Math.PI * 0.72));

      for (let s = 0; s <= sides; s++) {
        const u = s / sides;
        const phi = u * TAU;
        const c = Math.cos(phi);
        const sn = Math.sin(phi);
        // Sculpted almond-ridge cross section: fuller outer crest (+N), gently flatter inner face (-N)
        const ridge = sn > 0 ? 1.0 + 0.16 * sn * sn : 0.72;
        const offB = c * w;
        const offN = sn * h * ridge;
        const ringShade = shade * (0.94 + 0.08 * Math.max(0, sn));
        this.pushVert(
          px + bx * offB + nx * offN,
          py + by * offB + ny * offN,
          pz + bz * offB + nz * offN,
          u,
          t,
          ringShade,
          ringShade,
          ringShade,
          tb,
        );
      }
    }

    // Connect rings with outward CCW winding
    for (let i = 0; i < n - 1; i++) {
      for (let s = 0; s < sides; s++) {
        const a = baseStart + i * stride + s;
        const b = a + 1;
        const c = baseStart + (i + 1) * stride + s;
        const d = c + 1;
        this.pushQuad(a, c, d, b);
      }
    }

    // Close root cap so lock is watertight
    const rootCenter = this.pushVert(
      pts[0][0], pts[0][1], pts[0][2],
      0.5, 0,
      tone * 0.76, tone * 0.76, tone * 0.76,
      opts.blendAt ? opts.blendAt(0, pts[0][1]) : 0,
    );
    for (let s = 0; s < sides; s++) {
      this.pushTri(rootCenter, baseStart + s, baseStart + s + 1);
    }
  }

  /**
   * Build a snug scalp base cap conforming directly to the morphed MPFB skull
   * surface, with an anatomical hairline curve (forehead, temple dips, ear arch, nape).
   */
  addScalpCap(
    skull: SkullSampler,
    opts: {
      loft: number;
      nAz: number;
      nEl: number;
      /** Minimum elevation `el` (radians) as a function of azimuth `az` (0=front, +-pi=back). */
      hairlineEl: (az: number) => number;
      /** Extra thickness/lift profile as a function of `(az, elFrac)` where `elFrac=0` is hairline, `1` is crown. */
      loftProfile?: (az: number, elFrac: number) => number;
    },
  ): void {
    const { nAz, nEl, loft, hairlineEl, loftProfile } = opts;
    const baseStart = this.vertCount;
    const stride = nAz + 1;

    for (let ie = 0; ie <= nEl; ie++) {
      const f = ie / nEl; // 0 = hairline rim, 1 = crown pole
      for (let ia = 0; ia <= nAz; ia++) {
        const u = ia / nAz;
        const az = -Math.PI + u * TAU;
        const el0 = hairlineEl(az);
        const el = el0 + f * (Math.PI * 0.495 - el0);
        // Taper the rim smoothly down onto the skull so the hairline has zero floating shelf
        const rimTaper = smoothstep(0, 0.16, f);
        const extra = loftProfile ? loftProfile(az, f) : 0;
        const localLoft = 0.0012 + (loft + extra) * rimTaper;
        const { p } = skull.surface(az, el, localLoft);
        const shade = 0.80 + 0.18 * smoothstep(0, 0.65, f);
        this.pushVert(p[0], p[1], p[2], u * 2, f, shade, shade, shade, 0);
      }
    }

    for (let ie = 0; ie < nEl; ie++) {
      for (let ia = 0; ia < nAz; ia++) {
        const a = baseStart + ie * stride + ia;
        const b = a + 1;
        const c = baseStart + (ie + 1) * stride + ia;
        const d = c + 1;
        this.pushQuad(a, b, d, c);
      }
    }
  }

  finish(name: string, materialKind: HairMeshData['materialKind']): HairMeshData {
    const P = Float32Array.from(this.pos);
    const T = Uint32Array.from(this.idx);
    const U = Float32Array.from(this.uv);
    const C = Float32Array.from(this.col);
    const B = Float32Array.from(this.blend);

    // Smooth area-weighted vertex normals
    const N = new Float32Array(P.length);
    for (let t = 0; t < T.length; t += 3) {
      const a = T[t] * 3, b = T[t + 1] * 3, c = T[t + 2] * 3;
      const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
      const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      N[a] += nx; N[a + 1] += ny; N[a + 2] += nz;
      N[b] += nx; N[b + 1] += ny; N[b + 2] += nz;
      N[c] += nx; N[c + 1] += ny; N[c + 2] += nz;
    }
    for (let i = 0; i < N.length; i += 3) {
      const l = Math.hypot(N[i], N[i + 1], N[i + 2]);
      if (l > 1e-12) {
        N[i] /= l; N[i + 1] /= l; N[i + 2] /= l;
      } else {
        N[i] = 0; N[i + 1] = 1; N[i + 2] = 0;
      }
    }
    return { name, materialKind, positions: P, normals: N, uvs: U, colors: C, indices: T, torsoBlend: B };
  }
}

// ── 3. 1D XPBD Strand-Draping Solver (Reuses Stacked BodyField) ──────────────

interface StrandDrapeOptions {
  root: [number, number, number];
  /** Initial launch direction leaving the scalp/tie (unit vector). */
  launchDir: [number, number, number];
  /** Preferred lateral/sweep bias vector (helps side parts & chest/back routing). */
  flowBias?: [number, number, number];
  length: number;
  nodes: number;
  clearance: number;
  /** Bending stiffness near root (0..1) preserving crown arch / ponytail arc. */
  rootStiff: number;
  /** Gentle S-wave curl amplitude in metres. */
  waveAmp?: number;
  wavePhase?: number;
  waveFreq?: number;
  field: BodyField;
  skull: SkullSampler;
}

function drapeHairStrand(opts: StrandDrapeOptions): {
  pts: [number, number, number][];
  outNormals: [number, number, number][];
} {
  const { root, launchDir, length, nodes, clearance, rootStiff, field, skull } = opts;
  const segLen = length / (nodes - 1);
  const flow = opts.flowBias ?? [0, 0, 0];
  const waveAmp = opts.waveAmp ?? 0;
  const wavePhase = opts.wavePhase ?? 0;
  const waveFreq = opts.waveFreq ?? 2.2;

  const px = new Float64Array(nodes);
  const py = new Float64Array(nodes);
  const pz = new Float64Array(nodes);
  const ox = new Float64Array(nodes);
  const oy = new Float64Array(nodes);
  const oz = new Float64Array(nodes);

  // Initialize arched chain springing out along launchDir then curving gracefully down
  px[0] = root[0]; py[0] = root[1]; pz[0] = root[2];
  let dx = launchDir[0], dy = launchDir[1], dz = launchDir[2];
  for (let i = 1; i < nodes; i++) {
    const t = i / (nodes - 1);
    const gravMix = smoothstep(0.05, 0.55, t);
    let gx = dx * (1 - gravMix * 0.72) + flow[0] * 0.35;
    let gy = dy * (1 - gravMix * 0.72) - gravMix * 1.15;
    let gz = dz * (1 - gravMix * 0.72) + flow[2] * 0.35;
    const gl = Math.hypot(gx, gy, gz) || 1;
    gx /= gl; gy /= gl; gz /= gl;
    px[i] = px[i - 1] + gx * segLen;
    py[i] = py[i - 1] + gy * segLen;
    pz[i] = pz[i - 1] + gz * segLen;
    dx = gx; dy = gy; dz = gz;
  }
  ox.set(px); oy.set(py); oz.set(pz);

  const sBuf = [0, 0, 0, 0];
  const fBuf = [0, 0, 0, 0];
  const steps = 42;
  const dt = 0.016;
  const dt2 = dt * dt;
  const damp = 0.86;

  // Lateral wave axis perpendicular to launchDir and Y
  let wx = -launchDir[2], wz = launchDir[0];
  const wl = Math.hypot(wx, wz) || 1;
  wx /= wl; wz /= wl;

  for (let step = 0; step < steps; step++) {
    // 1. Predict under gravity + gentle root arch + lateral flow bias
    for (let i = 1; i < nodes; i++) {
      const t = i / (nodes - 1);
      const vx = (px[i] - ox[i]) * damp;
      const vy = (py[i] - oy[i]) * damp;
      const vz = (pz[i] - oz[i]) * damp;
      ox[i] = px[i]; oy[i] = py[i]; oz[i] = pz[i];

      const rootLift = Math.max(0, 1 - t / 0.28) * rootStiff * 14.0;
      const wave = waveAmp > 0 ? Math.sin(t * Math.PI * waveFreq + wavePhase) * waveAmp * 45.0 : 0;
      const ax = launchDir[0] * rootLift + flow[0] * 4.5 + wx * wave;
      const ay = -9.8 + launchDir[1] * rootLift;
      const az = launchDir[2] * rootLift + flow[2] * 4.5 + wz * wave;

      px[i] += vx + ax * dt2;
      py[i] += vy + ay * dt2;
      pz[i] += vz + az * dt2;
    }

    // 2. Enforce inextensible segment lengths (3 Gauss-Seidel passes) + subtle bend smoothing
    for (let iter = 0; iter < 3; iter++) {
      for (let i = 0; i < nodes - 1; i++) {
        const ddx = px[i + 1] - px[i];
        const ddy = py[i + 1] - py[i];
        const ddz = pz[i + 1] - pz[i];
        const dist = Math.hypot(ddx, ddy, ddz) || 1e-6;
        const diff = (dist - segLen) / dist;
        if (i === 0) {
          px[1] -= ddx * diff;
          py[1] -= ddy * diff;
          pz[1] -= ddz * diff;
        } else {
          const half = 0.5 * diff;
          px[i] += ddx * half; py[i] += ddy * half; pz[i] += ddz * half;
          px[i + 1] -= ddx * half; py[i + 1] -= ddy * half; pz[i + 1] -= ddz * half;
        }
      }
      // Subtle bending resistance so locks curve gracefully rather than kinking over sharp armor rims
      for (let i = 1; i < nodes - 1; i++) {
        const t = i / (nodes - 1);
        const kBend = 0.08 + 0.16 * Math.max(0, 1 - t * 2.5) * rootStiff;
        const mx = 0.5 * (px[i - 1] + px[i + 1]);
        const my = 0.5 * (py[i - 1] + py[i + 1]);
        const mz = 0.5 * (pz[i - 1] + pz[i + 1]);
        px[i] += (mx - px[i]) * kBend;
        py[i] += (my - py[i]) * kBend;
        pz[i] += (mz - pz[i]) * kBend;
      }
    }

    // 3. Collide every strand node cleanly against stacked BodyField (body + clothes + armor + cloak)
    for (let i = 1; i < nodes; i++) {
      const t = i / (nodes - 1);
      const localClear = clearance * (0.75 + 0.45 * t);
      if (field.sample(px[i], py[i], pz[i], sBuf)) {
        field.sample(px[i], py[i], pz[i], fBuf, field.F);
        const comp = sBuf[0] - fBuf[0];
        if (comp < localClear) {
          const push = localClear - comp;
          px[i] += sBuf[1] * push;
          py[i] += sBuf[2] * push;
          pz[i] += sBuf[3] * push;
        }
      }
      // Keep locks outside skull surface near head level
      if (py[i] > skull.jawY - 0.02) {
        const sdx = px[i] - skull.cx, sdy = py[i] - skull.cy, sdz = pz[i] - skull.cz;
        const sr = Math.hypot(sdx, sdy, sdz) || 1e-6;
        const az = Math.atan2(sdx, sdz);
        const el = Math.asin(clamp(sdy / sr, -1, 1));
        const minR = skull.radiusAt(az, el) + localClear * 0.9;
        if (sr < minR) {
          const sc = minR / sr;
          px[i] = skull.cx + sdx * sc;
          py[i] = skull.cy + sdy * sc;
          pz[i] = skull.cz + sdz * sc;
        }
      }
    }
  }

  // Final outward normals from BodyField gradient (or radial from spine/skull center)
  const pts: [number, number, number][] = [];
  const outNormals: [number, number, number][] = [];
  for (let i = 0; i < nodes; i++) {
    pts.push([px[i], py[i], pz[i]]);
    if (field.sample(px[i], py[i], pz[i], sBuf) && Math.hypot(sBuf[1], sBuf[2], sBuf[3]) > 0.2) {
      outNormals.push([sBuf[1], sBuf[2], sBuf[3]]);
    } else {
      const rx = px[i] - skull.cx;
      const ry = Math.max(0, (py[i] - skull.cy) * 0.35);
      const rz = pz[i] - skull.cz;
      const rl = Math.hypot(rx, ry, rz) || 1;
      outNormals.push([rx / rl, ry / rl, rz / rl]);
    }
  }
  return { pts, outNormals };
}

// ── 4. Sculpted MPFB Eyebrows (Exact HM08 Brow-Ridge Anchors) ────────────────

const BROW_LEFT_VERTS = [6983, 6980, 6996, 7004, 11868, 10411] as const;
const BROW_RIGHT_VERTS = [208, 205, 222, 231, 5260, 3743] as const;

export function buildMpfbEyebrows(
  morph: MorphEvaluation,
  params: HumanParams,
  quality: HumanQuality,
): HairMeshData {
  const P = morph.skinPositions;
  const N = morph.skinNormals;
  const builder = new HairGeomBuilder();
  const gender = clamp01(params['body.gender']);
  const headScale = morph.heightM / 1.76;
  const sides = quality === 'low' ? 4 : quality === 'high' ? 8 : 6;

  // Masculine brows are slightly fuller & straighter; feminine brows sleeker & subtly more arched
  const baseWidth = (0.0029 + gender * 0.0014) * headScale;
  const baseThick = (0.0014 + gender * 0.0005) * headScale;
  const archLift = (1 - gender) * 0.0014 * headScale;

  for (const chain of [BROW_LEFT_VERTS, BROW_RIGHT_VERTS]) {
    const rawPts: [number, number, number][] = [];
    const rawNrm: [number, number, number][] = [];
    for (let i = 0; i < chain.length; i++) {
      const v = chain[i];
      const t = i / (chain.length - 1);
      const nx = N[v * 3], ny = N[v * 3 + 1], nz = N[v * 3 + 2];
      // Embed inner edge gently into skin while proud outer ridge sits +1.5mm outside
      const lift = 0.0012 * headScale;
      const arch = Math.sin(t * Math.PI) * archLift;
      rawPts.push([
        P[v * 3] + nx * lift,
        P[v * 3 + 1] + ny * lift + arch,
        P[v * 3 + 2] + nz * lift,
      ]);
      rawNrm.push([nx, ny, nz]);
    }

    // Subdivide brow polyline once with smooth midpoint interpolation for silky arch curve
    const pts: [number, number, number][] = [];
    const nrms: [number, number, number][] = [];
    const steps = quality === 'low' ? 7 : 11;
    for (let k = 0; k < steps; k++) {
      const u = (k / (steps - 1)) * (rawPts.length - 1);
      const i0 = Math.min(rawPts.length - 2, Math.floor(u));
      const f = u - i0;
      const a = rawPts[i0], b = rawPts[i0 + 1];
      const na = rawNrm[i0], nb = rawNrm[i0 + 1];
      pts.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f]);
      const nx = na[0] + (nb[0] - na[0]) * f;
      const ny = na[1] + (nb[1] - na[1]) * f;
      const nz = na[2] + (nb[2] - na[2]) * f;
      const nl = Math.hypot(nx, ny, nz) || 1;
      nrms.push([nx / nl, ny / nl, nz / nl]);
    }

    builder.addSculptedLock({
      pts,
      outNormals: nrms,
      width: (t) => baseWidth * (0.55 + 0.65 * Math.sin(Math.pow(t, 0.72) * Math.PI)) * (1 - 0.52 * t * t),
      thickness: (t) => baseThick * (0.65 + 0.55 * Math.sin(t * Math.PI)),
      sides,
      toneShift: 0.92,
    });
  }

  return builder.finish('hair.eyebrows', 'brow');
}

// ── 5. Sculpted MPFB Facial Hair (Stubble / Moustache / Beard) ───────────────

export function buildMpfbFacialHair(
  morph: MorphEvaluation,
  params: HumanParams,
  skull: SkullSampler,
  quality: HumanQuality,
): HairMeshData | null {
  const style = params['style.facialHair'];
  if (style === 'none') return null;

  const mesh = loadMpfbMesh();
  const P = morph.skinPositions;
  const N = morph.skinNormals;
  const builder = new HairGeomBuilder();
  const sides = quality === 'low' ? 4 : quality === 'high' ? 8 : 6;
  const headH = skull.headH;

  // Exact scanned face anchors (adapt automatically to jawWidth, chin, nose, mouthWidth, headSize)
  const anchors = measureFaceAnchors(P, morph);
  const chinY = anchors.jawY;
  const chinZ = P[5162 * 3 + 2];
  const lipY = anchors.upperLipY;
  const lipZ = anchors.mouthZ;
  const mouthY = anchors.mouthSlitY;
  // Strictly stay below the nose base (subnasale) so moustache never creeps onto the nostrils
  const noseBaseY = Math.min(anchors.noseTipY - 0.010, anchors.upperLipY + headH * 0.036);

  // Helper: extract close-conforming jaw/chin under-shell strictly on lower mandible (no harsh upper-cheek mask!)
  const addJawSurfaceShell = (loftMm: number, shade: number, includeCheeks: boolean) => {
    const vMap = new Map<number, number>();
    const inZone = (v: number): boolean => {
      if (mesh.regions[v] !== 1) return false;
      const x = P[v * 3], y = P[v * 3 + 1], z = P[v * 3 + 2];
      const nz = N[v * 3 + 2];
      const ax = Math.abs(x);
      if (y < chinY - headH * 0.12 || y > noseBaseY - 0.002) return false;
      if (z < skull.cz + skull.headD * 0.04) return false;
      // Exclude mouth slit & lips cleanly
      if (ax < anchors.mouthHalfW * 1.15 && y > anchors.lowerLipY - 0.006 && y < anchors.upperLipY + 0.003 && nz > 0.30) {
        return false;
      }
      // Upper lip moustache strip strictly below noseBaseY
      if (ax < anchors.mouthHalfW * 1.12 && y >= anchors.upperLipY + 0.002 && y <= noseBaseY - 0.003 && z > lipZ - headH * 0.14) {
        return true;
      }
      // Lower chin & tight jawline only (upper cheek fade belongs in canonical UV face layer!)
      const jawLineTop = anchors.lowerLipY - 0.006 + smoothstep(anchors.mouthHalfW * 0.95, skull.headW * 0.85, ax) * headH * (includeCheeks ? 0.12 : 0.08);
      return y <= jawLineTop && z > skull.cz + skull.headD * 0.16;
    };

    const getV = (v: number): number => {
      const existing = vMap.get(v);
      if (existing !== undefined) return existing;
      const loft = loftMm * 0.001;
      const id = builder.pushVert(
        P[v * 3] + N[v * 3] * loft,
        P[v * 3 + 1] + N[v * 3 + 1] * loft,
        P[v * 3 + 2] + N[v * 3 + 2] * loft,
        0.5 + P[v * 3] * 4,
        (P[v * 3 + 1] - chinY) * 6,
        shade, shade, shade,
        0,
      );
      vMap.set(v, id);
      return id;
    };

    for (let t = 0; t < mesh.skinTri.length; t += 3) {
      const a = mesh.skinTri[t], b = mesh.skinTri[t + 1], c = mesh.skinTri[t + 2];
      if (inZone(a) && inZone(b) && inZone(c)) {
        builder.pushTri(getV(a), getV(b), getV(c));
      }
    }
  };

  // Helper: paired sculpted moustache locks conforming tightly to the morphed upper lip & mouth corners
  const addMoustacheLocks = (fullness: number) => {
    const spanX = skull.headW * 0.44;
    const steps = quality === 'low' ? 6 : 9;
    // Pre-collect strictly forward-facing outer upper-lip vertices (skipping inner mouth/nostril cavities)
    const lipVerts: number[] = [];
    for (let v = 0; v < mesh.regions.length; v++) {
      if (mesh.regions[v] !== 1) continue;
      const y = P[v * 3 + 1], z = P[v * 3 + 2], nz = N[v * 3 + 2];
      if (nz > 0.42 && y >= mouthY - headH * 0.08 && y <= noseBaseY + headH * 0.04 && z > lipZ - headH * 0.18) {
        lipVerts.push(v);
      }
    }
    const snapFace = (tx: number, ty: number, loft: number): { p: [number, number, number]; n: [number, number, number] } => {
      let best = -1, bestScore = Infinity;
      for (const v of lipVerts) {
        const dx = P[v * 3] - tx, dy = P[v * 3 + 1] - ty;
        // Prefer nearest (x, y) AND outermost forward Z so lip folds never pull points inward
        const score = Math.hypot(dx, dy) - P[v * 3 + 2] * 0.35;
        if (score < bestScore) { bestScore = score; best = v; }
      }
      if (best < 0) return { p: [tx, ty, lipZ + loft], n: [0, 0, 1] };
      const nx = N[best * 3], ny = N[best * 3 + 1], nz = N[best * 3 + 2];
      return {
        p: [P[best * 3] + nx * loft, P[best * 3 + 1] + ny * loft, P[best * 3 + 2] + nz * loft],
        n: [nx, ny, nz],
      };
    };

    for (const side of [1, -1] as const) {
      for (const layer of [0, 1]) {
        const pts: [number, number, number][] = [];
        const nrms: [number, number, number][] = [];
        for (let i = 0; i < steps; i++) {
          const t = i / (steps - 1);
          const tx = side * (0.002 + t * Math.min(spanX, anchors.mouthHalfW * 1.25));
          // Strictly between upperLipY and noseBaseY - 4mm so moustache never touches nostrils
          const maxMustY = noseBaseY - 0.004;
          const baseMustY = Math.min(maxMustY, lipY + 0.004);
          const ty = baseMustY - layer * 0.0025 - t * t * headH * 0.055;
          const hit = snapFace(tx, ty, 0.0038 + layer * 0.0014);
          pts.push(hit.p);
          nrms.push(hit.n);
        }
        builder.addSculptedLock({
          pts,
          outNormals: nrms,
          width: (t) => headH * (0.016 + fullness * 0.007) * (0.78 + 0.28 * Math.sin(t * Math.PI)) * (1 - 0.55 * t * t),
          thickness: (t) => headH * (0.009 + fullness * 0.004) * (0.85 - 0.45 * t),
          sides,
          toneShift: layer === 0 ? 1.02 : 0.92,
        });
      }
    }
  };

  if (style === 'stubble') {
    addJawSurfaceShell(0.85, 0.88, false);
    return builder.finish('hair.stubble', 'facialHair');
  }

  if (style === 'moustache') {
    addMoustacheLocks(0.55);
    return builder.finish('hair.moustache', 'facialHair');
  }

  // Full sculpted RPG 'beard' hugging the morphed mandible & chin cleanly with a cohesive trimmed silhouette
  addJawSurfaceShell(3.2, 0.90, true);
  addMoustacheLocks(0.78);

  // Collect actual jaw/chin vertices so every beard lock roots flush on the face with zero scoop gap
  const jawVerts: number[] = [];
  for (let v = 0; v < mesh.regions.length; v++) {
    if (mesh.regions[v] !== 1) continue;
    const y = P[v * 3 + 1], z = P[v * 3 + 2];
    if (y >= chinY - headH * 0.08 && y <= mouthY + headH * 0.14 && z > skull.cz + skull.headD * 0.05) {
      jawVerts.push(v);
    }
  }
  const snapJaw = (tx: number, ty: number, loft: number): { p: [number, number, number]; n: [number, number, number] } => {
    let best = -1, bestD = Infinity;
    for (const v of jawVerts) {
      const dx = P[v * 3] - tx, dy = P[v * 3 + 1] - ty;
      const d = dx * dx + dy * dy;
      if (d < bestD) { bestD = d; best = v; }
    }
    if (best < 0) return { p: [tx, ty, chinZ], n: [0, -0.2, 0.98] };
    const nx = N[best * 3], ny = N[best * 3 + 1], nz = N[best * 3 + 2];
    return {
      p: [P[best * 3] + nx * loft, P[best * 3 + 1] + ny * loft, P[best * 3 + 2] + nz * loft],
      n: [nx, ny, nz],
    };
  };

  const rng = makeRng(407);
  // Dense, overlapping full beard locks with rounded chin-cupping taper (no jagged icicle gaps!)
  const nBeardLocks = quality === 'low' ? 19 : quality === 'high' ? 33 : 27;
  const lockSteps = quality === 'low' ? 6 : 8;
  const beardDrop = headH * (0.125 + params['style.hairVolume'] * 0.085);

  for (let i = 0; i < nBeardLocks; i++) {
    const f = (i / (nBeardLocks - 1)) * 2 - 1; // -1 (R jaw) .. 0 (chin) .. +1 (L jaw)
    const af = Math.abs(f);
    const tx = Math.sin(f * Math.PI * 0.46) * skull.headW * 0.84;
    const ty = chinY + headH * (0.042 + af * af * 0.20);
    const rootHit = snapJaw(tx, ty, 0.0035);
    // Smooth parabolic full-beard contour (fullest at chin center, neatly tapered along jaw)
    const contour = Math.pow(Math.max(0.15, 1.0 - af * af * 0.72), 0.75);
    const len = beardDrop * contour * (0.96 + rng() * 0.08);

    const pts: [number, number, number][] = [];
    const nrms: [number, number, number][] = [];
    for (let k = 0; k < lockSteps; k++) {
      const t = k / (lockSteps - 1);
      // Hug the chin downward & curve gently inward under the mandible so no throat gap shows
      const x = rootHit.p[0] * (1 - 0.34 * t * t);
      const y = rootHit.p[1] - t * len;
      const z = rootHit.p[2] + Math.sin(t * Math.PI * 0.65) * 0.0045 * (1 - af * 0.45) - t * t * headH * 0.082;
      pts.push([x, y, z]);
      nrms.push(rootHit.n);
    }
    builder.addSculptedLock({
      pts,
      outNormals: nrms,
      // Broad overlapping locks that stay cohesive through 80% of length and round cleanly at the tip
      width: (t) => headH * (0.082 - af * 0.018) * (1 - 0.46 * Math.pow(t, 2.2)),
      thickness: (t) => headH * (0.036 - af * 0.008) * (1 - 0.48 * Math.pow(t, 2.0)),
      sides,
      toneShift: 0.91 + rng() * 0.10,
    });
  }

  // Secondary inner under-chin fill tier so front & 3/4 views never show dark gaps under the chin
  const nUnder = quality === 'low' ? 9 : 13;
  for (let i = 0; i < nUnder; i++) {
    const f = (i / (nUnder - 1)) * 2 - 1;
    const af = Math.abs(f);
    const tx = Math.sin(f * Math.PI * 0.36) * skull.headW * 0.64;
    const ty = chinY + headH * (0.018 + af * af * 0.12);
    const rootHit = snapJaw(tx, ty, 0.0015);
    const len = beardDrop * 0.88 * Math.pow(Math.max(0.2, 1.0 - af * af * 0.65), 0.75);
    const pts: [number, number, number][] = [];
    const nrms: [number, number, number][] = [];
    for (let k = 0; k < 6; k++) {
      const t = k / 5;
      pts.push([
        rootHit.p[0] * (1 - 0.38 * t * t),
        rootHit.p[1] - t * len,
        rootHit.p[2] - 0.004 - t * t * headH * 0.095,
      ]);
      nrms.push(rootHit.n);
    }
    builder.addSculptedLock({
      pts,
      outNormals: nrms,
      width: (t) => headH * 0.088 * (1 - 0.42 * Math.pow(t, 2.0)),
      thickness: (t) => headH * 0.034 * (1 - 0.45 * Math.pow(t, 1.8)),
      sides,
      toneShift: 0.84,
    });
  }

  return builder.finish('hair.beard', 'facialHair');
}

// ── 6. Parametric Sculpted Hairstyles + 1D Draped Long/Ponytail Styles ───────

function anatomicalHairline(az: number, napeDrop = 0.0): number {
  // az = 0 (forehead center), +-pi/2 (ears/temples), +-pi (back occiput/nape)
  const a = Math.abs(az);
  if (a < 0.74) {
    // Natural forehead hairline with gentle temple framing
    const t = a / 0.74;
    return 0.40 - 0.03 * Math.cos(t * Math.PI * 2) - 0.14 * t * t;
  }
  if (a < 1.10) {
    // Sideburn tab dipping gently in front of the ear
    const t = (a - 0.74) / 0.36;
    return 0.23 - 0.26 * Math.sin(t * Math.PI * 0.85);
  }
  if (a < 1.72) {
    // Snug arch right over the ear helix, then dropping swiftly behind the ear
    const t = (a - 1.10) / 0.62;
    const earArch = Math.sin(t * Math.PI) * 0.22;
    return 0.02 - 0.44 * t + earArch;
  }
  // True anatomical nape reaching the lower occiput right above the neck
  const t = (a - 1.72) / (Math.PI - 1.72);
  return -0.42 - (0.24 + napeDrop) * smoothstep(0, 1, t);
}

/** Smoothly resample a 3D polyline & normal array to `outCount` evenly spaced stations via Catmull-Rom. */
function resamplePolyline(
  pts: readonly [number, number, number][],
  nrms: readonly [number, number, number][],
  outCount: number,
): { pts: [number, number, number][]; nrms: [number, number, number][] } {
  const n = pts.length;
  if (n < 2 || outCount <= 2) return { pts: pts.map((p) => [...p] as [number, number, number]), nrms: nrms.map((v) => [...v] as [number, number, number]) };
  const outP: [number, number, number][] = [];
  const outN: [number, number, number][] = [];
  for (let i = 0; i < outCount; i++) {
    const u = (i / (outCount - 1)) * (n - 1);
    const i1 = Math.min(n - 2, Math.floor(u));
    const t = u - i1;
    const i0 = Math.max(0, i1 - 1);
    const i2 = Math.min(n - 1, i1 + 1);
    const i3 = Math.min(n - 1, i1 + 2);
    const t2 = t * t, t3 = t2 * t;
    const p0 = pts[i0], p1 = pts[i1], p2 = pts[i2], p3 = pts[i3];
    const cr = (a: number, b: number, c: number, d: number) =>
      0.5 * ((2 * b) + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
    outP.push([cr(p0[0], p1[0], p2[0], p3[0]), cr(p0[1], p1[1], p2[1], p3[1]), cr(p0[2], p1[2], p2[2], p3[2])]);
    const na = nrms[i1], nb = nrms[i2];
    const nx = na[0] + (nb[0] - na[0]) * t;
    const ny = na[1] + (nb[1] - na[1]) * t;
    const nz = na[2] + (nb[2] - na[2]) * t;
    const nl = Math.hypot(nx, ny, nz) || 1;
    outN.push([nx / nl, ny / nl, nz / nl]);
  }
  return { pts: outP, nrms: outN };
}

/**
 * Sweep an interwoven 3-strand figure-eight sculpted braid along a 1D-draped centerline,
 * complete with accent hair-tie cuff and feathered tassel tail.
 */
function addSculptedBraid(
  hairB: HairGeomBuilder,
  tieB: HairGeomBuilder,
  opts: {
    centerPts: readonly [number, number, number][];
    centerNrms: readonly [number, number, number][];
    baseRadius: number;
    plaitCycles: number;
    samples: number;
    sides: number;
    blendAt: (t: number, y: number) => number;
    rng: () => number;
  },
): void {
  const { pts, nrms } = resamplePolyline(opts.centerPts, opts.centerNrms, opts.samples);
  const n = pts.length;
  const tieIdx = Math.max(2, Math.floor((n - 1) * 0.85));

  // Build local (T, N, B) frame at every station
  const frames: Array<{ t: [number, number, number]; n: [number, number, number]; b: [number, number, number] }> = [];
  for (let i = 0; i < n; i++) {
    const pPrev = pts[Math.max(0, i - 1)];
    const pNext = pts[Math.min(n - 1, i + 1)];
    let tx = pNext[0] - pPrev[0], ty = pNext[1] - pPrev[1], tz = pNext[2] - pPrev[2];
    const tl = Math.hypot(tx, ty, tz) || 1;
    tx /= tl; ty /= tl; tz /= tl;
    const [onx, ony, onz] = nrms[i];
    const dot = onx * tx + ony * ty + onz * tz;
    let nx = onx - dot * tx, ny = ony - dot * ty, nz = onz - dot * tz;
    const nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl; ny /= nl; nz /= nl;
    let bx = ty * nz - tz * ny, by = tz * nx - tx * nz, bz = tx * ny - ty * nx;
    const bl = Math.hypot(bx, by, bz) || 1;
    bx /= bl; by /= bl; bz /= bl;
    frames.push({ t: [tx, ty, tz], n: [nx, ny, nz], b: [bx, by, bz] });
  }

  // 3 interwoven Lissajous figure-eight plait strands from root (0) to tie (tieIdx)
  const strandTones = [0.90, 1.00, 1.06];
  for (let s = 0; s < 3; s++) {
    const sPts: [number, number, number][] = [];
    const sNrm: [number, number, number][] = [];
    for (let i = 0; i <= tieIdx; i++) {
      const f = i / tieIdx;
      const phase = f * opts.plaitCycles * TAU + (s * TAU) / 3;
      const rBraid = opts.baseRadius * (1.0 - 0.34 * f);
      const offB = Math.sin(phase) * rBraid * 0.82;
      const offN = Math.cos(2 * phase) * rBraid * 0.38;
      const p = pts[i];
      const fr = frames[i];
      sPts.push([
        p[0] + fr.b[0] * offB + fr.n[0] * offN,
        p[1] + fr.b[1] * offB + fr.n[1] * offN,
        p[2] + fr.b[2] * offB + fr.n[2] * offN,
      ]);
      sNrm.push(fr.n);
    }
    hairB.addSculptedLock({
      pts: sPts,
      outNormals: sNrm,
      width: (t) => opts.baseRadius * (0.76 - 0.24 * t),
      thickness: (t) => opts.baseRadius * (0.64 - 0.22 * t),
      sides: opts.sides,
      toneShift: strandTones[s],
      blendAt: (t, y) => opts.blendAt(t * 0.85, y),
    });
  }

  // Accent hair-tie cuff wrapping around the braid pinch at tieIdx
  const tieP = pts[tieIdx];
  const tieFr = frames[tieIdx];
  const cuffR = opts.baseRadius * 0.72;
  const cuffPts: [number, number, number][] = [];
  const cuffNrm: [number, number, number][] = [];
  const cuffSegs = 12;
  for (let i = 0; i <= cuffSegs; i++) {
    const a = (i / cuffSegs) * TAU;
    const ca = Math.cos(a), sa = Math.sin(a);
    const ox = tieFr.b[0] * ca + tieFr.n[0] * sa;
    const oy = tieFr.b[1] * ca + tieFr.n[1] * sa;
    const oz = tieFr.b[2] * ca + tieFr.n[2] * sa;
    cuffPts.push([tieP[0] + ox * cuffR, tieP[1] + oy * cuffR, tieP[2] + oz * cuffR]);
    cuffNrm.push([ox, oy, oz]);
  }
  tieB.addSculptedLock({
    pts: cuffPts,
    outNormals: cuffNrm,
    width: () => opts.baseRadius * 0.34,
    thickness: () => opts.baseRadius * 0.26,
    sides: 6,
    toneShift: 1.0,
    blendAt: (_t, y) => opts.blendAt(0.85, y),
  });

  // Feathered tassel locks fanning out cleanly below the tie cuff
  const tasselCount = 5;
  for (let k = 0; k < tasselCount; k++) {
    const a = (k / tasselCount) * TAU + opts.rng() * 0.5;
    const tPts: [number, number, number][] = [];
    const tNrm: [number, number, number][] = [];
    for (let i = tieIdx; i < n; i++) {
      const f = (i - tieIdx) / Math.max(1, n - 1 - tieIdx);
      const fr = frames[i];
      const fan = opts.baseRadius * (0.28 + 0.42 * Math.sin(f * Math.PI * 0.85));
      const ca = Math.cos(a), sa = Math.sin(a);
      tPts.push([
        pts[i][0] + (fr.b[0] * ca + fr.n[0] * sa) * fan,
        pts[i][1] + (fr.b[1] * ca + fr.n[1] * sa) * fan,
        pts[i][2] + (fr.b[2] * ca + fr.n[2] * sa) * fan,
      ]);
      tNrm.push(fr.n);
    }
    hairB.addSculptedLock({
      pts: tPts,
      outNormals: tNrm,
      width: (t) => opts.baseRadius * 0.48 * (1 - 0.82 * t * t),
      thickness: (t) => opts.baseRadius * 0.32 * (1 - 0.78 * t * t),
      sides: Math.max(4, opts.sides - 2),
      toneShift: 0.92 + opts.rng() * 0.14,
      blendAt: (t, y) => opts.blendAt(0.85 + 0.15 * t, y),
    });
  }
}

/** Add layered sculpted forehead bangs (`wispy` | `curtain` | `full`) over any non-bald hairstyle. */
function addSculptedBangs(
  b: HairGeomBuilder,
  skull: SkullSampler,
  opts: {
    bangs: 'wispy' | 'curtain' | 'full';
    partAz: number;
    volume: number;
    sides: number;
    densityScale: number;
    rng: () => number;
  },
): void {
  const { bangs, partAz, volume, sides, densityScale, rng } = opts;
  const headH = skull.headH;
  // Target brow-ridge elevation so bangs frame the brow cleanly without ever poking into the eyes
  const browEl = 0.085;
  const steps = 7;

  if (bangs === 'wispy') {
    const count = Math.max(5, Math.round(8 * densityScale));
    for (let i = 0; i < count; i++) {
      const f = (i / (count - 1)) * 2 - 1; // -1..1 across forehead
      const az = partAz + f * 0.62;
      const sideSign = az >= partAz ? 1 : -1;
      const pts: [number, number, number][] = [];
      const nrms: [number, number, number][] = [];
      const endEl = browEl + 0.02 + Math.abs(f) * 0.04 + (rng() - 0.5) * 0.04;
      for (let k = 0; k < steps; k++) {
        const t = k / (steps - 1);
        const curAz = az + sideSign * t * 0.18;
        const curEl = 0.82 + (endEl - 0.82) * Math.pow(t, 1.05);
        const loft = 0.006 + volume * 0.008 + Math.sin(t * Math.PI) * (0.007 + volume * 0.006);
        const { p, n } = skull.surface(curAz, curEl, loft);
        pts.push(p);
        nrms.push(n);
      }
      b.addSculptedLock({
        pts,
        outNormals: nrms,
        width: (t) => headH * 0.042 * (0.72 + 0.35 * Math.sin(t * Math.PI * 0.8)) * (1 - 0.86 * t * t),
        thickness: (t) => headH * 0.018 * (0.9 - 0.72 * t * t),
        sides,
        toneShift: 0.94 + rng() * 0.14,
      });
    }
  } else if (bangs === 'curtain') {
    const perSide = Math.max(4, Math.round(6 * densityScale));
    for (const side of [1, -1] as const) {
      for (let i = 0; i < perSide; i++) {
        const f = i / (perSide - 1); // 0 = near part, 1 = outer temple
        const startAz = partAz + side * (0.07 + f * 0.42);
        const pts: [number, number, number][] = [];
        const nrms: [number, number, number][] = [];
        // Inner curtain locks skim the brow and swoop outward to the cheekbone!
        const endEl = -0.10 - f * 0.14 + (rng() - 0.5) * 0.03;
        for (let k = 0; k < steps; k++) {
          const t = k / (steps - 1);
          const sweep = side * (0.34 + 0.12 * (1 - f)) * Math.pow(t, 1.15);
          const curAz = startAz + sweep;
          const curEl = 0.92 + (endEl - 0.92) * Math.pow(t, 1.08);
          const loft = 0.008 + volume * 0.010 + Math.sin(t * Math.PI * 0.88) * (0.010 + volume * 0.008);
          const { p, n } = skull.surface(curAz, curEl, loft);
          pts.push(p);
          nrms.push(n);
        }
        b.addSculptedLock({
          pts,
          outNormals: nrms,
          width: (t) => headH * 0.056 * (0.7 + 0.4 * Math.sin(t * Math.PI * 0.85)) * (1 - 0.82 * t * t),
          thickness: (t) => headH * 0.024 * (0.92 - 0.68 * t * t),
          sides,
          toneShift: 0.92 + rng() * 0.16,
        });
      }
    }
  } else {
    // 'full' sculpted arched forehead fringe spanning temple to temple just above the brows
    const count = Math.max(10, Math.round(15 * densityScale));
    for (let i = 0; i < count; i++) {
      const f = (i / (count - 1)) * 2 - 1;
      const az = f * 0.72;
      const pts: [number, number, number][] = [];
      const nrms: [number, number, number][] = [];
      const endEl = browEl + 0.015 - Math.abs(f) * 0.06 + (rng() - 0.5) * 0.018;
      for (let k = 0; k < steps; k++) {
        const t = k / (steps - 1);
        const curAz = az + f * 0.06 * t;
        const curEl = 0.88 + (endEl - 0.88) * Math.pow(t, 1.02);
        const arch = Math.sin(t * Math.PI) * (0.009 + volume * 0.008);
        const loft = 0.007 + volume * 0.008 + arch;
        const { p, n } = skull.surface(curAz, curEl, loft);
        pts.push(p);
        nrms.push(n);
      }
      b.addSculptedLock({
        pts,
        outNormals: nrms,
        width: (t) => headH * 0.058 * (0.76 + 0.30 * Math.sin(t * Math.PI * 0.8)) * (1 - 0.70 * Math.pow(t, 2.2)),
        thickness: (t) => headH * 0.024 * (0.92 - 0.62 * t * t),
        sides,
        toneShift: 0.92 + rng() * 0.14,
      });
    }
  }
}

export function buildMpfbHair(
  morph: MorphEvaluation,
  params: HumanParams,
  quality: HumanQuality,
  field?: BodyField,
): MpfbHairBundle {
  const t0 = performance.now();
  const style = params['style.hairStyle'];
  const facialStyle = params['style.facialHair'];
  const partMode = params['style.hairPart'] ?? 'left';
  const bangsMode = params['style.hairBangs'] ?? 'none';
  const lenScale = clamp(params['style.hairLength'] ?? 1.0, 0.55, 1.40);
  const volume = clamp01(params['style.hairVolume'] ?? 0.5);
  const partAz = partMode === 'center' ? 0 : partMode === 'right' ? -0.22 : partMode === 'swept' ? 0 : 0.22;
  const sweptBack = partMode === 'swept';
  const skull = buildSkullSampler(morph);
  const parts: HairMeshData[] = [];
  let drapedStrands = 0;

  // Always include sculpted eyebrows (anchored to morphed brow ridge)
  parts.push(buildMpfbEyebrows(morph, params, quality));

  // Optional facial hair
  const facial = buildMpfbFacialHair(morph, params, skull, quality);
  if (facial) parts.push(facial);

  const lockSides = quality === 'low' ? 4 : quality === 'high' ? 8 : 6;
  const capAz = quality === 'low' ? 24 : quality === 'high' ? 44 : 34;
  const capEl = quality === 'low' ? 10 : quality === 'high' ? 18 : 14;
  const strandNodes = quality === 'low' ? 8 : quality === 'high' ? 15 : 11;
  const densityScale = quality === 'low' ? 0.68 : quality === 'high' ? 1.25 : 1.0;

  const headH = skull.headH;
  const volLift = 0.005 + volume * 0.015;
  const rng = makeRng(913);

  // Lazy BodyField only when draping long/ponytail styles on bare bodies (dressed builds pass their stacked BodyField!)
  const getField = (): BodyField => {
    if (field) return field;
    const mesh = loadMpfbMesh();
    return new BodyField(morph.skinPositions, mesh.skinTri, 0.020, 0.14);
  };

  // Smooth height-based skinning blend for draped lower locks:
  // 0 above nape -> smoothly blends to 0.78 on chest/shoulders/back below collarbone
  const napeY = skull.jawY + headH * 0.10;
  const shoulderY = (morph.landmarks.shoulderL[1] + morph.landmarks.shoulderR[1]) * 0.5;
  const drapedBlend = (t: number, y: number): number => {
    const hBlend = smoothstep(napeY + 0.02, shoulderY - 0.06, y);
    return clamp01(hBlend * smoothstep(0.18, 0.55, t) * 0.82);
  };

  if (style === 'buzz') {
    const b = new HairGeomBuilder();
    b.addScalpCap(skull, {
      loft: 0.0028 + volume * 0.003,
      nAz: capAz,
      nEl: capEl,
      hairlineEl: (az) => anatomicalHairline(az, 0.02),
    });
    parts.push(b.finish('hair.main', 'hair'));
  } else if (style === 'crop') {
    const b = new HairGeomBuilder();
    b.addScalpCap(skull, {
      loft: 0.006 + volLift * 0.45,
      nAz: capAz,
      nEl: capEl,
      hairlineEl: (az) => anatomicalHairline(az, 0.06),
      loftProfile: (az, f) => Math.sin(f * Math.PI) * (0.004 + volume * 0.006) * (0.65 + 0.35 * Math.cos(az)),
    });

    // Layered sculpted short locks across crown, temples, nape, and swept front fringe
    const tiers = [
      { el: 1.24, count: Math.round(14 * densityScale), len: headH * 0.34, w: headH * 0.072, th: headH * 0.034, loft: 0.008 + volLift * 0.45 },
      { el: 0.86, count: Math.round(18 * densityScale), len: headH * 0.32, w: headH * 0.068, th: headH * 0.030, loft: 0.006 + volLift * 0.38 },
      { el: 0.48, count: Math.round(18 * densityScale), len: headH * 0.28, w: headH * 0.058, th: headH * 0.026, loft: 0.004 + volLift * 0.25 },
      { el: 0.06, count: Math.round(18 * densityScale), len: headH * 0.24, w: headH * 0.052, th: headH * 0.022, loft: 0.003 + volLift * 0.16 },
      { el: -0.28, count: Math.round(14 * densityScale), len: headH * 0.18, w: headH * 0.048, th: headH * 0.018, loft: 0.002 },
    ];
    const steps = quality === 'low' ? 6 : 8;
    for (let ti = 0; ti < tiers.length; ti++) {
      const tier = tiers[ti];
      for (let i = 0; i < tier.count; i++) {
        const az = -Math.PI + ((i + (ti % 2) * 0.5 + (rng() - 0.5) * 0.22) / tier.count) * TAU;
        const hl = anatomicalHairline(az, 0.06);
        if (tier.el < hl + 0.04) continue;
        // Sweep front locks gently across forehead (right-to-left heroic crop); back/sides downward toward nape
        const isFront = Math.abs(az) < 1.05;
        const pts: [number, number, number][] = [];
        const nrms: [number, number, number][] = [];
        const lockLen = tier.len * (isFront ? 1.08 : 0.96) * (0.88 + rng() * 0.24);
        const sweepDir = partMode === 'right' ? -1 : 1;
        const sweepAz = isFront ? (sweptBack ? 0.08 * Math.sign(az || 1) : sweepDir * 0.36) + (rng() - 0.5) * 0.15 : (rng() - 0.5) * 0.14;

        for (let k = 0; k < steps; k++) {
          const t = k / (steps - 1);
          const curAz = az + sweepAz * t;
          const elDrop = (lockLen / Math.max(0.08, skull.headD)) * t;
          const curEl = clamp(tier.el - elDrop, hl - 0.16, 1.48);
          const arch = Math.sin(t * Math.PI) * (0.005 + volume * 0.008) * (isFront ? 1.15 : 0.72);
          const { p, n } = skull.surface(curAz, curEl, tier.loft + arch - t * 0.003);
          pts.push(p);
          nrms.push(n);
        }
        b.addSculptedLock({
          pts,
          outNormals: nrms,
          width: (t) => tier.w * (0.78 + 0.34 * Math.sin(t * Math.PI * 0.8)) * (1 - 0.82 * t * t),
          thickness: (t) => tier.th * (0.95 - 0.72 * t * t),
          sides: lockSides,
          toneShift: 0.90 + rng() * 0.18,
        });
      }
    }
    parts.push(b.finish('hair.main', 'hair'));
  } else if (style === 'bob') {
    const b = new HairGeomBuilder();
    b.addScalpCap(skull, {
      loft: 0.007 + volLift * 0.55,
      nAz: capAz,
      nEl: capEl,
      hairlineEl: (az) => anatomicalHairline(az, 0.14),
      loftProfile: (_az, f) => Math.sin(f * Math.PI) * (0.005 + volume * 0.008),
    });

    const nLocks = Math.round(34 * densityScale);
    const steps = quality === 'low' ? 8 : 11;
    const bobBottomY = skull.jawY + headH * (0.06 - (lenScale - 1.0) * 0.26);

    for (let layer = 0; layer < 2; layer++) {
      const count = layer === 0 ? nLocks : Math.round(nLocks * 0.72);
      for (let i = 0; i < count; i++) {
        const az = -Math.PI + ((i + layer * 0.5 + (rng() - 0.5) * 0.18) / count) * TAU;
        // Part open cleanly in front of the eyes while framing temples & cheekbones
        if (Math.abs(az - partAz) < 0.24) continue;
        const sideSign = az >= partAz ? 1 : -1;
        const rootEl = layer === 0 ? 1.18 + (rng() - 0.5) * 0.10 : 0.72 + (rng() - 0.5) * 0.10;
        const root = skull.surface(az, rootEl, 0.005 + volLift * (layer === 0 ? 0.65 : 0.32));

        const pts: [number, number, number][] = [];
        const nrms: [number, number, number][] = [];
        const endY = bobBottomY + (Math.abs(az) < 1.1 ? headH * 0.04 : -headH * 0.03) + (rng() - 0.5) * 0.012;
        const baseRad = skull.radiusAt(az, 0.05) + 0.010 + volLift * (layer === 0 ? 0.95 : 0.45);

        for (let k = 0; k < steps; k++) {
          const t = k / (steps - 1);
          // Smooth bell curve from crown -> flared cheek volume -> gentle inward chin curl at tips
          const flare = Math.sin(t * Math.PI * 0.85) * (0.010 + volume * 0.012) - Math.pow(Math.max(0, t - 0.72) / 0.28, 2) * 0.014;
          const sweepAz = az + sideSign * smoothstep(0, 0.4, t) * (Math.abs(az) < 1.1 ? 0.22 : 0.04);
          const y = root.p[1] + (endY - root.p[1]) * Math.pow(t, 1.12);
          const dirX = Math.sin(sweepAz), dirZ = Math.cos(sweepAz);
          const horizR = t < 0.22
            ? Math.hypot(root.p[0] - skull.cx, root.p[2] - skull.cz) * (1 - t / 0.22) + (baseRad + flare) * (t / 0.22)
            : baseRad + flare;
          const x = skull.cx + dirX * horizR;
          const z = skull.cz + dirZ * horizR;
          // Ensure lock never clips inside morphed face/skull
          const sdx = x - skull.cx, sdy = y - skull.cy, sdz = z - skull.cz;
          const sr = Math.hypot(sdx, sdy, sdz) || 1e-6;
          const sEl = Math.asin(clamp(sdy / sr, -1, 1));
          const minR = skull.radiusAt(sweepAz, sEl) + 0.006 + layer * 0.003;
          if (sr < minR && y > skull.jawY - 0.02) {
            const sc = minR / sr;
            pts.push([skull.cx + sdx * sc, skull.cy + sdy * sc, skull.cz + sdz * sc]);
          } else {
            pts.push([x, y, z]);
          }
          nrms.push([dirX, 0.15 * (1 - t), dirZ]);
        }

        b.addSculptedLock({
          pts,
          outNormals: nrms,
          width: (t) => headH * (layer === 0 ? 0.078 : 0.068) * (0.68 + 0.42 * Math.sin(t * Math.PI * 0.85)) * (1 - 0.78 * Math.pow(t, 2.2)),
          thickness: (t) => headH * (layer === 0 ? 0.036 : 0.030) * (0.95 - 0.65 * t * t),
          sides: lockSides,
          toneShift: (layer === 0 ? 0.96 : 0.86) + (rng() - 0.5) * 0.14,
        });
      }
    }
    parts.push(b.finish('hair.main', 'hair'));
  } else if (style === 'ponytail') {
    const b = new HairGeomBuilder();
    const tieB = new HairGeomBuilder();
    const activeField = getField();

    // Sleek pulled-back scalp cap reaching the full occipital nape
    b.addScalpCap(skull, {
      loft: 0.0055 + volLift * 0.35,
      nAz: capAz,
      nEl: capEl,
      hairlineEl: (az) => anatomicalHairline(az, 0.04),
    });

    // Pulled-back crown & upward-swept nape ribbons converging smoothly into the hair-tie
    const tieSurf = skull.surface(Math.PI, 0.26, 0.012 + volLift * 0.35);
    const tiePos = tieSurf.p;
    const nCrown = Math.round(18 * densityScale);
    for (let i = 0; i < nCrown; i++) {
      const az = -Math.PI + ((i + 0.5) / nCrown) * TAU;
      const hl = anatomicalHairline(az, 0.04);
      const isBack = Math.abs(az) > 1.75;
      const startEl = isBack ? hl + 0.06 : Math.max(hl + 0.08, 0.22);
      const midEl = isBack ? (startEl + 0.26) * 0.5 : 0.72;
      const start = skull.surface(az, startEl, 0.004 + volLift * 0.22);
      const midAz = az + ((az >= 0 ? Math.PI : -Math.PI) - az) * 0.52;
      const mid = skull.surface(midAz, midEl, 0.008 + volLift * 0.38);
      b.addSculptedLock({
        pts: [start.p, mid.p, tiePos],
        outNormals: [start.n, mid.n, tieSurf.n],
        width: (t) => headH * 0.068 * (1 - 0.45 * t),
        thickness: (t) => headH * 0.022 * (0.85 + 0.2 * Math.sin(t * Math.PI)),
        sides: lockSides,
        toneShift: 0.92 + rng() * 0.14,
      });
    }

    // Soft curved temple wisps sweeping gently along the cheekbone & ear
    for (const side of [1, -1] as const) {
      const w0 = skull.surface(side * 0.78, 0.28, 0.004);
      const w1 = skull.surface(side * 0.92, 0.05, 0.009);
      const w2 = skull.surface(side * 1.02, -0.18, 0.012);
      const w3: [number, number, number] = [w2.p[0] * 0.96, w2.p[1] - headH * 0.10, w2.p[2] - 0.006];
      b.addSculptedLock({
        pts: [w0.p, w1.p, w2.p, w3],
        outNormals: [w0.n, w1.n, w2.n, [side * 0.85, -0.1, 0.5]],
        width: (t) => headH * 0.032 * (0.8 + 0.3 * Math.sin(t * Math.PI)) * (1 - 0.85 * t * t),
        thickness: (t) => headH * 0.014 * (1 - 0.75 * t),
        sides: lockSides,
        toneShift: 0.98,
      });
    }

    // Sculpted hair-tie ring around the ponytail root
    const tieRingSegs = quality === 'low' ? 12 : 20;
    const tieR = headH * (0.072 + volume * 0.024);
    const tiePts: [number, number, number][] = [];
    const tieNrm: [number, number, number][] = [];
    for (let i = 0; i <= tieRingSegs; i++) {
      const ang = (i / tieRingSegs) * TAU;
      tiePts.push([
        tiePos[0] + Math.cos(ang) * tieR,
        tiePos[1] + Math.sin(ang) * tieR * 0.85,
        tiePos[2] - 0.004,
      ]);
      tieNrm.push([Math.cos(ang), Math.sin(ang), -0.35]);
    }
    tieB.addSculptedLock({
      pts: tiePts,
      outNormals: tieNrm,
      width: () => headH * 0.032,
      thickness: () => headH * 0.028,
      sides: 6,
      toneShift: 1.0,
    });
    parts.push(tieB.finish('hair.tie', 'accent'));

    // 1D BodyField-draped ponytail cascade flowing naturally over neck, back, armor, and cloak!
    const tailLen = morph.heightM * (0.24 + volume * 0.09) * lenScale;
    const nTail = Math.round(22 * densityScale);
    for (let i = 0; i < nTail; i++) {
      const ang = (i / nTail) * TAU;
      const ringFrac = i < nTail * 0.35 ? 0.36 : 0.85;
      const root: [number, number, number] = [
        tiePos[0] + Math.cos(ang) * tieR * 0.72 * ringFrac,
        tiePos[1] + Math.sin(ang) * tieR * 0.62 * ringFrac,
        tiePos[2] - 0.006,
      ];
      const launchDir: [number, number, number] = [
        Math.cos(ang) * (0.36 + 0.16 * ringFrac),
        0.44 + Math.sin(ang) * 0.24,
        -0.82,
      ];
      const ll = Math.hypot(...launchDir) || 1;
      launchDir[0] /= ll; launchDir[1] /= ll; launchDir[2] /= ll;

      const draped = drapeHairStrand({
        root,
        launchDir,
        flowBias: [Math.cos(ang) * 0.24, 0, -0.34],
        length: tailLen * (0.72 + (i % 3) * 0.14 + rng() * 0.16),
        nodes: strandNodes,
        clearance: 0.012 + ringFrac * 0.006,
        rootStiff: 0.94,
        waveAmp: 0.008 + volume * 0.010,
        wavePhase: ang + rng() * 1.4,
        waveFreq: 2.2,
        field: activeField,
        skull,
      });
      drapedStrands++;

      b.addSculptedLock({
        pts: draped.pts,
        outNormals: draped.outNormals,
        width: (t) => headH * (0.068 + volume * 0.024) * (0.62 + 0.58 * Math.sin(t * Math.PI * 0.82)) * (1 - 0.84 * Math.pow(t, 2.0)),
        thickness: (t) => headH * (0.036 + volume * 0.012) * (0.90 - 0.68 * t * t),
        sides: lockSides,
        toneShift: (ringFrac < 0.5 ? 0.88 : 0.98) + (rng() - 0.5) * 0.14,
        blendAt: drapedBlend,
      });
    }
    parts.push(b.finish('hair.main', 'hair'));
  } else if (style === 'long') {
    const b = new HairGeomBuilder();
    const activeField = getField();

    b.addScalpCap(skull, {
      loft: 0.006 + volLift * 0.42,
      nAz: capAz,
      nEl: capEl,
      hairlineEl: (az) => anatomicalHairline(az, 0.10),
      loftProfile: (_az, f) => Math.sin(f * Math.PI) * (0.004 + volume * 0.006),
    });

    // Two layers of 1D BodyField-draped locks with scalp-hugging crown prefixes (eliminates flat-top shelf!)
    const baseLen = morph.heightM * (0.22 + volume * 0.08) * lenScale;
    const layers = [
      { count: Math.round(26 * densityScale), startEl: 1.42, launchEl: 0.58, loft: 0.007 + volLift * 0.50, clear: 0.015, wScale: 0.96, tone: 0.98 },
      { count: Math.round(20 * densityScale), startEl: 0.86, launchEl: 0.26, loft: 0.004 + volLift * 0.24, clear: 0.010, wScale: 0.88, tone: 0.86 },
    ];

    for (let li = 0; li < layers.length; li++) {
      const L = layers[li];
      for (let i = 0; i < L.count; i++) {
        const az = -Math.PI + ((i + li * 0.5 + (rng() - 0.5) * 0.16) / L.count) * TAU;
        // Part cleanly above the face while framing both temples & cheekbones
        if (Math.abs(az - partAz) < 0.24) continue;
        const sideSign = az >= partAz ? 1 : -1;
        const isFront = Math.abs(az) < 1.25;

        // Build 3 scalp-hugging crown nodes from near the part down to the launch ring so the crown is smoothly rounded
        const crownPts: [number, number, number][] = [];
        const crownNrms: [number, number, number][] = [];
        const nCrownPrefix = li === 0 ? 3 : 2;
        const launchAz = az + sideSign * (isFront ? 0.22 : 0.04);
        for (let k = 0; k < nCrownPrefix; k++) {
          const cf = k / nCrownPrefix;
          const cAz = az + (launchAz - az) * cf;
          const cEl = L.startEl + (L.launchEl - L.startEl) * cf;
          const cLoft = L.loft * (0.55 + 0.45 * cf);
          const surf = skull.surface(cAz, cEl, cLoft);
          crownPts.push(surf.p);
          crownNrms.push(surf.n);
        }
        const launchSurf = skull.surface(launchAz, L.launchEl, L.loft);

        // Tangent flowing smoothly downward & slightly outward off the temple/occiput
        const launchDir: [number, number, number] = [
          Math.sin(launchAz) * 0.52,
          -0.68,
          Math.cos(launchAz) * 0.52,
        ];
        const ll = Math.hypot(...launchDir) || 1;
        launchDir[0] /= ll; launchDir[1] /= ll; launchDir[2] /= ll;

        // Front locks route gracefully over front chest/collarbone; side/back locks flow cleanly outside shoulders & cloak
        const flowBias: [number, number, number] = isFront
          ? [sideSign * 0.30, 0, 0.26]
          : [Math.sin(az) * 0.14, 0, Math.cos(az) * 0.28];

        // Natural layered length variation (shorter face-framing layers, fuller back waves)
        const layerLenBias = isFront ? 0.80 : 1.0;
        const tierJitter = 0.78 + (i % 3) * 0.13 + rng() * 0.12;
        const strandLen = baseLen * layerLenBias * tierJitter;
        const draped = drapeHairStrand({
          root: launchSurf.p,
          launchDir,
          flowBias,
          length: strandLen,
          nodes: strandNodes,
          clearance: L.clear,
          rootStiff: li === 0 ? 0.72 : 0.58,
          waveAmp: 0.007 + volume * 0.009,
          wavePhase: az * 1.6 + li * 1.2,
          waveFreq: 2.5,
          field: activeField,
          skull,
        });
        drapedStrands++;

        const fullPts = [...crownPts, ...draped.pts];
        const fullNrms = [...crownNrms, ...draped.outNormals];

        b.addSculptedLock({
          pts: fullPts,
          outNormals: fullNrms,
          width: (t) => headH * 0.082 * L.wScale * (0.58 + 0.52 * Math.sin(t * Math.PI * 0.84)) * (1 - 0.82 * Math.pow(t, 2.1)),
          thickness: (t) => headH * 0.032 * L.wScale * (0.85 + 0.15 * Math.sin(t * Math.PI) - 0.68 * t * t),
          sides: lockSides,
          toneShift: L.tone + (rng() - 0.5) * 0.14,
          blendAt: drapedBlend,
        });
      }
    }
    parts.push(b.finish('hair.main', 'hair'));
  } else if (style === 'bun') {
    const b = new HairGeomBuilder();
    const tieB = new HairGeomBuilder();
    b.addScalpCap(skull, {
      loft: 0.0055 + volLift * 0.35,
      nAz: capAz,
      nEl: capEl,
      hairlineEl: (az) => anatomicalHairline(az, 0.04),
    });

    const bunSurf = skull.surface(Math.PI, 0.58, 0.022 + volLift * 0.5);
    const bunC = bunSurf.p;
    const bunR = headH * (0.16 + volume * 0.06);

    // Sleek pulled-up nape & crown ribbons converging into the bun
    const nPull = Math.round(16 * densityScale);
    for (let i = 0; i < nPull; i++) {
      const az = -Math.PI + ((i + 0.5) / nPull) * TAU;
      const hl = anatomicalHairline(az, 0.04);
      const isBack = Math.abs(az) > 1.75;
      const start = skull.surface(az, isBack ? hl + 0.06 : Math.max(hl + 0.08, 0.25), 0.004);
      const midAz = az + ((az >= 0 ? Math.PI : -Math.PI) - az) * 0.55;
      const mid = skull.surface(midAz, isBack ? 0.12 : 0.85, 0.007 + volLift * 0.3);
      b.addSculptedLock({
        pts: [start.p, mid.p, bunC],
        outNormals: [start.n, mid.n, bunSurf.n],
        width: (t) => headH * 0.064 * (1 - 0.42 * t),
        thickness: (t) => headH * 0.020 * (0.85 + 0.15 * Math.sin(t * Math.PI)),
        sides: lockSides,
        toneShift: 0.92 + rng() * 0.12,
      });
    }

    // Sculpted coiled spiral locks forming a layered braided chignon/bun
    const coils = quality === 'low' ? 10 : 16;
    const coilSteps = quality === 'low' ? 8 : 12;
    for (let c = 0; c < coils; c++) {
      const baseAng = (c / coils) * TAU;
      const pts: [number, number, number][] = [];
      const nrms: [number, number, number][] = [];
      for (let k = 0; k < coilSteps; k++) {
        const t = k / (coilSteps - 1);
        const ang = baseAng + t * Math.PI * 1.35;
        const rad = bunR * (0.28 + 0.72 * Math.sin(t * Math.PI * 0.92));
        const depth = (0.5 - Math.abs(t - 0.45)) * bunR * 0.95;
        const x = bunC[0] + Math.cos(ang) * rad;
        const y = bunC[1] + Math.sin(ang) * rad * 0.92 + depth * 0.35;
        const z = bunC[2] - depth * 0.88;
        pts.push([x, y, z]);
        nrms.push([Math.cos(ang) * 0.7, Math.sin(ang) * 0.7, -0.65]);
      }
      b.addSculptedLock({
        pts,
        outNormals: nrms,
        width: (t) => headH * 0.065 * (0.65 + 0.45 * Math.sin(t * Math.PI)),
        thickness: (t) => headH * 0.042 * (0.75 + 0.35 * Math.sin(t * Math.PI)),
        sides: lockSides,
        toneShift: 0.90 + rng() * 0.16,
      });
    }

    // Accent tie ring at bun base
    const ringPts: [number, number, number][] = [];
    const ringNrm: [number, number, number][] = [];
    for (let i = 0; i <= 16; i++) {
      const a = (i / 16) * TAU;
      ringPts.push([bunC[0] + Math.cos(a) * bunR * 0.82, bunC[1] + Math.sin(a) * bunR * 0.76, bunC[2] + 0.008]);
      ringNrm.push([Math.cos(a), Math.sin(a), -0.4]);
    }
    tieB.addSculptedLock({
      pts: ringPts,
      outNormals: ringNrm,
      width: () => headH * 0.028,
      thickness: () => headH * 0.024,
      sides: 6,
      toneShift: 1.0,
    });
    parts.push(tieB.finish('hair.tie', 'accent'));
    parts.push(b.finish('hair.main', 'hair'));
  } else if (style === 'curly') {
    const b = new HairGeomBuilder();
    b.addScalpCap(skull, {
      loft: 0.010 + volLift * 0.72,
      nAz: capAz,
      nEl: capEl,
      hairlineEl: (az) => anatomicalHairline(az, 0.08),
      loftProfile: (_az, f) => Math.sin(f * Math.PI) * (0.008 + volume * 0.010),
    });

    // Dense cohesive sculpted curls hugging the crown, sides, and nape (no floating halo)
    const nCurls = Math.round(56 * densityScale);
    const curlSteps = quality === 'low' ? 8 : 11;
    const curlLen = headH * (0.34 + volume * 0.14) * (0.75 + 0.25 * lenScale);
    for (let i = 0; i < nCurls; i++) {
      const frac = (i + 0.5) / nCurls;
      const az = ((i * 2.399963) % TAU) - Math.PI;
      const hl = anatomicalHairline(az, 0.08);
      const el = hl + 0.06 + frac * (1.44 - hl);
      const helixR = headH * (0.018 + volume * 0.010);
      const phase = rng() * TAU;

      const pts: [number, number, number][] = [];
      const nrms: [number, number, number][] = [];
      for (let k = 0; k < curlSteps; k++) {
        const t = k / (curlSteps - 1);
        const turn = phase + t * TAU * 1.45;
        const dropEl = el - t * (curlLen / Math.max(0.08, skull.headD)) * 0.85;
        const loft = 0.008 + volLift * 0.55 + Math.sin(t * Math.PI) * (0.008 + volume * 0.010);
        const { p, n } = skull.surface(az + Math.cos(turn) * 0.08 * t, clamp(dropEl, hl - 0.18, 1.48), loft);
        const tx = Math.cos(az), tz = -Math.sin(az);
        const coil = Math.sin(t * Math.PI * 0.92);
        pts.push([
          p[0] + tx * Math.cos(turn) * helixR * coil,
          p[1] + Math.sin(turn) * helixR * 0.55 * coil,
          p[2] + tz * Math.cos(turn) * helixR * coil,
        ]);
        nrms.push(n);
      }
      b.addSculptedLock({
        pts,
        outNormals: nrms,
        width: (t) => headH * 0.064 * (0.78 + 0.32 * Math.sin(t * Math.PI)) * (1 - 0.62 * t * t),
        thickness: (t) => headH * 0.050 * (0.88 - 0.52 * t * t),
        sides: lockSides,
        toneShift: 0.88 + rng() * 0.22,
        twist: 2.0,
      });
    }
    parts.push(b.finish('hair.main', 'hair'));
  } else if (style === 'mohawk') {
    const b = new HairGeomBuilder();
    // Narrow central scalp crest strip from forehead all the way to the nape
    b.addScalpCap(skull, {
      loft: 0.007 + volLift * 0.35,
      nAz: capAz,
      nEl: capEl,
      hairlineEl: (az) => {
        const a = Math.abs(az);
        const sideDist = Math.min(a, Math.PI - a);
        return sideDist < 0.38 ? anatomicalHairline(az, 0.04) : 1.38;
      },
    });

    const nSpikes = Math.round(22 * densityScale);
    const spikeH = headH * (0.26 + volume * 0.18) * (0.75 + 0.25 * lenScale);
    const steps = quality === 'low' ? 6 : 8;
    for (let i = 0; i < nSpikes; i++) {
      const f = i / (nSpikes - 1); // 0 = front forehead, 1 = back nape
      // Walk along sagittal plane from forehead (theta=0.45) over crown (pi/2) down to nape (theta=pi+0.48)
      const theta = 0.45 + f * (Math.PI + 0.03);
      const az = theta <= Math.PI * 0.5 ? 0 : Math.PI;
      const el = theta <= Math.PI * 0.5 ? theta : Math.PI - theta;
      const root = skull.surface(az, clamp(el, -0.62, 1.54), 0.005);
      // Taper height smoothly at forehead & back nape; keep back locks swept upward/downward along crest
      const localH = spikeH * (0.48 + 0.62 * Math.sin(f * Math.PI));
      const dirY = Math.max(0.18, root.n[1] * 0.72 + 0.42 * (1 - f * 0.6));
      const dirZ = root.n[2] * 0.55 - 0.45;
      const dl = Math.hypot(dirY, dirZ) || 1;
      const uy = dirY / dl, uz = dirZ / dl;

      const pts: [number, number, number][] = [];
      const nrms: [number, number, number][] = [];
      for (let k = 0; k < steps; k++) {
        const t = k / (steps - 1);
        const x = root.p[0] + (rng() - 0.5) * 0.002 * t;
        const y = root.p[1] + uy * localH * t;
        const z = root.p[2] + uz * localH * t - t * t * headH * 0.06;
        pts.push([x, y, z]);
        nrms.push([0, 0.4, 0.9]);
      }
      b.addSculptedLock({
        pts,
        outNormals: nrms,
        width: (t) => headH * (0.088 + volume * 0.024) * (1 - 0.85 * Math.pow(t, 1.5)),
        thickness: (t) => headH * 0.044 * (1 - 0.78 * Math.pow(t, 1.4)),
        sides: lockSides,
        toneShift: 0.90 + rng() * 0.18,
      });
    }
    parts.push(b.finish('hair.main', 'hair'));
  } else if (style === 'braid') {
    const b = new HairGeomBuilder();
    const tieB = new HairGeomBuilder();
    const activeField = getField();

    b.addScalpCap(skull, {
      loft: 0.0055 + volLift * 0.35,
      nAz: capAz,
      nEl: capEl,
      hairlineEl: (az) => anatomicalHairline(az, 0.04),
    });

    const rootSurf = skull.surface(Math.PI, -0.08, 0.012 + volLift * 0.30);
    const rootPos = rootSurf.p;
    // Converging crown & nape strands braided into the back root
    const nPull = Math.round(18 * densityScale);
    for (let i = 0; i < nPull; i++) {
      const az = -Math.PI + ((i + 0.5) / nPull) * TAU;
      const hl = anatomicalHairline(az, 0.04);
      const isBack = Math.abs(az) > 1.75;
      const start = skull.surface(az, isBack ? hl + 0.06 : Math.max(hl + 0.08, 0.22), 0.004 + volLift * 0.2);
      const midAz = az + ((az >= 0 ? Math.PI : -Math.PI) - az) * 0.52;
      const mid = skull.surface(midAz, isBack ? -0.22 : 0.62, 0.008 + volLift * 0.35);
      b.addSculptedLock({
        pts: [start.p, mid.p, rootPos],
        outNormals: [start.n, mid.n, rootSurf.n],
        width: (t) => headH * 0.068 * (1 - 0.42 * t),
        thickness: (t) => headH * 0.022 * (0.85 + 0.15 * Math.sin(t * Math.PI)),
        sides: lockSides,
        toneShift: 0.92 + rng() * 0.14,
      });
    }

    const braidLen = morph.heightM * (0.28 + volume * 0.06) * lenScale;
    const draped = drapeHairStrand({
      root: rootPos,
      launchDir: [0, -0.45, -0.89],
      flowBias: [0, 0, -0.30],
      length: braidLen,
      nodes: Math.max(12, strandNodes + 2),
      clearance: 0.020 + volume * 0.006,
      rootStiff: 0.72,
      waveAmp: 0.003,
      wavePhase: 0.4,
      waveFreq: 1.5,
      field: activeField,
      skull,
    });
    drapedStrands++;

    addSculptedBraid(b, tieB, {
      centerPts: draped.pts,
      centerNrms: draped.outNormals,
      baseRadius: headH * (0.092 + volume * 0.032),
      plaitCycles: Math.max(5, Math.round(7.5 * lenScale)),
      samples: quality === 'low' ? 22 : quality === 'high' ? 40 : 30,
      sides: lockSides,
      blendAt: drapedBlend,
      rng,
    });

    parts.push(tieB.finish('hair.tie', 'accent'));
    parts.push(b.finish('hair.main', 'hair'));
  } else if (style === 'twin-braids') {
    const b = new HairGeomBuilder();
    const tieB = new HairGeomBuilder();
    const activeField = getField();

    b.addScalpCap(skull, {
      loft: 0.006 + volLift * 0.40,
      nAz: capAz,
      nEl: capEl,
      hairlineEl: (az) => anatomicalHairline(az, 0.06),
    });

    for (const side of [1, -1] as const) {
      const rootAz = side * 2.15; // just behind & below each ear
      const rootSurf = skull.surface(rootAz, -0.32, 0.011 + volLift * 0.25);
      const rootPos = rootSurf.p;

      // Swept half-crown strands converging cleanly to each side braid root
      const nSidePull = Math.round(10 * densityScale);
      for (let i = 0; i < nSidePull; i++) {
        const f = (i + 0.5) / nSidePull;
        const az = partAz + side * (0.14 + f * (Math.PI - 0.24));
        const hl = anatomicalHairline(az, 0.06);
        const start = skull.surface(az, Math.max(hl + 0.08, 0.28 + (1 - f) * 0.35), 0.005 + volLift * 0.25);
        const mid = skull.surface(az + (rootAz - az) * 0.55, 0.22, 0.009 + volLift * 0.38);
        b.addSculptedLock({
          pts: [start.p, mid.p, rootPos],
          outNormals: [start.n, mid.n, rootSurf.n],
          width: (t) => headH * 0.066 * (1 - 0.44 * t),
          thickness: (t) => headH * 0.022 * (0.85 + 0.15 * Math.sin(t * Math.PI)),
          sides: lockSides,
          toneShift: 0.92 + rng() * 0.14,
        });
      }

      // Drape each twin braid gracefully over the front collarbone/chest/pauldron
      const braidLen = morph.heightM * (0.24 + volume * 0.05) * lenScale;
      const launchDir: [number, number, number] = [side * 0.62, -0.52, 0.58];
      const ll = Math.hypot(...launchDir) || 1;
      launchDir[0] /= ll; launchDir[1] /= ll; launchDir[2] /= ll;

      const draped = drapeHairStrand({
        root: rootPos,
        launchDir,
        flowBias: [side * 0.32, 0, 0.42],
        length: braidLen,
        nodes: Math.max(11, strandNodes + 1),
        clearance: 0.017 + volume * 0.005,
        rootStiff: 0.65,
        waveAmp: 0.002,
        wavePhase: side * 0.8,
        waveFreq: 1.5,
        field: activeField,
        skull,
      });
      drapedStrands++;

      addSculptedBraid(b, tieB, {
        centerPts: draped.pts,
        centerNrms: draped.outNormals,
        baseRadius: headH * (0.068 + volume * 0.024),
        plaitCycles: Math.max(5, Math.round(7.0 * lenScale)),
        samples: quality === 'low' ? 20 : quality === 'high' ? 36 : 28,
        sides: lockSides,
        blendAt: drapedBlend,
        rng,
      });
    }

    parts.push(tieB.finish('hair.tie', 'accent'));
    parts.push(b.finish('hair.main', 'hair'));
  } else if (style === 'half-up') {
    const b = new HairGeomBuilder();
    const tieB = new HairGeomBuilder();
    const activeField = getField();

    b.addScalpCap(skull, {
      loft: 0.006 + volLift * 0.42,
      nAz: capAz,
      nEl: capEl,
      hairlineEl: (az) => anatomicalHairline(az, 0.10),
    });

    // Upper half: sleek temple & crown strands gathered into a half-knot at the upper occiput
    const knotSurf = skull.surface(Math.PI, 0.42, 0.018 + volLift * 0.45);
    const knotPos = knotSurf.p;
    const nUp = Math.round(14 * densityScale);
    for (let i = 0; i < nUp; i++) {
      const az = -Math.PI + ((i + 0.5) / nUp) * TAU;
      if (Math.abs(az) > 2.45) continue;
      const start = skull.surface(az, 0.56 + (rng() - 0.5) * 0.14, 0.006 + volLift * 0.35);
      const midAz = az + ((az >= 0 ? Math.PI : -Math.PI) - az) * 0.54;
      const mid = skull.surface(midAz, 0.72, 0.010 + volLift * 0.48);
      b.addSculptedLock({
        pts: [start.p, mid.p, knotPos],
        outNormals: [start.n, mid.n, knotSurf.n],
        width: (t) => headH * 0.064 * (1 - 0.45 * t),
        thickness: (t) => headH * 0.022 * (0.85 + 0.15 * Math.sin(t * Math.PI)),
        sides: lockSides,
        toneShift: 0.94 + rng() * 0.12,
      });
    }

    // Small sculpted half-knot + accent clasp ring
    const knotR = headH * (0.095 + volume * 0.032);
    const knotCoils = quality === 'low' ? 6 : 10;
    for (let c = 0; c < knotCoils; c++) {
      const baseA = (c / knotCoils) * TAU;
      const pts: [number, number, number][] = [];
      const nrms: [number, number, number][] = [];
      for (let k = 0; k < 8; k++) {
        const t = k / 7;
        const a = baseA + t * Math.PI * 1.25;
        const rad = knotR * (0.3 + 0.7 * Math.sin(t * Math.PI * 0.9));
        const d = (0.5 - Math.abs(t - 0.45)) * knotR * 0.85;
        pts.push([knotPos[0] + Math.cos(a) * rad, knotPos[1] + Math.sin(a) * rad * 0.9 + d * 0.25, knotPos[2] - d * 0.9]);
        nrms.push([Math.cos(a) * 0.7, Math.sin(a) * 0.7, -0.7]);
      }
      b.addSculptedLock({
        pts,
        outNormals: nrms,
        width: (t) => headH * 0.048 * (0.65 + 0.45 * Math.sin(t * Math.PI)),
        thickness: (t) => headH * 0.030 * (0.75 + 0.35 * Math.sin(t * Math.PI)),
        sides: lockSides,
        toneShift: 0.92 + rng() * 0.14,
      });
    }
    const claspPts: [number, number, number][] = [];
    const claspNrm: [number, number, number][] = [];
    for (let i = 0; i <= 14; i++) {
      const a = (i / 14) * TAU;
      claspPts.push([knotPos[0] + Math.cos(a) * knotR * 0.78, knotPos[1] + Math.sin(a) * knotR * 0.72, knotPos[2] + 0.005]);
      claspNrm.push([Math.cos(a), Math.sin(a), -0.4]);
    }
    tieB.addSculptedLock({
      pts: claspPts,
      outNormals: claspNrm,
      width: () => headH * 0.024,
      thickness: () => headH * 0.020,
      sides: 6,
      toneShift: 1.0,
    });
    parts.push(tieB.finish('hair.tie', 'accent'));

    // Lower half: 1D BodyField-draped flowing cascade from temples, occiput & beneath the half-knot
    const baseLen = morph.heightM * (0.22 + volume * 0.08) * lenScale;
    const nDown = Math.round(36 * densityScale);
    for (let i = 0; i < nDown; i++) {
      const az = -Math.PI + ((i + 0.5 + (rng() - 0.5) * 0.14) / nDown) * TAU;
      if (Math.abs(az - partAz) < 0.50) continue; // swept back cleanly from forehead
      const sideSign = az >= partAz ? 1 : -1;
      const isSide = Math.abs(az) < 1.55;
      const rootEl = isSide ? 0.36 : 0.34;
      const rootSurf = skull.surface(az, rootEl, 0.007 + volLift * 0.35);
      const launchDir: [number, number, number] = [Math.sin(az) * 0.48, -0.72, Math.cos(az) * 0.48];
      const ll = Math.hypot(...launchDir) || 1;
      launchDir[0] /= ll; launchDir[1] /= ll; launchDir[2] /= ll;

      const draped = drapeHairStrand({
        root: rootSurf.p,
        launchDir,
        flowBias: isSide ? [sideSign * 0.28, 0, 0.18] : [Math.sin(az) * 0.14, 0, -0.34],
        length: baseLen * (isSide ? 0.84 : 1.04) * (0.82 + (i % 3) * 0.12 + rng() * 0.10),
        nodes: strandNodes,
        clearance: 0.013,
        rootStiff: 0.68,
        waveAmp: 0.008 + volume * 0.008,
        wavePhase: az * 1.7,
        waveFreq: 2.4,
        field: activeField,
        skull,
      });
      drapedStrands++;

      b.addSculptedLock({
        pts: draped.pts,
        outNormals: draped.outNormals,
        width: (t) => headH * 0.094 * (0.66 + 0.46 * Math.sin(t * Math.PI * 0.84)) * (1 - 0.80 * Math.pow(t, 2.1)),
        thickness: (t) => headH * 0.034 * (0.90 - 0.66 * t * t),
        sides: lockSides,
        toneShift: 0.90 + rng() * 0.18,
        blendAt: drapedBlend,
      });
    }
    parts.push(b.finish('hair.main', 'hair'));
  } else if (style === 'topknot') {
    const b = new HairGeomBuilder();
    const tieB = new HairGeomBuilder();

    // High-fade tapered warrior scalp cap
    b.addScalpCap(skull, {
      loft: 0.004 + volLift * 0.25,
      nAz: capAz,
      nEl: capEl,
      hairlineEl: (az) => anatomicalHairline(az, 0.02) + (Math.abs(az) > 0.7 && Math.abs(az) < 2.2 ? 0.16 : 0.04),
    });

    const knotSurf = skull.surface(Math.PI, 1.18, 0.014 + volLift * 0.40);
    const knotPos = knotSurf.p;
    const knotR = headH * (0.064 + volume * 0.020);

    // Swept-up strands pulling tightly from forehead, crown, and back into the crown topknot
    const nUp = Math.round(16 * densityScale);
    for (let i = 0; i < nUp; i++) {
      const az = -Math.PI + ((i + 0.5) / nUp) * TAU;
      const hl = anatomicalHairline(az, 0.04);
      const start = skull.surface(az, Math.max(hl + 0.18, 0.45), 0.004 + volLift * 0.20);
      const mid = skull.surface(az, 0.95, 0.008 + volLift * 0.35);
      b.addSculptedLock({
        pts: [start.p, mid.p, knotPos],
        outNormals: [start.n, mid.n, knotSurf.n],
        width: (t) => headH * 0.058 * (1 - 0.48 * t),
        thickness: (t) => headH * 0.020 * (0.85 + 0.15 * Math.sin(t * Math.PI)),
        sides: lockSides,
        toneShift: 0.90 + rng() * 0.14,
      });
    }

    // Wrapped warrior binding cord around the topknot stem
    const tiePts: [number, number, number][] = [];
    const tieNrm: [number, number, number][] = [];
    for (let i = 0; i <= 16; i++) {
      const a = (i / 16) * TAU;
      tiePts.push([knotPos[0] + Math.cos(a) * knotR, knotPos[1] + 0.010, knotPos[2] + Math.sin(a) * knotR]);
      tieNrm.push([Math.cos(a), 0.3, Math.sin(a)]);
    }
    tieB.addSculptedLock({
      pts: tiePts,
      outNormals: tieNrm,
      width: () => headH * 0.034,
      thickness: () => headH * 0.026,
      sides: 6,
      toneShift: 1.0,
    });
    parts.push(tieB.finish('hair.tie', 'accent'));

    // Folded topknot loop + swept back warrior tuft arching proudly above & backward from the crown
    const nTufts = quality === 'low' ? 7 : 11;
    const tuftLen = headH * (0.40 + volume * 0.18) * (0.8 + 0.2 * lenScale);
    for (let i = 0; i < nTufts; i++) {
      const a = (i / nTufts) * TAU;
      const pts: [number, number, number][] = [];
      const nrms: [number, number, number][] = [];
      const steps = 8;
      for (let k = 0; k < steps; k++) {
        const t = k / (steps - 1);
        const rise = Math.sin(t * Math.PI * 0.78) * tuftLen * 0.72;
        const back = -Math.pow(t, 1.35) * tuftLen * 0.82;
        const spread = knotR * (0.55 + 0.68 * Math.sin(t * Math.PI * 0.85));
        pts.push([
          knotPos[0] + Math.cos(a) * spread,
          knotPos[1] + rise - t * t * tuftLen * 0.16,
          knotPos[2] + Math.sin(a) * spread * 0.55 + back,
        ]);
        nrms.push([Math.cos(a) * 0.4, 0.8, -0.45]);
      }
      b.addSculptedLock({
        pts,
        outNormals: nrms,
        width: (t) => headH * (0.056 + volume * 0.016) * (0.68 + 0.45 * Math.sin(t * Math.PI * 0.8)) * (1 - 0.82 * t * t),
        thickness: (t) => headH * 0.032 * (0.90 - 0.65 * t * t),
        sides: lockSides,
        toneShift: 0.92 + rng() * 0.16,
      });
    }
    parts.push(b.finish('hair.main', 'hair'));
  }

  // Optional mix-and-match sculpted forehead bangs layered over any non-bald hairstyle
  if (style !== 'bald' && bangsMode !== 'none') {
    const bangB = new HairGeomBuilder();
    addSculptedBangs(bangB, skull, {
      bangs: bangsMode,
      partAz,
      volume,
      sides: lockSides,
      densityScale,
      rng,
    });
    parts.push(bangB.finish('hair.bangs', 'hair'));
  }

  let totalVerts = 0;
  let totalTris = 0;
  for (const p of parts) {
    totalVerts += p.positions.length / 3;
    totalTris += p.indices.length / 3;
  }

  return {
    parts,
    stats: {
      style,
      facialHair: facialStyle,
      totalVerts,
      totalTris,
      drapedStrands,
      buildMs: Math.round(performance.now() - t0),
    },
  };
}
