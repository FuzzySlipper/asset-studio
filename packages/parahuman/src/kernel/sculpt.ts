/**
 * Mask-weighted sculpt layers on the 13,380-vert MPFB skin.
 *
 * MPFB targets are fixed displacement fields: one slider moves one whole region
 * along a frozen shape. A layer is the escape hatch — a localized, param-driven
 * edit that runs after the detail targets and before stature scaling, so it can
 * smooth, blend or bridge a region the targets cannot address. Layers report
 * into the Edit Line as `sculpt:<id>` entries on the details step.
 */
import type { HumanParams } from '../params';
import { loadMpfbMesh, loadMpfbSkeleton } from './pack-reader';
import { MPFB_SKIN_VERTS, bustFeminineWeight, type TargetWeight } from './types';

export interface SculptMesh {
  regions: Uint8Array;
  /** MPFB anatomical breast weights per skin vertex. */
  breastMask: Float32Array;
  /** Quad-edge adjacency per skin vertex. */
  neighbors: Int32Array[];
}

export interface SculptLayer {
  id: string;
  label: string;
  /** Signed strength for these params; 0 skips the layer. */
  amount(params: HumanParams): number;
  /** Displace `P` (metres, flat xyz) in place. */
  apply(P: Float64Array, amount: number, mesh: SculptMesh): void;
}

const layers = new Map<string, SculptLayer>();

export function registerSculptLayer(layer: SculptLayer): void {
  layers.set(layer.id, layer);
}

export function listSculptLayers(): readonly SculptLayer[] {
  return [...layers.values()];
}

let cachedMesh: SculptMesh | undefined;

/** Topology and masks are fixed for the kernel, so they are built once. */
function sculptMesh(): SculptMesh {
  if (cachedMesh) return cachedMesh;
  const mesh = loadMpfbMesh();
  const skel = loadMpfbSkeleton();
  const breastMask = new Float32Array(MPFB_SKIN_VERTS);
  for (const [vi, w] of skel.breastL) breastMask[vi] = w;
  for (const [vi, w] of skel.breastR) breastMask[vi] = w;
  const sets: Array<Set<number>> = Array.from({ length: MPFB_SKIN_VERTS }, () => new Set<number>());
  // skinTri stores each quad as two triangles sharing the a-c diagonal.
  for (let t = 0; t < mesh.skinTri.length; t += 6) {
    const a = mesh.skinTri[t], b = mesh.skinTri[t + 1], c = mesh.skinTri[t + 2], d = mesh.skinTri[t + 5];
    for (const [u, v] of [[a, b], [b, c], [c, d], [d, a]] as const) {
      sets[u].add(v);
      sets[v].add(u);
    }
  }
  cachedMesh = { regions: mesh.regions, breastMask, neighbors: sets.map((set) => Int32Array.from(set)) };
  return cachedMesh;
}

/** Run every registered layer whose amount is non-zero; returns the Edit Line entries. */
export function applySculptLayers(P: Float64Array, params: HumanParams): TargetWeight[] {
  const applied: TargetWeight[] = [];
  for (const layer of layers.values()) {
    const amount = layer.amount(params);
    if (Math.abs(amount) < 1e-4) continue;
    layer.apply(P, amount, sculptMesh());
    applied.push({ id: `sculpt:${layer.id}`, weight: Number(amount.toFixed(4)) });
  }
  return applied;
}

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));
const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};

/** One weighted Laplacian pass; `factor` is negative for the Taubin inflation step. */
function relax(
  P: Float64Array,
  scratch: Float64Array,
  weight: Float32Array,
  neighbors: Int32Array[],
  factor: number,
): void {
  for (let i = 0; i < MPFB_SKIN_VERTS; i++) {
    const w = weight[i];
    if (w <= 0) continue;
    const nb = neighbors[i];
    if (!nb.length) continue;
    let ax = 0, ay = 0, az = 0;
    for (const j of nb) {
      ax += P[j * 3];
      ay += P[j * 3 + 1];
      az += P[j * 3 + 2];
    }
    const inv = 1 / nb.length, o = i * 3;
    scratch[o] = P[o] + factor * w * (ax * inv - P[o]);
    scratch[o + 1] = P[o + 1] + factor * w * (ay * inv - P[o + 1]);
    scratch[o + 2] = P[o + 2] + factor * w * (az * inv - P[o + 2]);
  }
  for (let i = 0; i < MPFB_SKIN_VERTS; i++) {
    if (weight[i] <= 0) continue;
    const o = i * 3;
    P[o] = scratch[o];
    P[o + 1] = scratch[o + 1];
    P[o + 2] = scratch[o + 2];
  }
}

let cachedJunction: Float32Array | undefined;

/**
 * The breast mound plus a two-ring skirt around it, torso only. This is the band
 * where the mound meets the rib wall — the upper slope step and the underbust
 * fold that a draped top has to bridge.
 */
function junctionMask(mesh: SculptMesh): Float32Array {
  if (cachedJunction) return cachedJunction;
  const mask = Float32Array.from(mesh.breastMask);
  for (let ring = 0; ring < 2; ring++) {
    const next = Float32Array.from(mask);
    for (let i = 0; i < MPFB_SKIN_VERTS; i++) {
      if (mesh.regions[i] !== 0 || mask[i] <= 0) continue;
      for (const j of mesh.neighbors[i]) next[j] = Math.max(next[j], mask[i] * 0.7);
    }
    mask.set(next);
  }
  for (let i = 0; i < MPFB_SKIN_VERTS; i++) {
    mask[i] = mesh.regions[i] === 0 ? smoothstep(0.02, 0.5, mask[i]) : 0;
  }
  cachedJunction = mask;
  return mask;
}

/** Per-vertex weight of the bust-root-blend mask, for diagnostics and tests. Read-only. */
export function bustJunctionMask(): Float32Array {
  return junctionMask(sculptMesh());
}

/**
 * Volume-preserving (Taubin) relaxation of the breast-to-ribcage junction.
 * Softens the crease a draped top catches on without deflating the mound, which
 * a plain Laplacian smooth would do.
 */
export const bustRootBlendLayer: SculptLayer = {
  id: 'bust-root-blend',
  label: 'Bust root blend',
  amount: (params) => clamp01(params['body.bustRootBlend']) * bustFeminineWeight(params),
  apply(P, amount, mesh) {
    const weight = junctionMask(mesh);
    const passes = Math.max(1, Math.round(clamp01(amount) * 12));
    const scratch = new Float64Array(P.length);
    for (let pass = 0; pass < passes; pass++) {
      relax(P, scratch, weight, mesh.neighbors, 0.5);
      relax(P, scratch, weight, mesh.neighbors, -0.53);
    }
  },
};

let initialized = false;

export function ensureBuiltinSculptLayers(): void {
  if (initialized) return;
  initialized = true;
  registerSculptLayer(bustRootBlendLayer);
}
