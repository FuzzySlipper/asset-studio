/**
 * Anatomy fields: per-vertex numbers that say where things are on a body (occlusion, form light,
 * creases, muscle bellies and grooves, blush zones, underwear). They are computed on the kernel's
 * welded skin mesh. The active kernel owns the vertex order and UV mapping.
 *
 * Nothing here is a matter of taste. How the fields become colour is the style's business
 * (`style.ts`, `paint.ts`).
 */
import { getBodyKernel, type SkinLayout } from '../kernel/body-kernel';
import { loadMpfbMesh } from '../kernel/pack-reader';
import type { HumanParams } from '../params';

export const FIELD_NAMES = [
  'ao',
  'light',
  'form',
  'crease',
  'groove',
  'cut',
  'belly',
  'mlight',
  'mao',
  'nipple',
  'blush',
  'head',
  'face',
  'extremity',
  'briefs',
  'waistband',
  'top',
] as const;
export type FieldName = (typeof FIELD_NAMES)[number];

/** Fields that are divided by a fixed scale so the same value means the same thing on every body. */
export const SCALED_FIELDS = ['crease', 'form', 'groove', 'belly', 'cut', 'mlight', 'mao'] as const;
export type ScaledField = (typeof SCALED_FIELDS)[number];
export type FieldScales = Record<ScaledField, number>;

const SCALE_PERCENTILE: Record<ScaledField, number> = {
  crease: 98,
  form: 98,
  groove: 98,
  belly: 98,
  cut: 98,
  mlight: 99,
  mao: 99,
};

const MUSCLE_DETAIL = [
  'body.pectorals',
  'body.lats',
  'body.deltoids',
  'body.upperArmMuscle',
  'body.forearmMuscle',
  'body.thighMuscle',
  'body.calfMuscle',
  'body.stomachTone',
] as const;

/** The arms hang this far from vertical while the fields are computed (see `paintPose`). */
export const PAINT_ARM_ANGLE_DEG = 12;

const REGION = { torso: 0, head: 1, armL: 3, armR: 4, handL: 5, handR: 6, legL: 7, legR: 8, footL: 9, footR: 10 };

export interface AnatomyFields {
  /** Number of logical skin vertices. */
  nv: number;
  fields: Record<FieldName, Float32Array>;
  /** The scales the scaled fields were divided by: the ones passed in, or this body's own percentiles. */
  scales: FieldScales;
  heightM: number;
}

export interface AnatomyOptions {
  /** Fixed scales from a style. Omit only when deriving a style on its reference body. */
  scales?: FieldScales;
  /** Occlusion sample directions (default 160) and depth-buffer size (default 512). */
  aoDirections?: number;
  aoSize?: number;
}

// ───────────────────────────── topology ─────────────────────────────

export interface SkinTopology {
  nv: number;
  tri: Uint16Array | Uint32Array;
  rowStart: Int32Array;
  cols: Int32Array;
}

let cachedTopology: { tri: Uint16Array | Uint32Array; topo: SkinTopology } | null = null;

/** Vertex adjacency of the welded skin mesh. Cached for as long as the mesh pack stays loaded. */
export function skinTopology(mesh: SkinLayout = loadMpfbMesh()): SkinTopology {
  if (cachedTopology && cachedTopology.tri === mesh.skinTri) return cachedTopology.topo;
  const nv = mesh.skinVerts;
  const tri = mesh.skinTri;
  const keys = new Float64Array(tri.length * 2);
  let k = 0;
  for (let t = 0; t < tri.length; t += 3) {
    for (let e = 0; e < 3; e++) {
      const a = tri[t + e];
      const b = tri[t + ((e + 1) % 3)];
      keys[k++] = a * nv + b;
      keys[k++] = b * nv + a;
    }
  }
  keys.sort();
  const rowStart = new Int32Array(nv + 1);
  const cols: number[] = [];
  let prev = -1;
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] === prev) continue;
    prev = keys[i];
    const a = Math.floor(prev / nv);
    cols.push(prev - a * nv);
    rowStart[a + 1]++;
  }
  for (let i = 0; i < nv; i++) rowStart[i + 1] += rowStart[i];
  const topo = { nv, tri, rowStart, cols: Int32Array.from(cols) };
  cachedTopology = { tri, topo };
  return topo;
}

/** `iters` rounds of `x <- (1 - lam) x + lam * mean(neighbours)` on a per-vertex array of `dim` components. */
export function smoothField(topo: SkinTopology, x: Float32Array, dim: number, iters: number, lam = 0.6): Float32Array {
  let cur = Float32Array.from(x);
  let next = new Float32Array(x.length);
  for (let it = 0; it < iters; it++) {
    for (let v = 0; v < topo.nv; v++) {
      const r0 = topo.rowStart[v];
      const r1 = topo.rowStart[v + 1];
      const inv = r1 > r0 ? 1 / (r1 - r0) : 0;
      for (let d = 0; d < dim; d++) {
        let sum = 0;
        for (let r = r0; r < r1; r++) sum += cur[topo.cols[r] * dim + d];
        next[v * dim + d] = (1 - lam) * cur[v * dim + d] + lam * (r1 > r0 ? sum * inv : cur[v * dim + d]);
      }
    }
    const swap = cur;
    cur = next;
    next = swap;
  }
  return cur;
}

function vertexNormals(topo: SkinTopology, pos: Float32Array): Float32Array {
  const n = new Float32Array(pos.length);
  const tri = topo.tri;
  for (let t = 0; t < tri.length; t += 3) {
    const a = tri[t] * 3;
    const b = tri[t + 1] * 3;
    const c = tri[t + 2] * 3;
    const ux = pos[b] - pos[a];
    const uy = pos[b + 1] - pos[a + 1];
    const uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a];
    const vy = pos[c + 1] - pos[a + 1];
    const vz = pos[c + 2] - pos[a + 2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    for (const i of [a, b, c]) {
      n[i] += nx;
      n[i + 1] += ny;
      n[i + 2] += nz;
    }
  }
  for (let i = 0; i < n.length; i += 3) {
    const l = Math.hypot(n[i], n[i + 1], n[i + 2]) || 1;
    n[i] /= l;
    n[i + 1] /= l;
    n[i + 2] /= l;
  }
  return n;
}

export const smoothstep = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

function percentileAbs(x: Float32Array, pct: number): number {
  const a = Float32Array.from(x, Math.abs).sort();
  const pos = (pct / 100) * (a.length - 1);
  const i = Math.floor(pos);
  const f = pos - i;
  return a[i] * (1 - f) + a[Math.min(a.length - 1, i + 1)] * f;
}

// ───────────────────────────── paint pose ─────────────────────────────

type Vec3 = [number, number, number];
type Landmarks = Record<string, Vec3>;

interface PaintPose {
  /** Per-vertex rotation angle about the forward axis, and the shoulder it turns around. */
  angle: Float32Array;
  pivotX: Float32Array;
  pivotY: Float32Array;
  landmarks: Landmarks;
}

/**
 * The kernel's rest pose holds the arms about 40 degrees out. A standing figure hangs them, which
 * closes the armpit and turns the inner arm away from the light, and the art is drawn that way. So
 * fields are computed with the arms lowered: each arm turns about its shoulder, the turn fading in
 * over the shoulder so the surface bends instead of tearing.
 */
function paintPose(topo: SkinTopology, regions: Uint8Array, pos: Float32Array, lm: Landmarks): PaintPose {
  const nv = topo.nv;
  const angle = new Float32Array(nv);
  const pivotX = new Float32Array(nv);
  const pivotY = new Float32Array(nv);
  const out: Landmarks = {};
  for (const [k, v] of Object.entries(lm)) out[k] = [v[0], v[1], v[2]];
  for (const side of ['L', 'R'] as const) {
    const s = lm[`shoulder${side}`];
    const e = lm[`elbow${side}`];
    const w = lm[`wrist${side}`];
    const sign = side === 'L' ? 1 : -1;
    const current = Math.atan2(w[1] - s[1], w[0] - s[0]);
    const target = -Math.PI / 2 + sign * ((PAINT_ARM_ANGLE_DEG * Math.PI) / 180);
    // Take the short way round (the right arm's angles sit either side of the +-pi cut).
    let turn = target - current;
    while (turn > Math.PI) turn -= 2 * Math.PI;
    while (turn < -Math.PI) turn += 2 * Math.PI;
    const ax = [e[0] - s[0], e[1] - s[1], e[2] - s[2]];
    const al = Math.hypot(ax[0], ax[1], ax[2]) || 1;
    const armRegion = side === 'L' ? REGION.armL : REGION.armR;
    const handRegion = side === 'L' ? REGION.handL : REGION.handR;
    const weight = new Float32Array(nv);
    for (let v = 0; v < nv; v++) {
      if (regions[v] !== armRegion && regions[v] !== handRegion) continue;
      const along = ((pos[v * 3] - s[0]) * ax[0] + (pos[v * 3 + 1] - s[1]) * ax[1] + (pos[v * 3 + 2] - s[2]) * ax[2]) / al;
      weight[v] = smoothstep(-0.02, 0.1, along);
    }
    const soft = smoothField(topo, weight, 1, 12);
    for (let v = 0; v < nv; v++) {
      // Only this side of the body: smoothing must not leak a turn across the chest.
      if (soft[v] < 1e-4 || pos[v * 3] * sign <= 0) continue;
      angle[v] = turn * soft[v];
      pivotX[v] = s[0];
      pivotY[v] = s[1];
    }
    for (const key of [`elbow${side}`, `wrist${side}`]) {
      const p = lm[key];
      const c = Math.cos(turn);
      const sn = Math.sin(turn);
      const dx = p[0] - s[0];
      const dy = p[1] - s[1];
      out[key] = [s[0] + dx * c - dy * sn, s[1] + dx * sn + dy * c, p[2]];
    }
  }
  return { angle, pivotX, pivotY, landmarks: out };
}

function applyPose(pose: PaintPose, pos: Float32Array): Float32Array {
  const out = Float32Array.from(pos);
  for (let v = 0; v < pose.angle.length; v++) {
    const a = pose.angle[v];
    if (a === 0) continue;
    const c = Math.cos(a);
    const s = Math.sin(a);
    const dx = pos[v * 3] - pose.pivotX[v];
    const dy = pos[v * 3 + 1] - pose.pivotY[v];
    out[v * 3] = pose.pivotX[v] + dx * c - dy * s;
    out[v * 3 + 1] = pose.pivotY[v] + dx * s + dy * c;
  }
  return out;
}

// ───────────────────────────── ambient occlusion ─────────────────────────────

/**
 * Cosine-weighted share of the sky each vertex can see, from depth buffers in many directions.
 * Dark in armpits, the groin, under the chin and between fingers.
 */
export function ambientOcclusion(
  topo: SkinTopology,
  pos: Float32Array,
  nrm: Float32Array,
  directions = 160,
  size = 512,
  bias = 0.008,
): Float32Array {
  const nv = topo.nv;
  const tri = topo.tri;
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i += 3) {
    for (let a = 0; a < 3; a++) {
      if (pos[i + a] < lo[a]) lo[a] = pos[i + a];
      if (pos[i + a] > hi[a]) hi[a] = pos[i + a];
    }
  }
  const cx = (lo[0] + hi[0]) / 2;
  const cy = (lo[1] + hi[1]) / 2;
  const cz = (lo[2] + hi[2]) / 2;
  const extent = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) * 1.02;
  const px = new Float32Array(nv);
  const py = new Float32Array(nv);
  const pz = new Float32Array(nv);
  const zbuf = new Float32Array(size * size);
  const num = new Float32Array(nv);
  const den = new Float32Array(nv);
  const golden = Math.PI * (1 + Math.sqrt(5));
  for (let d = 0; d < directions; d++) {
    const phi = Math.acos(1 - (2 * (d + 0.5)) / directions);
    const theta = golden * (d + 0.5);
    const dx = Math.cos(theta) * Math.sin(phi);
    const dy = Math.cos(phi);
    const dz = Math.sin(theta) * Math.sin(phi);
    // An orthonormal frame (r, u, d) for this view.
    let rx: number;
    let ry: number;
    let rz: number;
    if (Math.abs(dy) < 0.95) {
      rx = dz;
      ry = 0;
      rz = -dx;
    } else {
      rx = 0;
      ry = -dz;
      rz = dy;
    }
    const rl = Math.hypot(rx, ry, rz);
    rx /= rl;
    ry /= rl;
    rz /= rl;
    const ux = dy * rz - dz * ry;
    const uy = dz * rx - dx * rz;
    const uz = dx * ry - dy * rx;
    for (let v = 0; v < nv; v++) {
      const x = pos[v * 3] - cx;
      const y = pos[v * 3 + 1] - cy;
      const z = pos[v * 3 + 2] - cz;
      px[v] = ((x * rx + y * ry + z * rz) / extent + 0.5) * size;
      py[v] = ((x * ux + y * uy + z * uz) / extent + 0.5) * size;
      pz[v] = x * dx + y * dy + z * dz;
    }
    zbuf.fill(-1e9);
    for (let t = 0; t < tri.length; t += 3) {
      const a = tri[t];
      const b = tri[t + 1];
      const c = tri[t + 2];
      const x0 = px[a];
      const y0 = py[a];
      const x1 = px[b];
      const y1 = py[b];
      const x2 = px[c];
      const y2 = py[c];
      const area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
      if (Math.abs(area) < 1e-9) continue;
      const inv = 1 / area;
      const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
      const maxX = Math.min(size - 1, Math.ceil(Math.max(x0, x1, x2)));
      const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
      const maxY = Math.min(size - 1, Math.ceil(Math.max(y0, y1, y2)));
      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          const w0 = ((x1 - x) * (y2 - y) - (y1 - y) * (x2 - x)) * inv;
          const w1 = ((x2 - x) * (y0 - y) - (y2 - y) * (x0 - x)) * inv;
          const w2 = 1 - w0 - w1;
          if (w0 < -0.02 || w1 < -0.02 || w2 < -0.02) continue;
          const depth = w0 * pz[a] + w1 * pz[b] + w2 * pz[c];
          const at = y * size + x;
          if (depth > zbuf[at]) zbuf[at] = depth;
        }
      }
    }
    for (let v = 0; v < nv; v++) {
      const cos = nrm[v * 3] * dx + nrm[v * 3 + 1] * dy + nrm[v * 3 + 2] * dz;
      if (cos <= 0) continue;
      const ix = clamp(Math.round(px[v]), 0, size - 1);
      const iy = clamp(Math.round(py[v]), 0, size - 1);
      den[v] += cos;
      if (pz[v] >= zbuf[iy * size + ix] - bias) num[v] += cos;
    }
  }
  const ao = new Float32Array(nv);
  for (let v = 0; v < nv; v++) ao[v] = num[v] / Math.max(den[v], 1e-9);
  return ao;
}

// ───────────────────────────── fields ─────────────────────────────

/** A soft key from above and from whichever way the surface faces, so neither front nor back is favoured. */
const keyLight = (n: Float32Array, v: number): number => 0.9 * n[v * 3 + 1] + 0.3 * Math.abs(n[v * 3 + 2]);

/** How far each vertex sits inside (+) or outside (-) its own smoothed surface. */
function relief(topo: SkinTopology, pos: Float32Array, nrm: Float32Array, iters: number): Float32Array {
  const sm = smoothField(topo, pos, 3, iters);
  const out = new Float32Array(topo.nv);
  for (let v = 0; v < topo.nv; v++) {
    const i = v * 3;
    out[v] = (sm[i] - pos[i]) * nrm[i] + (sm[i + 1] - pos[i + 1]) * nrm[i + 1] + (sm[i + 2] - pos[i + 2]) * nrm[i + 2];
  }
  return out;
}

/**
 * Compute every anatomy field for one body. Costs four morph evaluations and three occlusion
 * passes: about two seconds.
 */
export function anatomyFields(params: HumanParams, options: AnatomyOptions = {}): AnatomyFields {
  const kernel = getBodyKernel(params['frame.basis']);
  const mesh = kernel.skinLayout();
  const topo = skinTopology(mesh);
  const nv = topo.nv;
  const regions = mesh.regions;
  const dirs = options.aoDirections ?? 160;
  const aoSize = options.aoSize ?? 512;

  const body = kernel.evaluateMorph(params);
  const pose = paintPose(topo, regions, body.skinPositions, body.landmarks as Landmarks);
  const lm = pose.landmarks;
  const p = applyPose(pose, body.skinPositions);
  const n = vertexNormals(topo, p);

  const derived: Partial<FieldScales> = {};
  const scaled = (x: Float32Array, name: ScaledField, floorAtZero: boolean): Float32Array => {
    const s = options.scales ? options.scales[name] : percentileAbs(x, SCALE_PERCENTILE[name]);
    derived[name] = s;
    const out = new Float32Array(nv);
    for (let v = 0; v < nv; v++) out[v] = clamp(x[v] / Math.max(s, 1e-12), floorAtZero ? 0 : -1.5, 1.5);
    return out;
  };

  const f = {} as Record<FieldName, Float32Array>;
  f.ao = smoothField(topo, ambientOcclusion(topo, p, n, dirs, aoSize), 1, 2);
  f.crease = scaled(relief(topo, p, n, 3), 'crease', false);
  f.form = scaled(relief(topo, p, n, 40), 'form', false);
  f.light = new Float32Array(nv);
  for (let v = 0; v < nv; v++) f.light[v] = clamp(0.5 + 0.5 * keyLight(n, v), 0, 1);

  // Muscle map: this body made lean, once with no muscle and once with all of it. Where the
  // surface rises is a belly, where it stays behind its neighbours is a groove.
  const lean = { 'body.fat': 0.12, 'body.armFat': 0.3, 'body.legFat': 0.3, 'body.belly': 0 };
  const detail = (value: number): Record<string, number> => Object.fromEntries(MUSCLE_DETAIL.map((k) => [k, value]));
  const twin = (over: Record<string, number>): { p: Float32Array; n: Float32Array } => {
    const tp = applyPose(pose, kernel.evaluateMorph({ ...params, ...over } as HumanParams).skinPositions);
    return { p: tp, n: vertexNormals(topo, tp) };
  };
  const soft = twin({ ...lean, 'body.muscle': 0.35, 'body.heroicMuscle': 0, ...detail(0.3) });
  const rip = twin({ ...lean, 'body.muscle': 1, 'body.heroicMuscle': 1, ...detail(1) });
  const rise = new Float32Array(nv);
  for (let v = 0; v < nv; v++) {
    const i = v * 3;
    rise[v] =
      (rip.p[i] - soft.p[i]) * soft.n[i] + (rip.p[i + 1] - soft.p[i + 1]) * soft.n[i + 1] + (rip.p[i + 2] - soft.p[i + 2]) * soft.n[i + 2];
  }
  const riseSmooth = smoothField(topo, rise, 1, 8);
  const local = new Float32Array(nv);
  const sunk = new Float32Array(nv);
  for (let v = 0; v < nv; v++) {
    local[v] = rise[v] - riseSmooth[v];
    sunk[v] = -local[v];
  }
  f.groove = scaled(sunk, 'groove', true);
  f.belly = scaled(local, 'belly', true);
  // The muscular twin's own small creases catch separations the displacement misses (abs, serratus).
  const ripCrease = relief(topo, rip.p, rip.n, 3);
  const softCrease = relief(topo, soft.p, soft.n, 3);
  const cut = new Float32Array(nv);
  for (let v = 0; v < nv; v++) cut[v] = ripCrease[v] - softCrease[v];
  f.cut = scaled(cut, 'cut', true);
  // Painted muscle: light both twins with the same key and keep the difference. Bellies catch
  // light on top and fall into shadow underneath, which is how a painter models them.
  const dLight = new Float32Array(nv);
  for (let v = 0; v < nv; v++) dLight[v] = keyLight(rip.n, v) - keyLight(soft.n, v);
  f.mlight = scaled(smoothField(topo, dLight, 1, 1), 'mlight', false);
  const ripAo = ambientOcclusion(topo, rip.p, rip.n, dirs, aoSize);
  const softAo = ambientOcclusion(topo, soft.p, soft.n, dirs, aoSize);
  const dAo = new Float32Array(nv);
  for (let v = 0; v < nv; v++) dAo[v] = ripAo[v] - softAo[v];
  f.mao = scaled(smoothField(topo, dAo, 1, 1), 'mao', false);

  // Nipples: the vertices the nipple slider moves.
  const nippleNow = Number(params['body.nippleProjection'] ?? 0.5);
  const other = kernel.evaluateMorph({ ...params, 'body.nippleProjection': nippleNow < 0.5 ? 1 : 0 } as HumanParams).skinPositions;
  const moved = new Float32Array(nv);
  let movedMax = 0;
  for (let v = 0; v < nv; v++) {
    const i = v * 3;
    moved[v] = Math.hypot(other[i] - body.skinPositions[i], other[i + 1] - body.skinPositions[i + 1], other[i + 2] - body.skinPositions[i + 2]);
    if (moved[v] > movedMax) movedMax = moved[v];
  }
  if (movedMax > 1e-5) {
    for (let v = 0; v < nv; v++) moved[v] = clamp((moved[v] / movedMax) * 3, 0, 1);
    f.nipple = smoothField(topo, moved, 1, 2);
  } else {
    f.nipple = new Float32Array(nv);
  }

  // Head: the head region above the neck line, with a soft edge.
  const head = new Float32Array(nv);
  for (let v = 0; v < nv; v++) {
    if (regions[v] === REGION.head) head[v] = smoothstep(lm.neck[1], lm.jaw[1] + 0.03, p[v * 3 + 1]);
  }
  f.head = smoothField(topo, head, 1, 2);
  // Face: the front of the head from the chin to the hairline. A turnaround always shows it, so
  // it is where a character's skin tone can be read even when the body is dressed.
  const hairline = lm.jaw[1] + 0.78 * (lm.crown[1] - lm.jaw[1]);
  const face = new Float32Array(nv);
  for (let v = 0; v < nv; v++) {
    if (regions[v] !== REGION.head) continue;
    const y = p[v * 3 + 1];
    face[v] = smoothstep(0.15, 0.45, n[v * 3 + 2]) * smoothstep(lm.jaw[1] - 0.015, lm.jaw[1] + 0.01, y) * (1 - smoothstep(hairline - 0.02, hairline, y));
  }
  f.face = smoothField(topo, face, 1, 1);
  // Hands and feet, with a soft edge at the wrist and ankle.
  const extremity = new Float32Array(nv);
  for (let v = 0; v < nv; v++) if (regions[v] >= REGION.handL && regions[v] !== REGION.legL && regions[v] !== REGION.legR) extremity[v] = 1;
  f.extremity = smoothField(topo, extremity, 1, 3);

  // Blush: knees, elbows, hands, feet, shoulders.
  const near = (v: number, c: Vec3, sigma: number): number => {
    const dx = p[v * 3] - c[0];
    const dy = p[v * 3 + 1] - c[1];
    const dz = p[v * 3 + 2] - c[2];
    return Math.exp(-(dx * dx + dy * dy + dz * dz) / (2 * sigma * sigma));
  };
  const unit = (a: Vec3, b: Vec3): Vec3 => {
    const d: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const l = Math.hypot(d[0], d[1], d[2]) || 1;
    return [d[0] / l, d[1] / l, d[2] / l];
  };
  const along = (v: number, origin: Vec3, dir: Vec3): number =>
    (p[v * 3] - origin[0]) * dir[0] + (p[v * 3 + 1] - origin[1]) * dir[1] + (p[v * 3 + 2] - origin[2]) * dir[2];
  f.blush = new Float32Array(nv);
  for (const side of ['L', 'R'] as const) {
    const knee = lm[`knee${side}`];
    const elbow = lm[`elbow${side}`];
    const wrist = lm[`wrist${side}`];
    const ankle = lm[`ankle${side}`];
    const shoulder = lm[`shoulder${side}`];
    const kneeFront: Vec3 = [knee[0], knee[1], knee[2] + 0.05];
    const shoulderTop: Vec3 = [shoulder[0], shoulder[1] + 0.03, shoulder[2]];
    const fore = unit(elbow, wrist);
    const shin = unit(knee, ankle);
    const hand = side === 'L' ? REGION.handL : REGION.handR;
    const foot = side === 'L' ? REGION.footL : REGION.footR;
    const leg = side === 'L' ? REGION.legL : REGION.legR;
    for (let v = 0; v < nv; v++) {
      const nz = n[v * 3 + 2];
      const ny = n[v * 3 + 1];
      let b = 0.9 * near(v, kneeFront, 0.045) * clamp(nz, 0, 1);
      b += 0.8 * near(v, elbow, 0.05) * clamp(0.3 - nz, 0, 1);
      if (regions[v] === hand) b += 0.55 * smoothstep(0, 0.09, along(v, wrist, fore));
      if (regions[v] === foot || regions[v] === leg) b += 0.45 * smoothstep(-0.02, 0.05, along(v, ankle, shin));
      b += 0.35 * near(v, shoulderTop, 0.06) * clamp(ny, 0, 1);
      f.blush[v] += b;
    }
  }
  for (let v = 0; v < nv; v++) f.blush[v] = clamp(f.blush[v], 0, 1);

  // Underwear as a rule, not a painted patch: a waistline and two leg cuts measured from the hips.
  const hipY = (lm.hipL[1] + lm.hipR[1]) / 2;
  const hipZ = (lm.hipL[2] + lm.hipR[2]) / 2;
  const hipX = Math.abs(lm.hipL[0] - lm.hipR[0]) / 2;
  const scale = body.heightM / 1.7;
  const lower = (v: number): boolean => regions[v] === REGION.torso || regions[v] === REGION.legL || regions[v] === REGION.legR;
  let crotchY = Infinity;
  for (let v = 0; v < nv; v++) {
    const y = p[v * 3 + 1];
    if (lower(v) && Math.abs(p[v * 3]) < 0.012 && y < hipY + 0.02 && y > hipY - 0.2 && y < crotchY) crotchY = y;
  }
  if (!Number.isFinite(crotchY)) crotchY = hipY - 0.1 * scale;
  f.briefs = new Float32Array(nv).fill(-1);
  f.waistband = new Float32Array(nv).fill(1);
  const front = new Float32Array(nv);
  for (let v = 0; v < nv; v++) {
    front[v] = smoothstep(-0.03, 0.05, p[v * 3 + 2] - hipZ);
    if (!lower(v)) continue;
    const x = Math.abs(p[v * 3]);
    const y = p[v * 3 + 1];
    const riseAtHip = hipY + (0.085 * front[v] - 0.01 * (1 - front[v])) * scale - crotchY;
    const cutY = crotchY + (Math.max(0, x - 0.025 * scale) / (hipX + 0.055 * scale)) * riseAtHip;
    const waistY = hipY + 0.105 * scale - 0.018 * scale * front[v];
    f.briefs[v] = Math.min(waistY - y, y - cutY);
    f.waistband[v] = waistY - y;
  }
  // A chest band, placed from wherever the nipple field says the bust is.
  f.top = new Float32Array(nv).fill(-1);
  let wSum = 0;
  let ySum = 0;
  for (let v = 0; v < nv; v++) {
    const w = f.nipple[v] * f.nipple[v];
    wSum += w;
    ySum += w * p[v * 3 + 1];
  }
  if (wSum > 1e-6) {
    const bustY = ySum / wSum;
    for (let v = 0; v < nv; v++) {
      if (regions[v] !== REGION.torso) continue;
      f.top[v] = (0.06 + 0.02 * front[v]) * scale - Math.abs(p[v * 3 + 1] - bustY + 0.01 * scale);
    }
  }

  const scales = options.scales ?? (derived as FieldScales);
  return { nv, fields: f, scales, heightM: body.heightM };
}
