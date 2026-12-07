/**
 * Track 2 External Sculpted Wig (`.obj`) & MakeHuman / MPFB2 `.mhclo` Hair
 * Fitter for the MPFB morph kernel (pure TypeScript, zero runtime Blender/Python).
 *
 * - `parseMhcloHair` + `fitMhcloHair`: parses any MakeHuman/MPFB2 `.mhclo` + `.obj`
 *   hair, eyebrow, or beard asset and transfers it live onto any morphed MPFB head
 *   via exact barycentric + axis-scaled offsets (with optional stacked `BodyField`
 *   clearance for long hair over clothes/armor).
 * - `fitExternalWig`: fits any arbitrary sculpted `.obj` wig (or raw triangle mesh)
 *   onto the morphed MPFB skull (`SkullSampler`) with auto-alignment, skull/clothing
 *   clearance, smooth normals, and height-blended `head -> neck_01 -> spine_03` skinning.
 */

import type { BodyField } from './drape';
import { buildSkullSampler, type HairMeshData } from './hair';
import { loadMpfbMesh } from './pack-reader';
import { parseObjMesh, type RawExternalMesh } from './track2-fitter';
import type { MorphEvaluation } from './types';
import { MPFB_SKIN_VERTS } from './types';

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / (e1 - e0 || 1));
  return t * t * (3 - 2 * t);
};

function computeSmoothNormals(positions: Float32Array, indices: Uint32Array): Float32Array {
  const n = new Float32Array(positions.length);
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t] * 3;
    const b = indices[t + 1] * 3;
    const c = indices[t + 2] * 3;
    const ux = positions[b] - positions[a];
    const uy = positions[b + 1] - positions[a + 1];
    const uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a];
    const vy = positions[c + 1] - positions[a + 1];
    const vz = positions[c + 2] - positions[a + 2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    n[a] += nx; n[a + 1] += ny; n[a + 2] += nz;
    n[b] += nx; n[b + 1] += ny; n[b + 2] += nz;
    n[c] += nx; n[c + 1] += ny; n[c + 2] += nz;
  }
  for (let i = 0; i < n.length; i += 3) {
    const l = Math.hypot(n[i], n[i + 1], n[i + 2]);
    if (l > 1e-12) {
      n[i] /= l; n[i + 1] /= l; n[i + 2] /= l;
    } else {
      n[i] = 0; n[i + 1] = 1; n[i + 2] = 0;
    }
  }
  return n;
}

// ── 1. MakeHuman / MPFB2 `.mhclo` + `.obj` Barycentric Hair Fitter ───────────

export interface MhcloHairAsset {
  name: string;
  /** Number of logical OBJ `v` vertices (matched 1:1 with `.mhclo` `verts 0`). */
  logicalVerts: number;
  /** UV-split render vertices -> logical OBJ vertex index. */
  uvMap: Uint32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  /** Raw authored OBJ positions in metres (used as fallback if any `.mhclo` ref >= 13380). */
  rawObjPos: Float32Array;
  xScale: [number, number, number];
  yScale: [number, number, number];
  zScale: [number, number, number];
  /** 3 base-mesh indices per logical vertex. */
  srcV: Uint32Array;
  /** 3 barycentric weights per logical vertex. */
  srcW: Float32Array;
  /** 3 offsets in metres (converted from MakeHuman decimetres) per logical vertex. */
  offset: Float32Array;
}

/**
 * Parse a MakeHuman / MPFB2 `.mhclo` binding file together with its companion `.obj`
 * into a reusable pure-TS `MhcloHairAsset`.
 */
export function parseMhcloHair(mhcloText: string, objText: string, fallbackName = 'hair.mhclo'): MhcloHairAsset {
  // 1. Parse OBJ while preserving exact logical vertex index -> render vertex uvMap
  const rawV: number[] = [];
  const rawVT: number[] = [];
  const uvMapList: number[] = [];
  const uvList: number[] = [];
  const idxList: number[] = [];
  const pairMap = new Map<string, number>();

  for (const rawLine of objText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const p = line.split(/\s+/);
    if (p[0] === 'v' && p.length >= 4) {
      rawV.push(Number(p[1]) * 0.1, Number(p[2]) * 0.1, Number(p[3]) * 0.1);
    } else if (p[0] === 'vt' && p.length >= 3) {
      rawVT.push(Number(p[1]), Number(p[2]));
    } else if (p[0] === 'f' && p.length >= 4) {
      const nV = rawV.length / 3;
      const nVT = rawVT.length / 2;
      const poly: number[] = [];
      for (let k = 1; k < p.length; k++) {
        const segs = p[k].split('/');
        let vi = parseInt(segs[0], 10);
        if (Number.isNaN(vi)) continue;
        vi = vi < 0 ? nV + vi : vi - 1;
        let vti = -1;
        if (segs.length > 1 && segs[1] !== '') {
          vti = parseInt(segs[1], 10);
          vti = vti < 0 ? nVT + vti : vti - 1;
        }
        const key = `${vi}/${vti}`;
        let rid = pairMap.get(key);
        if (rid === undefined) {
          rid = uvMapList.length;
          pairMap.set(key, rid);
          uvMapList.push(vi);
          if (vti >= 0 && vti < nVT) uvList.push(rawVT[vti * 2], rawVT[vti * 2 + 1]);
          else uvList.push(0, 0);
        }
        poly.push(rid);
      }
      for (let k = 1; k + 1 < poly.length; k++) {
        idxList.push(poly[0], poly[k], poly[k + 1]);
      }
    }
  }

  const logicalVerts = rawV.length / 3;

  // 2. Parse `.mhclo` header & `verts 0` bindings
  let name = fallbackName;
  let xScale: [number, number, number] = [5399, 11998, 0.1416];
  let yScale: [number, number, number] = [791, 881, 0.23073];
  let zScale: [number, number, number] = [962, 5320, 0.19231];

  const lines = mhcloText.split(/\r?\n/);
  let vStart = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const p = line.split(/\s+/);
    if (p[0] === 'name' && p[1]) name = `hair.${p[1]}`;
    else if (p[0] === 'x_scale' && p.length >= 4) xScale = [Number(p[1]), Number(p[2]), Number(p[3]) * 0.1];
    else if (p[0] === 'y_scale' && p.length >= 4) yScale = [Number(p[1]), Number(p[2]), Number(p[3]) * 0.1];
    else if (p[0] === 'z_scale' && p.length >= 4) zScale = [Number(p[1]), Number(p[2]), Number(p[3]) * 0.1];
    else if (p[0] === 'verts' && p[1] === '0') {
      vStart = i + 1;
      break;
    }
  }
  if (vStart < 0) throw new Error(`parseMhcloHair(${name}): missing 'verts 0' section`);

  const srcV = new Uint32Array(logicalVerts * 3);
  const srcW = new Float32Array(logicalVerts * 3);
  const offset = new Float32Array(logicalVerts * 3);

  let vi = 0;
  for (let i = vStart; i < lines.length && vi < logicalVerts; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const p = line.split(/\s+/);
    if (p.length === 1 && /^\d+$/.test(p[0])) {
      const a = Number(p[0]);
      srcV[vi * 3] = a; srcV[vi * 3 + 1] = a; srcV[vi * 3 + 2] = a;
      srcW[vi * 3] = 1; srcW[vi * 3 + 1] = 0; srcW[vi * 3 + 2] = 0;
      vi++;
    } else if (p.length >= 9) {
      let w0 = Number(p[3]), w1 = Number(p[4]), w2 = Number(p[5]);
      const ws = w0 + w1 + w2;
      if (ws > 1e-8) { w0 /= ws; w1 /= ws; w2 /= ws; }
      else { w0 = 1; w1 = 0; w2 = 0; }
      srcV[vi * 3] = Number(p[0]);
      srcV[vi * 3 + 1] = Number(p[1]);
      srcV[vi * 3 + 2] = Number(p[2]);
      srcW[vi * 3] = w0; srcW[vi * 3 + 1] = w1; srcW[vi * 3 + 2] = w2;
      offset[vi * 3] = Number(p[6]) * 0.1;
      offset[vi * 3 + 1] = Number(p[7]) * 0.1;
      offset[vi * 3 + 2] = Number(p[8]) * 0.1;
      vi++;
    } else {
      break;
    }
  }

  if (vi !== logicalVerts) {
    throw new Error(`parseMhcloHair(${name}): expected ${logicalVerts} bindings, parsed ${vi}`);
  }

  return {
    name,
    logicalVerts,
    uvMap: Uint32Array.from(uvMapList),
    uvs: Float32Array.from(uvList),
    indices: Uint32Array.from(idxList),
    rawObjPos: Float32Array.from(rawV),
    xScale,
    yScale,
    zScale,
    srcV,
    srcW,
    offset,
  };
}

export interface FitMhcloHairOptions {
  /** Optional stacked BodyField so long hanging hair clears clothing & plate armor. */
  field?: BodyField;
  /** Outward clearance from stacked body/cloth/armor in metres (default 0.006). */
  clearance?: number;
  /** Material channel (default `'hair'`). */
  materialKind?: HairMeshData['materialKind'];
}

/** Fit a parsed MakeHuman / MPFB2 `.mhclo` hair asset live onto any morphed MPFB body. */
export function fitMhcloHair(
  morph: MorphEvaluation,
  asset: MhcloHairAsset,
  opts: FitMhcloHairOptions = {},
): HairMeshData {
  const mesh = loadMpfbMesh();
  const P = morph.skinPositions;
  const baseP = mesh.base;
  const skull = buildSkullSampler(morph);

  const safeScale = (triple: [number, number, number], axis: 0 | 1 | 2): number => {
    const [v0, v1, refM] = triple;
    if (v0 < MPFB_SKIN_VERTS && v1 < MPFB_SKIN_VERTS && refM > 1e-6) {
      return Math.abs(P[v0 * 3 + axis] - P[v1 * 3 + axis]) / refM;
    }
    return morph.heightM / 1.666;
  };

  const xSize = safeScale(asset.xScale, 0);
  const ySize = safeScale(asset.yScale, 1);
  const zSize = safeScale(asset.zScale, 2);

  // Compute logical vertex positions via barycentric + axis-scaled offsets
  const nv = asset.logicalVerts;
  const logicalPos = new Float32Array(nv * 3);

  // Pre-cache head vertex list in case any .mhclo references helper vertices >= 13380
  let headVerts: number[] | null = null;
  const getHeadVerts = (): number[] => {
    if (headVerts) return headVerts;
    headVerts = [];
    for (let v = 0; v < mesh.regions.length; v++) {
      if (mesh.regions[v] === 1) headVerts.push(v);
    }
    return headVerts;
  };

  for (let v = 0; v < nv; v++) {
    const i3 = v * 3;
    let a = asset.srcV[i3];
    let b = asset.srcV[i3 + 1];
    let c = asset.srcV[i3 + 2];
    const w0 = asset.srcW[i3];
    const w1 = asset.srcW[i3 + 1];
    const w2 = asset.srcW[i3 + 2];

    if (a < MPFB_SKIN_VERTS && b < MPFB_SKIN_VERTS && c < MPFB_SKIN_VERTS) {
      logicalPos[i3] = w0 * P[a * 3] + w1 * P[b * 3] + w2 * P[c * 3] + asset.offset[i3] * xSize;
      logicalPos[i3 + 1] = w0 * P[a * 3 + 1] + w1 * P[b * 3 + 1] + w2 * P[c * 3 + 1] + asset.offset[i3 + 1] * ySize;
      logicalPos[i3 + 2] = w0 * P[a * 3 + 2] + w1 * P[b * 3 + 2] + w2 * P[c * 3 + 2] + asset.offset[i3 + 2] * zSize;
    } else {
      // Fallback for helper-hair indices >= 13380: bind via nearest neutral base head vertex + delta
      const rx = asset.rawObjPos[i3], ry = asset.rawObjPos[i3 + 1], rz = asset.rawObjPos[i3 + 2];
      let bestV = 0, bestD2 = Infinity;
      for (const hv of getHeadVerts()) {
        const dx = baseP[hv * 3] - rx, dy = baseP[hv * 3 + 1] - ry, dz = baseP[hv * 3 + 2] - rz;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < bestD2) { bestD2 = d2; bestV = hv; }
      }
      logicalPos[i3] = P[bestV * 3] + (rx - baseP[bestV * 3]) * xSize;
      logicalPos[i3 + 1] = P[bestV * 3 + 1] + (ry - baseP[bestV * 3 + 1]) * ySize;
      logicalPos[i3 + 2] = P[bestV * 3 + 2] + (rz - baseP[bestV * 3 + 2]) * zSize;
    }
  }

  // Optional BodyField collision push on hanging lower hair below nape so long .mhclo wigs clear armor/cloth
  const napeY = skull.jawY + skull.headH * 0.08;
  const shoulderY = (morph.landmarks.shoulderL[1] + morph.landmarks.shoulderR[1]) * 0.5;
  if (opts.field) {
    const clear = opts.clearance ?? 0.006;
    const sBuf = [0, 0, 0, 0];
    const fBuf = [0, 0, 0, 0];
    for (let v = 0; v < nv; v++) {
      const y = logicalPos[v * 3 + 1];
      if (y > napeY) continue;
      const x = logicalPos[v * 3], z = logicalPos[v * 3 + 2];
      if (!opts.field.sample(x, y, z, sBuf)) continue;
      opts.field.sample(x, y, z, fBuf, opts.field.F);
      const comp = sBuf[0] - fBuf[0];
      if (comp < clear) {
        const push = clear - comp;
        logicalPos[v * 3] += sBuf[1] * push;
        logicalPos[v * 3 + 1] += sBuf[2] * push;
        logicalPos[v * 3 + 2] += sBuf[3] * push;
      }
    }
  }

  // Expand to UV-split render vertices with smooth normals, neutral vertex colors, and height-blended torso skinning
  const rv = asset.uvMap.length;
  const positions = new Float32Array(rv * 3);
  const colors = new Float32Array(rv * 3);
  const torsoBlend = new Float32Array(rv);

  for (let r = 0; r < rv; r++) {
    const lv = asset.uvMap[r];
    const x = logicalPos[lv * 3], y = logicalPos[lv * 3 + 1], z = logicalPos[lv * 3 + 2];
    positions[r * 3] = x;
    positions[r * 3 + 1] = y;
    positions[r * 3 + 2] = z;
    // Subtle vertical tonal gradient (root depth -> lighter mid-shaft)
    const shade = 0.88 + 0.14 * smoothstep(skull.crownY, skull.jawY - 0.12, y);
    colors[r * 3] = shade; colors[r * 3 + 1] = shade; colors[r * 3 + 2] = shade;
    torsoBlend[r] = smoothstep(napeY + 0.02, shoulderY - 0.06, y) * 0.78;
  }

  const normals = computeSmoothNormals(positions, asset.indices);
  return {
    name: asset.name,
    materialKind: opts.materialKind ?? 'hair',
    positions,
    normals,
    uvs: Float32Array.from(asset.uvs),
    colors,
    indices: Uint32Array.from(asset.indices),
    torsoBlend,
  };
}

// ── 2. External Sculpted `.obj` Wig Fitter (Track 2 Parity) ──────────────────

export interface FitExternalWigOptions {
  name?: string;
  /** Auto-scale and translate raw wig mesh to match the morphed MPFB skull box (default true). */
  autoAlign?: boolean;
  /** Optional stacked BodyField so hanging parts of the wig clear clothes & plate pauldrons. */
  field?: BodyField;
  /** Minimum outward clearance from skull & body/armor in metres (default 0.005). */
  clearance?: number;
  /** Uniform extra scale multiplier after skull alignment (default 1.0). */
  scaleMultiplier?: number;
  /** Material channel (default `'hair'`). */
  materialKind?: HairMeshData['materialKind'];
}

/**
 * Fit an external sculpted `.obj` wig (string or `RawExternalMesh`) onto any
 * morphed MPFB head with automatic skull alignment, scalp/BodyField clearance,
 * smooth normals, and `head -> neck_01 -> spine_03` skinning blend.
 */
export function fitExternalWig(
  morph: MorphEvaluation,
  source: string | RawExternalMesh,
  opts: FitExternalWigOptions = {},
): HairMeshData {
  const raw: RawExternalMesh = typeof source === 'string'
    ? parseObjMesh(source, opts.name ?? 'hair.external')
    : source;

  const skull = buildSkullSampler(morph);
  const nv = raw.positions.length / 3;
  const positions = Float32Array.from(raw.positions);

  if (opts.autoAlign !== false && nv > 0) {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let i = 0; i < nv; i++) {
      const x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (z < z0) z0 = z; if (z > z1) z1 = z;
    }
    const rawW = Math.max(1e-4, x1 - x0);
    const rawD = Math.max(1e-4, z1 - z0);
    // Align width/depth to the morphed skull diameter (+14% sculpted hair loft) and anchor crown top
    const targetW = skull.headW * 2.18;
    const targetD = skull.headD * 2.12;
    const sMul = opts.scaleMultiplier ?? 1.0;
    const sx = (targetW / rawW) * sMul;
    const sz = (targetD / rawD) * sMul;
    const sy = 0.5 * (sx + sz);

    const rawCx = 0.5 * (x0 + x1);
    const rawCz = 0.5 * (z0 + z1);
    const targetCrownY = skull.crownY + 0.016 * (skull.headH / 0.22);

    for (let i = 0; i < nv; i++) {
      positions[i * 3] = skull.cx + (positions[i * 3] - rawCx) * sx;
      positions[i * 3 + 1] = targetCrownY + (positions[i * 3 + 1] - y1) * sy;
      positions[i * 3 + 2] = skull.cz + (positions[i * 3 + 2] - rawCz) * sz;
    }
  }

  // Push any penetrating vertices cleanly outside the morphed skull & stacked BodyField
  const clear = opts.clearance ?? 0.005;
  const sBuf = [0, 0, 0, 0];
  const fBuf = [0, 0, 0, 0];
  for (let i = 0; i < nv; i++) {
    let x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
    if (y > skull.jawY - 0.02) {
      const dx = x - skull.cx, dy = y - skull.cy, dz = z - skull.cz;
      const r = Math.hypot(dx, dy, dz) || 1e-6;
      const az = Math.atan2(dx, dz);
      const el = Math.asin(Math.max(-1, Math.min(1, dy / r)));
      const minR = skull.radiusAt(az, el) + clear;
      if (r < minR) {
        const sc = minR / r;
        x = skull.cx + dx * sc;
        y = skull.cy + dy * sc;
        z = skull.cz + dz * sc;
      }
    }
    if (opts.field && opts.field.sample(x, y, z, sBuf)) {
      opts.field.sample(x, y, z, fBuf, opts.field.F);
      const comp = sBuf[0] - fBuf[0];
      if (comp < clear) {
        const push = clear - comp;
        x += sBuf[1] * push;
        y += sBuf[2] * push;
        z += sBuf[3] * push;
      }
    }
    positions[i * 3] = x;
    positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = z;
  }

  const uvs = raw.uvs && raw.uvs.length === nv * 2 ? Float32Array.from(raw.uvs) : new Float32Array(nv * 2);
  if (!raw.uvs || raw.uvs.length !== nv * 2) {
    for (let i = 0; i < nv; i++) {
      const x = positions[i * 3] - skull.cx;
      const y = positions[i * 3 + 1];
      const z = positions[i * 3 + 2] - skull.cz;
      uvs[i * 2] = (Math.atan2(x, z) + Math.PI) / (Math.PI * 2);
      uvs[i * 2 + 1] = clamp01((skull.crownY - y) / Math.max(0.15, skull.headH * 1.4));
    }
  }

  const napeY = skull.jawY + skull.headH * 0.08;
  const shoulderY = (morph.landmarks.shoulderL[1] + morph.landmarks.shoulderR[1]) * 0.5;
  const colors = new Float32Array(nv * 3);
  const torsoBlend = new Float32Array(nv);
  for (let i = 0; i < nv; i++) {
    const y = positions[i * 3 + 1];
    const shade = 0.88 + 0.14 * smoothstep(skull.crownY, skull.jawY - 0.12, y);
    colors[i * 3] = shade; colors[i * 3 + 1] = shade; colors[i * 3 + 2] = shade;
    torsoBlend[i] = smoothstep(napeY + 0.02, shoulderY - 0.06, y) * 0.78;
  }

  const normals = computeSmoothNormals(positions, raw.indices);
  return {
    name: opts.name ?? raw.name,
    materialKind: opts.materialKind ?? 'hair',
    positions,
    normals,
    uvs,
    colors,
    indices: Uint32Array.from(raw.indices),
    torsoBlend,
  };
}
