/**
 * Everything a figure has on its head, in pure TypeScript with no outside assets: the simple caps (`buzz`, `crop`),
 * eyebrows and facial hair made here, hair grown from the scalp (`scalp-hair.ts`) and hats (`hatter.ts`).
 *
 * The older floating styles (`bob`, `long`, `ponytail`, `braid`, `twin-braids`, `half-up`, `bun`, `topknot`,
 * `curly`, `mohawk`) were removed. Long loose hair and braids are laid over the clothes by `scalp-hair.ts` too.
 */

import type { BufferGeometry } from 'three';
import type { BodyField } from './drape';
import { measureFaceAnchors } from './expressions';
import type { HumanParams } from '../params';
import type { HumanQuality } from '../surfaces';
import type { MorphEvaluation } from './types';
import { buildHat, hatRoom, isHat } from './hatter';
import { buildScalpHair, hairEnd, hairStrips, isLongHair, isScalpHair, type HairLay, type HairStrips, type ScalpHairOptions } from './scalp-hair';
import { readShoulders } from './shoulders';
import { pressUnder, readSkull } from './skull';

export interface HairMeshData {
  name: string;
  materialKind: 'hair' | 'locks' | 'scalp' | 'brow' | 'facialHair' | 'accent' | 'hat' | 'hatBand' | 'hatLining';
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  /** Along u, with the side v is on. For materials that need to know which way the hair runs. */
  tangents?: Float32Array;
  /** Three numbers a vertex, or four when some of it lets the skin show. */
  colors: Float32Array;
  indices: Uint32Array;
  /**
   * Per-vertex blend factor in [0, 1]:
   *  - 0 = 100% rigid `head` bone
   *  - >0 = progressive blend into `neck_01` / `spine_03` for lower draped locks
   */
  torsoBlend: Float32Array;
  /** Eight bones and their shares for every vertex, where `torsoBlend` is not enough. */
  bones?: { ids: Uint16Array; shares: Float32Array };
}

export interface MpfbHairBundle {
  /** The strips loose hair can be laid with. */
  strips?: () => HairStrips | null;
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
  const P = morph.skinPositions;
  const regions = morph.topology.regions;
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

  // Ear landmark (HM08 vertex 12038 on mpfb, or measured head lateral bounds on alternate bases)
  const hasHm08Ear = morph.topology.basisId === 'mpfb' && morph.topology.skinVerts > 12038;
  const earX = hasHm08Ear ? Math.max(0.068, Math.abs(P[12038 * 3])) : Math.max(0.068, headW * 0.92);
  const earY = hasHm08Ear ? P[12038 * 3 + 1] : eyeY - headH * 0.04;
  const earZ = hasHm08Ear ? P[12038 * 3 + 2] : cz;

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

// ── 3. Sculpted Eyebrows (Basis Brow-Ridge Chains or Geometric Anchor Fallback) ──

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

  const chains = morph.topology.browVerts
    ? [morph.topology.browVerts.left, morph.topology.browVerts.right]
    : null;

  if (chains) {
    for (const chain of chains) {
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
  } else {
    // Topology-agnostic fallback for alternate base bodies without explicit brow vertex chains:
    // snap each arch station directly onto the front-facing head skin surface + subtle loft.
    const anchors = measureFaceAnchors(P, morph);
    const regions = morph.topology.regions;
    const nVerts = morph.topology.skinVerts;
    const headFrontVerts: number[] = [];
    for (let v = 0; v < nVerts; v++) {
      if (regions[v] === 1 && P[v * 3 + 2] > anchors.eyeZ - 0.025 && N[v * 3 + 2] > 0.25) {
        headFrontVerts.push(v);
      }
    }
    const snapBrow = (tx: number, ty: number, fallbackZ: number, side: number): { p: [number, number, number]; n: [number, number, number] } => {
      let best = -1;
      let bestD2 = Infinity;
      for (const v of headFrontVerts) {
        const dx = P[v * 3] - tx;
        const dy = P[v * 3 + 1] - ty;
        const d2 = dx * dx + dy * dy;
        if (d2 < bestD2) {
          bestD2 = d2;
          best = v;
        }
      }
      if (best < 0 || bestD2 > 0.0004) {
        return { p: [tx, ty, fallbackZ], n: [side * 0.25, 0.15, 0.95] };
      }
      const nx = N[best * 3], ny = N[best * 3 + 1], nz = N[best * 3 + 2];
      const lift = 0.0014 * headScale;
      return {
        p: [tx + nx * lift, ty + ny * lift, P[best * 3 + 2] + nz * lift],
        n: [nx, ny, nz],
      };
    };

    const steps = quality === 'low' ? 7 : 11;
    const browY = anchors.eyeY + anchors.headH * 0.095;
    for (const side of [1, -1] as const) {
      const pts: [number, number, number][] = [];
      const nrms: [number, number, number][] = [];
      for (let k = 0; k < steps; k++) {
        const t = k / (steps - 1);
        const x = side * (anchors.eyeX * (0.38 + t * 1.18));
        const y = browY + Math.sin(t * Math.PI) * (0.0045 * headScale + archLift);
        const fallbackZ = anchors.eyeZ + (0.024 - t * t * 0.014) * headScale;
        const hit = snapBrow(x, y, fallbackZ, side);
        pts.push(hit.p);
        nrms.push(hit.n);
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

  const mesh = morph.topology;
  const P = morph.skinPositions;
  const N = morph.skinNormals;
  const builder = new HairGeomBuilder();
  const sides = quality === 'low' ? 4 : quality === 'high' ? 8 : 6;
  const headH = skull.headH;

  // Exact scanned face anchors (adapt automatically to jawWidth, chin, nose, mouthWidth, headSize)
  const anchors = measureFaceAnchors(P, morph);
  const chinY = anchors.jawY;
  const chinZ = mesh.basisId === 'mpfb' && mesh.skinVerts > 5162 ? P[5162 * 3 + 2] : morph.landmarks.jaw[2];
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
  _field?: BodyField,
  /** The finished body and clothes, for hair that hangs down on them, and the bone of the head. */
  worn?: { meshes: Iterable<BufferGeometry>; headBone: number; moved?: HairLay | null; horns?: readonly { center: [number, number, number]; radius: number }[] },
): MpfbHairBundle {
  const t0 = performance.now();
  const style = params['style.hairStyle'];
  const facialStyle = params['style.facialHair'];
  const partMode = params['style.hairPart'] ?? 'style';
  const bangsMode = params['style.hairBangs'] ?? 'none';
  const volume = clamp01(params['style.hairVolume'] ?? 0.5);
  const partAz = partMode === 'center' ? 0 : partMode === 'right' ? -0.22 : partMode === 'swept' ? 0 : 0.22;
  const sweptBack = partMode === 'swept';
  const skull = buildSkullSampler(morph);
  const parts: HairMeshData[] = [];
  const drapedStrands = 0;

  // Always include sculpted eyebrows (anchored to morphed brow ridge)
  parts.push(buildMpfbEyebrows(morph, params, quality));

  // Optional facial hair
  const facial = buildMpfbFacialHair(morph, params, skull, quality);
  if (facial) parts.push(facial);

  const lockSides = quality === 'low' ? 4 : quality === 'high' ? 8 : 6;
  const capAz = quality === 'low' ? 24 : quality === 'high' ? 44 : 34;
  const capEl = quality === 'low' ? 10 : quality === 'high' ? 18 : 14;
  const densityScale = quality === 'low' ? 0.68 : quality === 'high' ? 1.25 : 1.0;

  const headH = skull.headH;
  const volLift = 0.005 + volume * 0.015;
  const rng = makeRng(913);

  const headwear = params['outfit.hat'] ?? 'none', hat = isHat(headwear) ? { style: headwear, crown: params['outfit.hatCrown'], brim: params['outfit.hatBrim'], haired: style !== 'bald', quality } : null;
  let strips: (() => HairStrips | null) | undefined;
  const head = hat || isScalpHair(style) ? readSkull(morph) : null;
  if (head && hat) parts.push(...buildHat(head, hat));

  if (head && isScalpHair(style)) {
    const ground = isLongHair(style) && worn ? readShoulders(head, worn.meshes, hairEnd(head, style, params['style.hairLength'])) : null;
    const grown: ScalpHairOptions = {
      ground, moved: worn?.moved, headBone: worn?.headBone, fall: params['style.hairFall'], horns: worn?.horns,
      style, part: partMode, length: params['style.hairLength'], volume, wave: params['style.hairWave'], recede: params['style.hairRecede'], quality, hat: hat && hatRoom(head, hat),
    };
    parts.push(...buildScalpHair(head, grown));
    if (ground) strips = () => hairStrips(head, grown);
  } else if (style === 'buzz') {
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
  }

  // Optional mix-and-match sculpted forehead bangs layered over any non-bald hairstyle
  if (style !== 'bald' && !isScalpHair(style) && bangsMode !== 'none') {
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

  if (head && hat && !isScalpHair(style)) for (const p of parts) if (p.materialKind === 'hair') pressUnder(head, hatRoom(head, hat), p.positions);

  let totalVerts = 0;
  let totalTris = 0;
  for (const p of parts) {
    totalVerts += p.positions.length / 3;
    totalTris += p.indices.length / 3;
  }

  return {
    parts, strips,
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
