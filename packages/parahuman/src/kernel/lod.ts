/**
 * Multi-resolution LOD geometry builders for the MPFB morph kernel:
 *
 * - `low`    — Pre-exported official CC0 MakeHuman/MPFB2 low-poly quad proxy
 *              (`male1591` / `female1605`, ~3.1k tris) driven live via exact
 *              `.proxy` barycentric + axis-scaled offset transfer from the
 *              morphed 13,380-vert cage and top-8 normalized bone weights.
 * - `medium` — Canonical 13,380-vert / 13,378-quad (26,756-tri) HM08 body mesh.
 * - `high`   — True 1-level Catmull-Clark subdivision of the watertight
 *              13,378-quad HM08 topology (53,512 quads / 107,024 tris), with
 *              cached static quad/edge stencils, seam-preserving UV subdivision,
 *              watertight smooth normals, and top-8 normalized skin weights.
 */
import { BufferAttribute, BufferGeometry } from 'three';
import type { HumanParams } from '../params';
import type { HumanQuality } from '../surfaces';
import { loadMpfbLowProxy, loadMpfbMesh, type UnpackedLowProxyVariant } from './pack-reader';
import type { FittedMpfbSkeleton } from './rig';
import type { MorphEvaluation } from './types';

function computeAreaWeightedNormals(
  positions: Float32Array,
  tris: Uint16Array | Uint32Array,
  vertCount: number,
): Float32Array {
  const normals = new Float32Array(vertCount * 3);
  for (let t = 0; t < tris.length; t += 3) {
    const a = tris[t] * 3;
    const b = tris[t + 1] * 3;
    const c = tris[t + 2] * 3;
    const abx = positions[b] - positions[a];
    const aby = positions[b + 1] - positions[a + 1];
    const abz = positions[b + 2] - positions[a + 2];
    const acx = positions[c] - positions[a];
    const acy = positions[c + 1] - positions[a + 1];
    const acz = positions[c + 2] - positions[a + 2];
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    normals[a] += nx; normals[a + 1] += ny; normals[a + 2] += nz;
    normals[b] += nx; normals[b + 1] += ny; normals[b + 2] += nz;
    normals[c] += nx; normals[c + 1] += ny; normals[c + 2] += nz;
  }
  for (let v = 0; v < vertCount; v++) {
    const i = v * 3;
    const len = Math.hypot(normals[i], normals[i + 1], normals[i + 2]);
    if (len > 1e-12) {
      normals[i] /= len;
      normals[i + 1] /= len;
      normals[i + 2] /= len;
    } else {
      normals[i] = 0;
      normals[i + 1] = 1;
      normals[i + 2] = 0;
    }
  }
  return normals;
}

/** Scratch buffers for top-8 skin weight blending (zero per-vertex heap allocations). */
const accBone = new Int32Array(32);
const accWeight = new Float32Array(32);

function blendTop8Weights(
  srcVerts: readonly number[],
  srcWeights: readonly number[],
  skinIdx8: Uint16Array,
  skinW8: Float32Array,
  outIdx8: Uint16Array,
  outW8: Float32Array,
  outVertex: number,
): void {
  let count = 0;
  for (let s = 0; s < srcVerts.length; s++) {
    const sw = srcWeights[s];
    if (sw <= 1e-7) continue;
    const base = srcVerts[s] * 8;
    for (let k = 0; k < 8; k++) {
      const bw = skinW8[base + k] * sw;
      if (bw <= 1e-7) continue;
      const bi = skinIdx8[base + k];
      let found = -1;
      for (let m = 0; m < count; m++) {
        if (accBone[m] === bi) {
          found = m;
          break;
        }
      }
      if (found >= 0) {
        accWeight[found] += bw;
      } else if (count < 32) {
        accBone[count] = bi;
        accWeight[count] = bw;
        count++;
      }
    }
  }

  // Insertion-sort descending by weight (count <= 32, typically 4..12)
  for (let i = 1; i < count; i++) {
    const b = accBone[i];
    const w = accWeight[i];
    let j = i - 1;
    while (j >= 0 && accWeight[j] < w) {
      accBone[j + 1] = accBone[j];
      accWeight[j + 1] = accWeight[j];
      j--;
    }
    accBone[j + 1] = b;
    accWeight[j + 1] = w;
  }

  const keep = Math.min(8, count);
  let sum = 0;
  for (let k = 0; k < keep; k++) sum += accWeight[k];

  const dst = outVertex * 8;
  if (keep === 0 || sum <= 1e-9) {
    outIdx8[dst] = 0;
    outW8[dst] = 1;
    for (let k = 1; k < 8; k++) {
      outIdx8[dst + k] = 0;
      outW8[dst + k] = 0;
    }
    return;
  }

  const inv = 1 / sum;
  for (let k = 0; k < 8; k++) {
    if (k < keep) {
      outIdx8[dst + k] = accBone[k];
      outW8[dst + k] = accWeight[k] * inv;
    } else {
      outIdx8[dst + k] = 0;
      outW8[dst + k] = 0;
    }
  }
}

function assembleSkinnedGeometry(
  renderVerts: number,
  uvMap: Uint16Array | Uint32Array,
  skinPositions: Float32Array,
  skinNormals: Float32Array,
  uv: Float32Array,
  tri: Uint16Array | Uint32Array,
  skinIdx8: Uint16Array,
  skinW8: Float32Array,
  skinRegions: Uint8Array,
): BufferGeometry {
  const renderPos = new Float32Array(renderVerts * 3);
  const renderNrm = new Float32Array(renderVerts * 3);
  const idx0 = new Uint16Array(renderVerts * 4);
  const w0 = new Float32Array(renderVerts * 4);
  const idx1 = new Uint16Array(renderVerts * 4);
  const w1 = new Float32Array(renderVerts * 4);
  const renderRegions = new Uint8Array(renderVerts);

  for (let r = 0; r < renderVerts; r++) {
    const s = uvMap[r];
    renderPos[r * 3] = skinPositions[s * 3];
    renderPos[r * 3 + 1] = skinPositions[s * 3 + 1];
    renderPos[r * 3 + 2] = skinPositions[s * 3 + 2];
    renderNrm[r * 3] = skinNormals[s * 3];
    renderNrm[r * 3 + 1] = skinNormals[s * 3 + 1];
    renderNrm[r * 3 + 2] = skinNormals[s * 3 + 2];
    renderRegions[r] = skinRegions[s];
    for (let j = 0; j < 4; j++) {
      idx0[r * 4 + j] = skinIdx8[s * 8 + j];
      w0[r * 4 + j] = skinW8[s * 8 + j];
      idx1[r * 4 + j] = skinIdx8[s * 8 + 4 + j];
      w1[r * 4 + j] = skinW8[s * 8 + 4 + j];
    }
  }

  const geom = new BufferGeometry();
  geom.setAttribute('position', new BufferAttribute(renderPos, 3));
  geom.setAttribute('normal', new BufferAttribute(renderNrm, 3));
  geom.setAttribute('uv', new BufferAttribute(Float32Array.from(uv), 2));
  geom.setIndex(
    tri instanceof Uint32Array
      ? new BufferAttribute(Uint32Array.from(tri), 1)
      : new BufferAttribute(Uint16Array.from(tri), 1),
  );
  geom.setAttribute('skinIndex', new BufferAttribute(idx0, 4));
  geom.setAttribute('skinWeight', new BufferAttribute(w0, 4));
  geom.setAttribute('JOINTS_1', new BufferAttribute(idx1, 4));
  geom.setAttribute('WEIGHTS_1', new BufferAttribute(w1, 4));
  geom.userData.mpfbRegions = renderRegions;
  geom.computeBoundingSphere();
  geom.computeBoundingBox();
  return geom;
}

/** Build the canonical `medium` 13,380-vert / 26,756-tri HM08 body geometry. */
function buildMediumSkinGeometry(morph: MorphEvaluation, fitted: FittedMpfbSkeleton): BufferGeometry {
  const mesh = loadMpfbMesh();
  const rv = mesh.renderVerts;
  const geom = new BufferGeometry();
  geom.setAttribute('position', new BufferAttribute(morph.renderPositions, 3));
  geom.setAttribute('normal', new BufferAttribute(morph.renderNormals, 3));
  geom.setAttribute('uv', new BufferAttribute(Float32Array.from(mesh.uv), 2));
  geom.setIndex(new BufferAttribute(Uint16Array.from(mesh.tri), 1));

  const idx0 = new Uint16Array(rv * 4);
  const w0 = new Float32Array(rv * 4);
  const idx1 = new Uint16Array(rv * 4);
  const w1 = new Float32Array(rv * 4);
  const renderRegions = new Uint8Array(rv);
  const { uvMap, regions } = mesh;
  for (let r = 0; r < rv; r++) {
    const s = uvMap[r];
    renderRegions[r] = regions[s];
    for (let j = 0; j < 4; j++) {
      idx0[r * 4 + j] = fitted.skinIdx8[s * 8 + j];
      w0[r * 4 + j] = fitted.skinW8[s * 8 + j];
      idx1[r * 4 + j] = fitted.skinIdx8[s * 8 + 4 + j];
      w1[r * 4 + j] = fitted.skinW8[s * 8 + 4 + j];
    }
  }
  geom.setAttribute('skinIndex', new BufferAttribute(idx0, 4));
  geom.setAttribute('skinWeight', new BufferAttribute(w0, 4));
  geom.setAttribute('JOINTS_1', new BufferAttribute(idx1, 4));
  geom.setAttribute('WEIGHTS_1', new BufferAttribute(w1, 4));
  geom.userData.mpfbRegions = renderRegions;
  geom.computeBoundingSphere();
  geom.computeBoundingBox();
  return geom;
}

/** Build the pre-exported CC0 MPFB2 `low` proxy (~3.1k tris) from morphed cage positions. */
function buildLowSkinGeometry(
  morph: MorphEvaluation,
  fitted: FittedMpfbSkeleton,
  params: HumanParams,
): BufferGeometry {
  const pack = loadMpfbLowProxy();
  const useFemale = fitted.breastInfluence > 0.25 || params['body.gender'] < 0.45;
  const proxy: UnpackedLowProxyVariant = useFemale ? pack.female : pack.male;

  const P = morph.skinPositions;
  const nv = proxy.skinVerts;
  const xSize = Math.abs(P[proxy.xScale[0] * 3] - P[proxy.xScale[1] * 3]) / proxy.xScale[2];
  const ySize = Math.abs(P[proxy.yScale[0] * 3 + 1] - P[proxy.yScale[1] * 3 + 1]) / proxy.yScale[2];
  const zSize = Math.abs(P[proxy.zScale[0] * 3 + 2] - P[proxy.zScale[1] * 3 + 2]) / proxy.zScale[2];

  const pos = new Float32Array(nv * 3);
  const skinIdx8 = new Uint16Array(nv * 8);
  const skinW8 = new Float32Array(nv * 8);

  const srcVArr: [number, number, number] = [0, 0, 0];
  const srcWArr: [number, number, number] = [0, 0, 0];

  for (let v = 0; v < nv; v++) {
    const i3 = v * 3;
    const a = proxy.srcV[i3];
    const b = proxy.srcV[i3 + 1];
    const c = proxy.srcV[i3 + 2];
    const w0 = proxy.srcW[i3];
    const w1 = proxy.srcW[i3 + 1];
    const w2 = proxy.srcW[i3 + 2];

    pos[i3] = w0 * P[a * 3] + w1 * P[b * 3] + w2 * P[c * 3] + proxy.offset[i3] * xSize;
    pos[i3 + 1] = w0 * P[a * 3 + 1] + w1 * P[b * 3 + 1] + w2 * P[c * 3 + 1] + proxy.offset[i3 + 1] * ySize;
    pos[i3 + 2] = w0 * P[a * 3 + 2] + w1 * P[b * 3 + 2] + w2 * P[c * 3 + 2] + proxy.offset[i3 + 2] * zSize;

    srcVArr[0] = a; srcVArr[1] = b; srcVArr[2] = c;
    srcWArr[0] = w0; srcWArr[1] = w1; srcWArr[2] = w2;
    blendTop8Weights(srcVArr, srcWArr, fitted.skinIdx8, fitted.skinW8, skinIdx8, skinW8, v);
  }

  // Keep feet cleanly seated on y = 0 (proxy soles can differ from fine toes by ~1-2 mm)
  let minY = Infinity;
  for (let v = 0; v < nv; v++) {
    const reg = proxy.regions[v];
    if ((reg === 9 || reg === 10) && pos[v * 3 + 1] < minY) minY = pos[v * 3 + 1];
  }
  if (Number.isFinite(minY) && Math.abs(minY) < 0.015) {
    for (let v = 0; v < nv; v++) pos[v * 3 + 1] -= minY;
  }

  const normals = computeAreaWeightedNormals(pos, proxy.skinTri, nv);
  return assembleSkinnedGeometry(
    proxy.renderVerts,
    proxy.uvMap,
    pos,
    normals,
    proxy.uv,
    proxy.tri,
    skinIdx8,
    skinW8,
    proxy.regions,
  );
}

/** Precomputed static 1-level Catmull-Clark topology for the 13,378-quad HM08 body mesh. */
interface CatmullClarkPlan {
  origSkinVerts: number;
  numQuads: number;
  numSkinEdges: number;
  subSkinVerts: number;
  subRenderVerts: number;
  /** Skin quads [a, b, c, d] * numQuads */
  skinQuads: Uint16Array;
  /** Skin edge endpoints [u, v] * numSkinEdges */
  edgeVerts: Uint16Array;
  /** Two incident quad indices [q0, q1] * numSkinEdges (guaranteed closed 2-manifold) */
  edgeQuads: Uint16Array;
  /** Valence of each original skin vertex */
  valence: Uint8Array;
  /** Subdivided skin triangles (107,024 * 3) for watertight smooth normals */
  subSkinTri: Uint32Array;
  /** Subdivided render triangles (107,024 * 3) */
  subRenderTri: Uint32Array;
  /** Map from subdivided render vertex -> subdivided skin vertex */
  subUvMap: Uint32Array;
  /** Subdivided UV coordinates (seam-preserving midpoint interpolation) */
  subUv: Float32Array;
  /** Subdivided region labels per skin vertex */
  subRegions: Uint8Array;
}

let cachedCCPlan: CatmullClarkPlan | null = null;

function getCatmullClarkPlan(): CatmullClarkPlan {
  if (cachedCCPlan) return cachedCCPlan;
  const mesh = loadMpfbMesh();
  const nOrig = mesh.skinVerts;
  const nQuads = mesh.triangles / 2;
  const skinQuads = new Uint16Array(nQuads * 4);
  const renderQuads = new Uint16Array(nQuads * 4);

  // Reconstruct exact 13,378 quads from consecutive triangle pairs (a,b,c) + (a,c,d)
  for (let q = 0; q < nQuads; q++) {
    const t = q * 6;
    skinQuads[q * 4] = mesh.skinTri[t];
    skinQuads[q * 4 + 1] = mesh.skinTri[t + 1];
    skinQuads[q * 4 + 2] = mesh.skinTri[t + 2];
    skinQuads[q * 4 + 3] = mesh.skinTri[t + 5];

    renderQuads[q * 4] = mesh.tri[t];
    renderQuads[q * 4 + 1] = mesh.tri[t + 1];
    renderQuads[q * 4 + 2] = mesh.tri[t + 2];
    renderQuads[q * 4 + 3] = mesh.tri[t + 5];
  }

  // Build skin edges and valence
  const skinEdgeMap = new Map<number, number>();
  const edgeVertsList: number[] = [];
  const edgeQuadsList: number[] = [];
  const valence = new Uint8Array(nOrig);
  const quadSkinEdges = new Uint32Array(nQuads * 4);

  const getSkinEdge = (u: number, v: number, q: number): number => {
    const lo = u < v ? u : v;
    const hi = u < v ? v : u;
    const key = lo * 16384 + hi;
    const existing = skinEdgeMap.get(key);
    if (existing !== undefined) {
      edgeQuadsList[existing * 2 + 1] = q;
      return existing;
    }
    const id = edgeVertsList.length / 2;
    skinEdgeMap.set(key, id);
    edgeVertsList.push(lo, hi);
    edgeQuadsList.push(q, q);
    return id;
  };

  for (let q = 0; q < nQuads; q++) {
    const a = skinQuads[q * 4];
    const b = skinQuads[q * 4 + 1];
    const c = skinQuads[q * 4 + 2];
    const d = skinQuads[q * 4 + 3];
    valence[a]++; valence[b]++; valence[c]++; valence[d]++;
    quadSkinEdges[q * 4] = getSkinEdge(a, b, q);
    quadSkinEdges[q * 4 + 1] = getSkinEdge(b, c, q);
    quadSkinEdges[q * 4 + 2] = getSkinEdge(c, d, q);
    quadSkinEdges[q * 4 + 3] = getSkinEdge(d, a, q);
  }

  const numSkinEdges = edgeVertsList.length / 2;
  const edgeVerts = Uint16Array.from(edgeVertsList);
  const edgeQuads = Uint16Array.from(edgeQuadsList);
  const faceBase = nOrig;
  const edgeBase = nOrig + nQuads;
  const subSkinVerts = edgeBase + numSkinEdges;

  // Subdivided skin triangles (4 sub-quads = 8 tris per original quad)
  const subSkinTri = new Uint32Array(nQuads * 24);
  for (let q = 0; q < nQuads; q++) {
    const s0 = skinQuads[q * 4];
    const s1 = skinQuads[q * 4 + 1];
    const s2 = skinQuads[q * 4 + 2];
    const s3 = skinQuads[q * 4 + 3];
    const sf = faceBase + q;
    const se01 = edgeBase + quadSkinEdges[q * 4];
    const se12 = edgeBase + quadSkinEdges[q * 4 + 1];
    const se23 = edgeBase + quadSkinEdges[q * 4 + 2];
    const se30 = edgeBase + quadSkinEdges[q * 4 + 3];
    const o = q * 24;
    // Sub-quad 0: (s0, se01, sf, se30)
    subSkinTri[o] = s0; subSkinTri[o + 1] = se01; subSkinTri[o + 2] = sf;
    subSkinTri[o + 3] = s0; subSkinTri[o + 4] = sf; subSkinTri[o + 5] = se30;
    // Sub-quad 1: (se01, s1, se12, sf)
    subSkinTri[o + 6] = se01; subSkinTri[o + 7] = s1; subSkinTri[o + 8] = se12;
    subSkinTri[o + 9] = se01; subSkinTri[o + 10] = se12; subSkinTri[o + 11] = sf;
    // Sub-quad 2: (sf, se12, s2, se23)
    subSkinTri[o + 12] = sf; subSkinTri[o + 13] = se12; subSkinTri[o + 14] = s2;
    subSkinTri[o + 15] = sf; subSkinTri[o + 16] = s2; subSkinTri[o + 17] = se23;
    // Sub-quad 3: (se30, sf, se23, s3)
    subSkinTri[o + 18] = se30; subSkinTri[o + 19] = sf; subSkinTri[o + 20] = se23;
    subSkinTri[o + 21] = se30; subSkinTri[o + 22] = se23; subSkinTri[o + 23] = s3;
  }

  // Subdivided render vertices & UVs (keeping UV seams crisp!)
  const nOrigR = mesh.renderVerts;
  const subUvMapList: number[] = [];
  const subUvList: number[] = [];
  for (let r = 0; r < nOrigR; r++) {
    subUvMapList.push(mesh.uvMap[r]);
    subUvList.push(mesh.uv[r * 2], mesh.uv[r * 2 + 1]);
  }
  const renderFaceBase = subUvMapList.length;
  for (let q = 0; q < nQuads; q++) {
    const r0 = renderQuads[q * 4];
    const r1 = renderQuads[q * 4 + 1];
    const r2 = renderQuads[q * 4 + 2];
    const r3 = renderQuads[q * 4 + 3];
    subUvMapList.push(faceBase + q);
    subUvList.push(
      (mesh.uv[r0 * 2] + mesh.uv[r1 * 2] + mesh.uv[r2 * 2] + mesh.uv[r3 * 2]) * 0.25,
      (mesh.uv[r0 * 2 + 1] + mesh.uv[r1 * 2 + 1] + mesh.uv[r2 * 2 + 1] + mesh.uv[r3 * 2 + 1]) * 0.25,
    );
  }

  const renderEdgeMap = new Map<number, number>();
  const getRenderEdge = (ra: number, rb: number, skinEdgeId: number): number => {
    const lo = ra < rb ? ra : rb;
    const hi = ra < rb ? rb : ra;
    const key = lo * 32768 + hi;
    const existing = renderEdgeMap.get(key);
    if (existing !== undefined) return existing;
    const id = subUvMapList.length;
    renderEdgeMap.set(key, id);
    subUvMapList.push(edgeBase + skinEdgeId);
    subUvList.push(
      (mesh.uv[lo * 2] + mesh.uv[hi * 2]) * 0.5,
      (mesh.uv[lo * 2 + 1] + mesh.uv[hi * 2 + 1]) * 0.5,
    );
    return id;
  };

  const subRenderTri = new Uint32Array(nQuads * 24);
  for (let q = 0; q < nQuads; q++) {
    const r0 = renderQuads[q * 4];
    const r1 = renderQuads[q * 4 + 1];
    const r2 = renderQuads[q * 4 + 2];
    const r3 = renderQuads[q * 4 + 3];
    const rf = renderFaceBase + q;
    const re01 = getRenderEdge(r0, r1, quadSkinEdges[q * 4]);
    const re12 = getRenderEdge(r1, r2, quadSkinEdges[q * 4 + 1]);
    const re23 = getRenderEdge(r2, r3, quadSkinEdges[q * 4 + 2]);
    const re30 = getRenderEdge(r3, r0, quadSkinEdges[q * 4 + 3]);
    const o = q * 24;
    subRenderTri[o] = r0; subRenderTri[o + 1] = re01; subRenderTri[o + 2] = rf;
    subRenderTri[o + 3] = r0; subRenderTri[o + 4] = rf; subRenderTri[o + 5] = re30;
    subRenderTri[o + 6] = re01; subRenderTri[o + 7] = r1; subRenderTri[o + 8] = re12;
    subRenderTri[o + 9] = re01; subRenderTri[o + 10] = re12; subRenderTri[o + 11] = rf;
    subRenderTri[o + 12] = rf; subRenderTri[o + 13] = re12; subRenderTri[o + 14] = r2;
    subRenderTri[o + 15] = rf; subRenderTri[o + 16] = r2; subRenderTri[o + 17] = re23;
    subRenderTri[o + 18] = re30; subRenderTri[o + 19] = rf; subRenderTri[o + 20] = re23;
    subRenderTri[o + 21] = re30; subRenderTri[o + 22] = re23; subRenderTri[o + 23] = r3;
  }

  // Subdivided region labels (preserve foot regions 9/10 for groundSoles)
  const subRegions = new Uint8Array(subSkinVerts);
  subRegions.set(mesh.regions, 0);
  for (let q = 0; q < nQuads; q++) {
    const rA = mesh.regions[skinQuads[q * 4]];
    const rB = mesh.regions[skinQuads[q * 4 + 1]];
    const rC = mesh.regions[skinQuads[q * 4 + 2]];
    const rD = mesh.regions[skinQuads[q * 4 + 3]];
    subRegions[faceBase + q] =
      rA === 9 || rB === 9 || rC === 9 || rD === 9
        ? 9
        : rA === 10 || rB === 10 || rC === 10 || rD === 10
          ? 10
          : rA;
  }
  for (let e = 0; e < numSkinEdges; e++) {
    const rU = mesh.regions[edgeVerts[e * 2]];
    const rV = mesh.regions[edgeVerts[e * 2 + 1]];
    subRegions[edgeBase + e] = rU === 9 || rV === 9 ? 9 : rU === 10 || rV === 10 ? 10 : rU;
  }

  cachedCCPlan = {
    origSkinVerts: nOrig,
    numQuads: nQuads,
    numSkinEdges,
    subSkinVerts,
    subRenderVerts: subUvMapList.length,
    skinQuads,
    edgeVerts,
    edgeQuads,
    valence,
    subSkinTri,
    subRenderTri,
    subUvMap: Uint32Array.from(subUvMapList),
    subUv: Float32Array.from(subUvList),
    subRegions,
  };
  return cachedCCPlan;
}

/** Build the 1-level Catmull-Clark subdivided `high` body geometry (~107k tris). */
function buildHighSkinGeometry(morph: MorphEvaluation, fitted: FittedMpfbSkeleton): BufferGeometry {
  const plan = getCatmullClarkPlan();
  const P = morph.skinPositions;
  const nOrig = plan.origSkinVerts;
  const nQuads = plan.numQuads;
  const nEdges = plan.numSkinEdges;
  const faceBase = nOrig;
  const edgeBase = nOrig + nQuads;

  const pos = new Float32Array(plan.subSkinVerts * 3);

  // 1. Face points F[q] = (a + b + c + d) / 4
  const sumF = new Float32Array(nOrig * 3);
  for (let q = 0; q < nQuads; q++) {
    const a = plan.skinQuads[q * 4];
    const b = plan.skinQuads[q * 4 + 1];
    const c = plan.skinQuads[q * 4 + 2];
    const d = plan.skinQuads[q * 4 + 3];
    const fx = (P[a * 3] + P[b * 3] + P[c * 3] + P[d * 3]) * 0.25;
    const fy = (P[a * 3 + 1] + P[b * 3 + 1] + P[c * 3 + 1] + P[d * 3 + 1]) * 0.25;
    const fz = (P[a * 3 + 2] + P[b * 3 + 2] + P[c * 3 + 2] + P[d * 3 + 2]) * 0.25;
    const fi = (faceBase + q) * 3;
    pos[fi] = fx; pos[fi + 1] = fy; pos[fi + 2] = fz;
    sumF[a * 3] += fx; sumF[a * 3 + 1] += fy; sumF[a * 3 + 2] += fz;
    sumF[b * 3] += fx; sumF[b * 3 + 1] += fy; sumF[b * 3 + 2] += fz;
    sumF[c * 3] += fx; sumF[c * 3 + 1] += fy; sumF[c * 3 + 2] += fz;
    sumF[d * 3] += fx; sumF[d * 3 + 1] += fy; sumF[d * 3 + 2] += fz;
  }

  // 2. Edge points E[e] = (P[u] + P[v] + F[q0] + F[q1]) / 4, and accumulate edge midpoints for V'
  const sumM = new Float32Array(nOrig * 3);
  for (let e = 0; e < nEdges; e++) {
    const u = plan.edgeVerts[e * 2];
    const v = plan.edgeVerts[e * 2 + 1];
    const q0 = plan.edgeQuads[e * 2];
    const q1 = plan.edgeQuads[e * 2 + 1];
    const mx = (P[u * 3] + P[v * 3]) * 0.5;
    const my = (P[u * 3 + 1] + P[v * 3 + 1]) * 0.5;
    const mz = (P[u * 3 + 2] + P[v * 3 + 2]) * 0.5;
    sumM[u * 3] += mx; sumM[u * 3 + 1] += my; sumM[u * 3 + 2] += mz;
    sumM[v * 3] += mx; sumM[v * 3 + 1] += my; sumM[v * 3 + 2] += mz;

    const f0 = (faceBase + q0) * 3;
    const f1 = (faceBase + q1) * 3;
    const ei = (edgeBase + e) * 3;
    pos[ei] = (P[u * 3] + P[v * 3] + pos[f0] + pos[f1]) * 0.25;
    pos[ei + 1] = (P[u * 3 + 1] + P[v * 3 + 1] + pos[f0 + 1] + pos[f1 + 1]) * 0.25;
    pos[ei + 2] = (P[u * 3 + 2] + P[v * 3 + 2] + pos[f0 + 2] + pos[f1 + 2]) * 0.25;
  }

  // 3. Updated original vertices V'[v] = (avgF + 2*avgM + (n - 3)*P[v]) / n
  for (let v = 0; v < nOrig; v++) {
    const n = plan.valence[v];
    const i = v * 3;
    if (n >= 3) {
      const invN = 1 / n;
      const invN2 = invN * invN;
      const keep = (n - 3) * invN;
      pos[i] = sumF[i] * invN2 + 2 * sumM[i] * invN2 + keep * P[i];
      pos[i + 1] = sumF[i + 1] * invN2 + 2 * sumM[i + 1] * invN2 + keep * P[i + 1];
      pos[i + 2] = sumF[i + 2] * invN2 + 2 * sumM[i + 2] * invN2 + keep * P[i + 2];
    } else {
      pos[i] = P[i]; pos[i + 1] = P[i + 1]; pos[i + 2] = P[i + 2];
    }
  }

  // Keep feet cleanly seated on y = 0 (Catmull-Clark rounds convex sole tips by ~0.5-1 mm)
  let minY = Infinity;
  for (let v = 0; v < plan.subSkinVerts; v++) {
    const reg = plan.subRegions[v];
    if ((reg === 9 || reg === 10) && pos[v * 3 + 1] < minY) minY = pos[v * 3 + 1];
  }
  if (Number.isFinite(minY) && Math.abs(minY) < 0.01) {
    for (let v = 0; v < plan.subSkinVerts; v++) pos[v * 3 + 1] -= minY;
  }

  // 4. Interpolate 8-bone skin weights onto subdivided skin vertices
  const skinIdx8 = new Uint16Array(plan.subSkinVerts * 8);
  const skinW8 = new Float32Array(plan.subSkinVerts * 8);
  // Original vertices keep exact weights
  skinIdx8.set(fitted.skinIdx8, 0);
  skinW8.set(fitted.skinW8, 0);
  // Face points blend 4 corners equally
  const quadVerts: [number, number, number, number] = [0, 0, 0, 0];
  const quadW: readonly [number, number, number, number] = [0.25, 0.25, 0.25, 0.25];
  for (let q = 0; q < nQuads; q++) {
    quadVerts[0] = plan.skinQuads[q * 4];
    quadVerts[1] = plan.skinQuads[q * 4 + 1];
    quadVerts[2] = plan.skinQuads[q * 4 + 2];
    quadVerts[3] = plan.skinQuads[q * 4 + 3];
    blendTop8Weights(quadVerts, quadW, fitted.skinIdx8, fitted.skinW8, skinIdx8, skinW8, faceBase + q);
  }
  // Edge points blend 2 endpoints equally
  const edgePair: [number, number] = [0, 0];
  const edgeW: readonly [number, number] = [0.5, 0.5];
  for (let e = 0; e < nEdges; e++) {
    edgePair[0] = plan.edgeVerts[e * 2];
    edgePair[1] = plan.edgeVerts[e * 2 + 1];
    blendTop8Weights(edgePair, edgeW, fitted.skinIdx8, fitted.skinW8, skinIdx8, skinW8, edgeBase + e);
  }

  const normals = computeAreaWeightedNormals(pos, plan.subSkinTri, plan.subSkinVerts);
  return assembleSkinnedGeometry(
    plan.subRenderVerts,
    plan.subUvMap,
    pos,
    normals,
    plan.subUv,
    plan.subRenderTri,
    skinIdx8,
    skinW8,
    plan.subRegions,
  );
}

/** Build the MPFB body SkinnedMesh BufferGeometry at the requested Mesh Density (`low` | `medium` | `high`). */
export function buildMpfbLodSkinGeometry(
  morph: MorphEvaluation,
  fitted: FittedMpfbSkeleton,
  params: HumanParams,
  quality: HumanQuality = 'medium',
): BufferGeometry {
  if (quality === 'low') return buildLowSkinGeometry(morph, fitted, params);
  if (quality === 'high') return buildHighSkinGeometry(morph, fitted);
  return buildMediumSkinGeometry(morph, fitted);
}
