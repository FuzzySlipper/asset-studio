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

function landmarkCentroid(P: ArrayLike<number>, indices: readonly number[]): [number, number, number] {
  let x = 0, y = 0, z = 0;
  for (const i of indices) {
    x += P[i * 3];
    y += P[i * 3 + 1];
    z += P[i * 3 + 2];
  }
  const n = Math.max(1, indices.length);
  return [x / n, y / n, z / n];
}

let cachedShoulderGirdle: Float32Array | undefined;

/**
 * How much of a shoulder lift each vertex carries: all of it on the arms and
 * hands, easing to none at the neck root and down the ribcage. Torso weights are
 * relaxed against their neighbours so the arm-to-torso join has no step.
 */
function shoulderGirdleMask(mesh: SculptMesh): Float32Array {
  if (cachedShoulderGirdle) return cachedShoulderGirdle;
  const base = loadMpfbMesh();
  const P = base.base;
  const left = landmarkCentroid(P, base.landmarks.shoulderL);
  const right = landmarkCentroid(P, base.landmarks.shoulderR);
  const midX = (left[0] + right[0]) / 2;
  const half = Math.max(1e-4, Math.abs(left[0] - right[0]) / 2);
  const shoulderY = (left[1] + right[1]) / 2;

  const mask = new Float32Array(MPFB_SKIN_VERTS);
  const free: number[] = [];
  for (let i = 0; i < MPFB_SKIN_VERTS; i++) {
    const region = mesh.regions[i];
    if (region >= 3 && region <= 6) {
      mask[i] = 1;
    } else if (region === 0) {
      const y = P[i * 3 + 1];
      // The lift fades out down the side of the ribcage over a long band, so the
      // armpit wall stretches a little everywhere instead of a lot in one place.
      const lateral = smoothstep(0.3 * half, 0.95 * half, Math.abs(P[i * 3] - midX));
      const vertical = smoothstep(shoulderY - 1.7 * half, shoulderY - 0.55 * half, y);
      mask[i] = lateral * vertical;
      if (y > shoulderY - 1.8 * half) free.push(i);
    }
  }
  const next = new Float32Array(free.length);
  for (let pass = 0; pass < 40; pass++) {
    for (let f = 0; f < free.length; f++) {
      const i = free[f];
      const nb = mesh.neighbors[i];
      let sum = 0;
      for (const j of nb) sum += mask[j];
      next[f] = nb.length ? 0.5 * mask[i] + (0.5 * sum) / nb.length : mask[i];
    }
    for (let f = 0; f < free.length; f++) mask[free[f]] = next[f];
  }
  cachedShoulderGirdle = mask;
  return mask;
}

/** Per-vertex weight of the shoulder-slope lift, for diagnostics and tests. Read-only. */
export function shoulderSlopeMask(): Float32Array {
  return shoulderGirdleMask(sculptMesh());
}

/** Shoulder rise or drop at full slider travel, as a fraction of half the shoulder span. */
const SHOULDER_LIFT = 0.135;

/**
 * Raises the shoulder girdle for square shoulders or drops it for a sloping
 * trapezius line. The arms ride with the shoulder joint, so they keep their shape.
 */
export const shoulderSlopeLayer: SculptLayer = {
  id: 'shoulder-slope',
  label: 'Shoulder slope',
  amount: (params) => (0.5 - clamp01(params['body.shoulderSlope'])) * 2,
  apply(P, amount, mesh) {
    const weight = shoulderGirdleMask(mesh);
    const { landmarks } = loadMpfbMesh();
    const left = landmarkCentroid(P, landmarks.shoulderL);
    const right = landmarkCentroid(P, landmarks.shoulderR);
    const lift = amount * SHOULDER_LIFT * (Math.abs(left[0] - right[0]) / 2);
    for (let i = 0; i < MPFB_SKIN_VERTS; i++) {
      if (weight[i] > 0) P[i * 3 + 1] += lift * weight[i];
    }
  },
};

interface HeadScaleRig {
  weight: Float32Array;
  pivot: Int32Array;
}

let cachedHeadScale: HeadScaleRig | undefined;

/** Share of crown-to-collar height the head-size blend takes up along the neck. */
const HEAD_BLEND_SPAN = 0.22;

function headScaleRig(): HeadScaleRig {
  if (cachedHeadScale) return cachedHeadScale;
  const mesh = sculptMesh();
  const P = loadMpfbMesh().base;
  const inHead = (i: number): boolean => mesh.regions[i] === 1 || mesh.regions[i] === 2;

  // Surface distance of every head vertex from the collar ring where the neck joins the torso.
  const dist = new Float64Array(MPFB_SKIN_VERTS).fill(Infinity);
  let crownY = -Infinity, joinY = Infinity;
  for (let i = 0; i < MPFB_SKIN_VERTS; i++) {
    if (!inHead(i)) continue;
    const y = P[i * 3 + 1];
    if (y > crownY) crownY = y;
    for (const j of mesh.neighbors[i]) {
      if (inHead(j)) continue;
      dist[i] = 0;
      if (y < joinY) joinY = y;
      break;
    }
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (let i = 0; i < MPFB_SKIN_VERTS; i++) {
      if (!inHead(i)) continue;
      for (const j of mesh.neighbors[i]) {
        if (!inHead(j) || dist[j] === Infinity) continue;
        const d = dist[j] + Math.hypot(P[i * 3] - P[j * 3], P[i * 3 + 1] - P[j * 3 + 1], P[i * 3 + 2] - P[j * 3 + 2]);
        if (d < dist[i] - 1e-9) {
          dist[i] = d;
          changed = true;
        }
      }
    }
  }

  const weight = new Float32Array(MPFB_SKIN_VERTS);
  const pivot: number[] = [];
  const band = HEAD_BLEND_SPAN * (crownY - joinY);
  const banded = Number.isFinite(band) && band > 0;
  for (let i = 0; i < MPFB_SKIN_VERTS; i++) {
    if (!inHead(i)) continue;
    weight[i] = banded ? smoothstep(0, band, dist[i]) : 1;
    // The ring just above the blend marks the top of the neck; its centre is the scale pivot.
    if (banded && dist[i] >= band && dist[i] < band * 1.25) pivot.push(i);
  }
  cachedHeadScale = { weight, pivot: Int32Array.from(pivot) };
  return cachedHeadScale;
}

/**
 * Per-vertex weight for head-size scaling: 1 on the skull and face, easing to 0
 * along the neck where it joins the torso. Distance is measured over the surface
 * from that join, so the blend follows the neck however the collar ring tilts.
 */
export function headScaleMask(): Float32Array {
  return headScaleRig().weight;
}

/**
 * Skin vertices ringing the top of the neck. Scaling the head about their centre
 * keeps the neck its own length, so a larger head does not stretch it.
 */
export function headScalePivotVerts(): Int32Array {
  return headScaleRig().pivot;
}

let initialized = false;

export function ensureBuiltinSculptLayers(): void {
  if (initialized) return;
  initialized = true;
  registerSculptLayer(bustRootBlendLayer);
  registerSculptLayer(shoulderSlopeLayer);
}
