import { MeshoptSimplifier } from 'meshoptimizer/simplifier';
import { BufferAttribute, BufferGeometry, type Mesh, type Object3D } from 'three';
import type { MorphEvaluation } from './types';
import { attachFacialExpressions, type FaceAnchors } from './expressions';
import { gnmRimVertices, isGnmFace } from './gnm-face';

let ready = false;
export const reductionReady = MeshoptSimplifier.ready?.then(() => { ready = true; });
export interface ReductionPlan {
  source: Uint32Array;
  indices: Uint32Array;
}

/** Retain complete vertices, including every morph, weight and UV seam. */
export function compact(indices: Uint32Array): ReductionPlan {
  const source = Uint32Array.from(new Set(indices));
  const map = new Map<number, number>();
  source.forEach((v, i) => map.set(v, i));
  return { source, indices: indices.map(i => map.get(i)!) };
}

export function applyReduction(geometry: BufferGeometry, plan: ReductionPlan): BufferGeometry {
  const out = new BufferGeometry();
  const take = (attr: BufferAttribute) => {
    const dst = new BufferAttribute(attr.array.slice(0, plan.source.length * attr.itemSize), attr.itemSize, attr.normalized);
    dst.name = attr.name;
    for (let j = 0; j < plan.source.length; j++) dst.copyAt(j, attr, plan.source[j]);
    return dst;
  };
  for (const [name, attr] of Object.entries(geometry.attributes)) out.setAttribute(name, take(attr as BufferAttribute));
  for (const [name, attrs] of Object.entries(geometry.morphAttributes)) {
    out.morphAttributes[name as keyof typeof geometry.morphAttributes] = attrs.map(a => take(a as BufferAttribute));
  }
  out.morphTargetsRelative = geometry.morphTargetsRelative;
  out.setIndex(new BufferAttribute(plan.source.length > 65535 ? plan.indices.slice() : Uint16Array.from(plan.indices), 1));
  out.userData = { ...geometry.userData };
  const regions = geometry.userData.mpfbRegions;
  if (regions) out.userData.mpfbRegions = Uint8Array.from(plan.source, i => regions[i]);
  out.computeBoundingBox();
  out.computeBoundingSphere();
  return out;
}

// A collapse near a thin fold or fingertip can turn a closed surface into a
// doubled sheet. Mark that neighborhood for the next pass in welded space.
export function openCorners(tri: Uint32Array, uvMap: Uint16Array | Uint32Array, count: number, allowBoundary = false): Set<number> {
  const edges = new Set<number>(), bad = new Set<number>();
  for (let t = 0; t < tri.length; t += 3) {
    for (let j = 0; j < 3; j++) {
      const a = uvMap[tri[t + j]], b = uvMap[tri[t + (j + 1) % 3]];
      const key = a * count + b;
      if (a === b || edges.has(key)) { bad.add(a); bad.add(b); }
      edges.add(key);
    }
  }
  if (allowBoundary) return bad;
  for (const key of edges) {
    const a = Math.floor(key / count), b = key % count;
    if (!edges.has(b * count + a)) { bad.add(a); bad.add(b); }
  }
  return bad;
}

function protectOpenings(p: Float32Array, face: FaceAnchors, lock: Uint8Array): void {
  // Protect the two sides of each opening. Otherwise a neutral frame can
  // lose the lip line altogether, exposing the mouth backing in close-up.
  const pin = (x: number, y: number, z: number) => {
    let d = Infinity, nearest = 0;
    for (let i = 0; i < lock.length; i++) {
      const dist = (p[i * 3] - x) ** 2 + (p[i * 3 + 1] - y) ** 2 + (p[i * 3 + 2] - z) ** 2;
      if (dist < d) { d = dist; nearest = i; }
    }
    lock[nearest] = 1;
  };
  for (const [center, radius] of [[face.eyeL, face.rEyeL], [face.eyeR, face.rEyeR]] as const) {
    for (let j = 0; j < 10; j++) {
      const angle = j * Math.PI / 5;
      pin(center[0] + radius * 0.8 * Math.cos(angle),
        center[1] + radius * 0.36 * Math.sin(angle), center[2] + radius);
    }
  }
  for (let i = -4; i <= 4; i++) {
    const x = face.mouthHalfW * i / 4;
    for (const y of [face.upperLipY, face.mouthSlitY, face.lowerLipY]) {
      pin(x, y, face.mouthZ - 0.008 * (i / 4) ** 2);
    }
  }
}

function frontOfFace(p: Float32Array, i: number, face: FaceAnchors): boolean {
  return p[i * 3 + 2] > face.eyeZ - 0.014 && p[i * 3 + 1] < face.eyeY + 0.028 && p[i * 3 + 1] > face.jawY;
}

export const GNM_TRIANGLES = { low: 3140, medium: 26756, high: 63496 };

/** Generate once per identity on its default shape. Sliders then sample the same corners. */
export function planGnmBody(
  body: MorphEvaluation, uvMap: Uint16Array | Uint32Array, uv: Float32Array, triangles: Uint16Array | Uint32Array, budget: number,
  nails?: Float32Array,
): ReductionPlan | undefined {
  if (!ready || triangles.length <= budget * 3) return;
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(body.renderPositions, 3));
  geo.setAttribute('normal', new BufferAttribute(body.renderNormals, 3));
  geo.userData.mpfbRegions = Uint8Array.from(uvMap, i => body.topology.regions[i]);
  attachFacialExpressions(geo, body, uvMap);
  const morphs = geo.morphAttributes.position ?? [];
  const weights = [0.35, 0.35, 0.07, 0.07, 0.07, ...new Array<number>(morphs.length * 3).fill(2.5)];
  const stride = weights.length;
  const attr = new Float32Array(uvMap.length * stride);
  const lock = new Uint8Array(uvMap.length);
  for (let i = 0; i < uvMap.length; i++) {
    attr.set(uv.subarray(2 * i, 2 * i + 2), stride * i);
    morphs.forEach((m, j) => attr.set(m.array.subarray(i * 3, i * 3 + 3), i * stride + 5 + 3 * j));
  }
  const p = body.renderPositions;
  const face = geo.userData.faceAnchors as FaceAnchors;
  protectOpenings(p, face, lock);
  if (isGnmFace(body)) {
    for (let i = 0; i < uvMap.length; i++) {
      if (gnmRimVertices.has(uvMap[i]) || (budget >= GNM_TRIANGLES.medium && nails && nails[uvMap[i]] > .08)) {
        lock[i] = 1;
      }
    }
  }
  // Keep enough normal variation for individual finger segments at
  // gameplay distance. Low still prioritizes the silhouette of the body.
  const handWeights = budget >= GNM_TRIANGLES.medium ? [7, 9, 12, 18] : [2, 3, 4, 6, 8, 12, 18];
  for (const emphasis of handWeights) {
    for (let i = 0; i < uvMap.length; i++) {
      const region = body.topology.regions[uvMap[i]];
      const front = region === 1 && frontOfFace(p, i, face);
      const factor = front ? 6 : region === 5 || region === 6 ? emphasis : 1;
      for (let c = 0; c < 3; c++) attr[i * stride + c + 2] = body.renderNormals[i * 3 + c] * factor;
    }
    const [tri] = MeshoptSimplifier.simplifyWithAttributes(
      Uint32Array.from(triangles), body.renderPositions, 3, attr, stride, weights, lock, budget * 3, 0.8, ['Regularize'],
    );
    const bad = openCorners(tri, uvMap, body.topology.skinVerts);
    if (bad.size === 0) return compact(tri);
    const welded = body.topology.skinTri;
    const protect = new Set(bad);
    for (let j = 0; j < welded.length; j += 3) {
      const a = welded[j], b = welded[j + 1], c = welded[j + 2];
      if (bad.has(a) || bad.has(b) || bad.has(c)) { protect.add(a); protect.add(b); protect.add(c); }
    }
    for (let i = 0; i < uvMap.length; i++) if (protect.has(uvMap[i])) lock[i] = 1;
  }
  console.warn('[parahuman] Keeping the full body because simplification opened the surface.');
}

export function reducePart(g: BufferGeometry, target: number, pinned?: Uint8Array): BufferGeometry {
  const p = g.attributes.position;
  const idx = g.index ? Uint32Array.from(g.index.array) : Uint32Array.from({ length: p.count }, (_, i) => i);
  if (idx.length <= target * 3) return g;
  const uv = g.attributes.uv, normal = g.attributes.normal;
  const attrs = new Float32Array(p.count * 5);
  const positions = Float32Array.from(p.array);
  const face = g.userData.faceAnchors as FaceAnchors | undefined;
  const lock = pinned?.slice() ?? (face ? new Uint8Array(p.count) : null);
  if (face && lock) protectOpenings(positions, face, lock);
  for (let i = 0; i < p.count; i++) {
    if (uv) { attrs[i * 5] = uv.getX(i); attrs[i * 5 + 1] = uv.getY(i); }
    if (normal) {
      const scale = face && frontOfFace(positions, i, face) ? 6 : 1;
      attrs[i * 5 + 2] = normal.getX(i) * scale;
      attrs[i * 5 + 3] = normal.getY(i) * scale;
      attrs[i * 5 + 4] = normal.getZ(i) * scale;
    }
  }
  const [tri] = MeshoptSimplifier.simplifyWithAttributes(
    idx, positions, 3, attrs, 5, [0.55, 0.55, 0.08, 0.08, 0.08], lock, target * 3, 1, ['Regularize'],
  );
  return tri.length ? applyReduction(g, compact(tri)) : g;
}

/** Reduce a private export clone. Small features retain a larger share than broad surfaces. */
export async function reduceDressedMesh(root: Object3D, triangleBudget: number): Promise<void> {
  await reductionReady;
  if (!ready || !(triangleBudget > 0)) return;
  const parts: { mesh: Mesh; count: number; cost: number }[] = [];
  let remaining = triangleBudget;
  root.traverseVisible(obj => {
    const mesh = obj as Mesh;
    if (!mesh.isMesh) return;
    const g = mesh.geometry;
    const count = (g.index?.count ?? g.attributes.position.count) / 3;
    // Do not merge material groups, interleaved attributes or partial draw ranges.
    if (g.groups.length > 1 || g.drawRange.start || g.drawRange.count < count * 3 ||
        Object.values(g.attributes).some(a => !('isBufferAttribute' in a))) {
      remaining -= count;
      return;
    }
    const factor = /iris|pupil|sclera|mouth/.test(mesh.name) ? 0.35 : 1;
    parts.push({ mesh, count, cost: count ** 0.8 * factor });
  });
  if (parts.reduce((s, p) => s + p.count, 0) <= remaining) return;
  let total = parts.reduce((s, p) => s + p.cost, 0);
  // Leave the largest pieces until last, so they absorb spare triangles
  // and the cost of preserving seams on small pieces.
  for (const { mesh, cost } of parts.sort((a, b) => a.count - b.count)) {
    const target = Math.max(16, Math.round(remaining * cost / total));
    mesh.geometry = reducePart(mesh.geometry, target);
    remaining -= (mesh.geometry.index?.count ?? mesh.geometry.attributes.position.count) / 3;
    total -= cost;
  }
}
