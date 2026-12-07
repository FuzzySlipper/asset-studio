import { SkinnedMesh, Vector3, type Mesh } from 'three';
import type { HumanModel, HumanQuality } from './human';

/**
 * Clothing capture: measure a garment from an image-to-mesh result that was
 * generated over this body.
 *
 * The mesher returns one fused solid (skin, cloth and props together). The
 * body underneath is ours, so cutting the cloth is arithmetic: register the
 * body into the raw mesh, then measure along every skin normal how far the
 * raw surface stands off the skin. Points where it stands clear of the skin
 * are cloth; the heights are the garment. Heights are stored per skin vertex,
 * and a shape change keeps the skin topology, so the same outfit can be worn
 * by another build at the same mesh quality.
 */

/** A triangle soup in metres, Y up, the figure facing +Z. */
export interface RawMesh {
  positions: Float32Array;
  indices: Uint32Array;
}

/** Skin parts a captured garment may cover. The head is left to the wig. */
export const CAPTURE_PARTS = [
  'body.torso', 'body.neck', 'body.arm.L', 'body.arm.R', 'body.leg.L', 'body.leg.R', 'body.foot.L', 'body.foot.R',
] as const;
export type CapturePart = typeof CAPTURE_PARTS[number];

export interface CapturedPart {
  /** Vertex count of the skin part it was measured on; wearing checks it. */
  vertices: number;
  /** Height of the raw surface over each skin vertex in metres, or -1 where nothing was hit. */
  heights: number[];
  /** Cloth coverage per skin vertex, smoothed, in [-1, 1]: positive is cloth. */
  cover: number[];
}

export interface CapturedOutfit {
  schema: 'parahuman-outfit/1';
  quality: HumanQuality;
  /** Whether the feet it was measured on had toes; the wearer builds the same feet. */
  toes: boolean;
  /** Least distance the rebuilt cloth keeps from the skin, metres. */
  ease: number;
  parts: Partial<Record<CapturePart | 'body.skin', CapturedPart>>;
  /** Basis the outfit was carved or captured on (`'mpfb'` or `'legacy'`). */
  basis?: 'mpfb' | 'legacy';
  /**
   * Per-garment carved cloth residuals keyed by mesh name (e.g. `'garment.cloak'`,
   * `'garment.robe'`, `'garment.tunic'`, `'garment.boots'`, `'body.skin'`).
   * `heights[v]` is the residual outward displacement in metres along the vertex normal
   * and `cover[v]` is a smooth blend weight in `[0, 1]`.
   */
  garmentResiduals?: Record<string, CapturedPart>;
  /** Unmodeled hanging silhouette volume detected during orbit cloth carving (capes, robes, skirts). */
  hangingDetected?: {
    cape: boolean;
    robeSkirt: boolean;
    residualShare: number;
  };
}

export interface RegistrationReport {
  /** Raw-to-body transform: p_body = scale * R_y(yawDeg) * p_raw + translation. */
  scale: number;
  yawDeg: number;
  translation: [number, number, number];
  /** Mean and 90th-percentile distance of the inlier skin samples, millimetres. */
  residualMm: number;
  p90Mm: number;
  inliers: number;
  samples: number;
}

export interface CaptureReport {
  registration: RegistrationReport;
  /** Per skin part: covered fraction, mean and largest cloth height (mm), and how much of it hangs clear. */
  parts: Record<string, { coverage: number; meanHeightMm: number; maxHeightMm: number; hangingFraction: number; missed: number;
    /** Fraction of the part's skin standing out of the hull, where no cloth could be measured. */
    outside: number }>;
  /** Height above which a covered point is treated as cloth, millimetres. */
  clothThresholdMm: number;
}

export interface CaptureOptions {
  /** Points standing further than this off the skin count as hanging cloth (robe, cape), metres. */
  hanging?: number;
  /** Ease kept by the rebuilt garment, metres. */
  ease?: number;
  /** Radius over which measured heights are averaged, metres: a mesher's
   * surface noise is finer than this, the folds worth keeping are wider. */
  smoothing?: number;
  /** Fraction of skin samples treated as bare for registration. */
  inlierFraction?: number;
  iterations?: number;
  /** Parts known to be clothed whatever their measured height: cloth that
   * hugs the skin (boots, leggings, gloves) cannot be told from skin by shape
   * alone, so the dressing mask or the outfit brief says so instead. */
  covered?: readonly CapturePart[];
  /** Centre of the automatic yaw sweep (±12°), degrees: for a mesh that faces well off +z. */
  yawGuess?: number;
  /** Starting raw-to-body transform; skips the automatic yaw sweep. */
  initial?: { scale: number; yawDeg: number; translation: [number, number, number] };
}

// ---------------------------------------------------------------------------
// Spatial index over the raw triangles.

export class TriangleGrid {
  readonly positions: Float32Array;
  readonly indices: Uint32Array;
  private readonly cell: number;
  private readonly min: Vector3;
  private readonly cells = new Map<number, number[]>();
  private readonly dims: [number, number, number];
  /** Triangle of the last `closest` hit. */
  lastTriangle = -1;

  constructor(mesh: RawMesh, cell = 0.025) {
    this.positions = mesh.positions; this.indices = mesh.indices; this.cell = cell;
    const p = mesh.positions, min = new Vector3(Infinity, Infinity, Infinity), max = new Vector3(-Infinity, -Infinity, -Infinity);
    for (let i = 0; i < p.length; i += 3) {
      min.x = Math.min(min.x, p[i]); min.y = Math.min(min.y, p[i + 1]); min.z = Math.min(min.z, p[i + 2]);
      max.x = Math.max(max.x, p[i]); max.y = Math.max(max.y, p[i + 1]); max.z = Math.max(max.z, p[i + 2]);
    }
    this.min = min.subScalar(cell);
    this.dims = [0, 1, 2].map(k => Math.ceil((max.getComponent(k) - this.min.getComponent(k)) / cell) + 2) as [number, number, number];
    const ix = mesh.indices;
    for (let t = 0; t < ix.length / 3; t++) {
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) {
        const v = p[ix[t * 3 + j] * 3 + k];
        lo[k] = Math.min(lo[k], v); hi[k] = Math.max(hi[k], v);
      }
      const a = lo.map((v, k) => this.coord(v, k)), b = hi.map((v, k) => this.coord(v, k));
      for (let x = a[0]; x <= b[0]; x++) for (let y = a[1]; y <= b[1]; y++) for (let z = a[2]; z <= b[2]; z++) {
        const key = this.key(x, y, z);
        let list = this.cells.get(key);
        if (!list) this.cells.set(key, list = []);
        list.push(t);
      }
    }
  }

  private coord(v: number, k: number) {
    return Math.max(0, Math.min(this.dims[k] - 1, Math.floor((v - this.min.getComponent(k)) / this.cell)));
  }
  private key(x: number, y: number, z: number) { return (x * this.dims[1] + y) * this.dims[2] + z; }

  /** Unit normal of triangle `t` from its winding. */
  normal(t: number, out = new Vector3()) {
    const a = this.corner(t, 0, new Vector3()), b = this.corner(t, 1, new Vector3()), c = this.corner(t, 2, new Vector3());
    return out.crossVectors(b.sub(a), c.sub(a)).normalize();
  }

  private corner(t: number, j: number, out: Vector3) {
    return out.fromArray(this.positions, this.indices[t * 3 + j] * 3);
  }

  /** Closest point on the surface within `radius`, or undefined. The search
   * box grows from one cell; a hit no further than the box's half-width is
   * exact, because every closer triangle must reach into the box. */
  closest(q: Vector3, radius: number, out = new Vector3()): number | undefined {
    const a = new Vector3(), b = new Vector3(), c = new Vector3(), p = new Vector3();
    let best = radius * radius, found = false;
    const seen = new Set<number>();
    for (let reach = this.cell; ; reach = Math.min(radius, reach * 2)) {
      const lo = [0, 1, 2].map(k => this.coord(q.getComponent(k) - reach, k));
      const hi = [0, 1, 2].map(k => this.coord(q.getComponent(k) + reach, k));
      for (let x = lo[0]; x <= hi[0]; x++) for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) {
        const list = this.cells.get(this.key(x, y, z));
        if (!list) continue;
        for (const t of list) {
          if (seen.has(t)) continue;
          seen.add(t);
          closestOnTriangle(q, this.corner(t, 0, a), this.corner(t, 1, b), this.corner(t, 2, c), p);
          const d = p.distanceToSquared(q);
          if (d < best) { best = d; out.copy(p); found = true; this.lastTriangle = t; }
        }
      }
      if ((found && best <= reach * reach) || reach >= radius) break;
    }
    return found ? Math.sqrt(best) : undefined;
  }

  /**
   * Distance along the ray to the last surface it leaves before `far`, when
   * starting inside the solid. Returns the first exit (a hit whose triangle
   * faces along the ray); falls back to the first hit of any facing when the
   * surface is not consistently wound.
   */
  exit(origin: Vector3, dir: Vector3, far: number): number | undefined {
    const a = new Vector3(), b = new Vector3(), c = new Vector3(), e1 = new Vector3(), e2 = new Vector3();
    const s = new Vector3(), h = new Vector3(), qv = new Vector3(), n = new Vector3();
    const seen = new Set<number>();
    let exitT = Infinity, anyT = Infinity;
    const steps = Math.ceil(far / (this.cell * 0.5));
    let lastKey = -1;
    for (let i = 0; i <= steps; i++) {
      const t = Math.min(far, i * this.cell * 0.5);
      if (t > exitT) break;
      const px = origin.x + dir.x * t, py = origin.y + dir.y * t, pz = origin.z + dir.z * t;
      const key = this.key(this.coord(px, 0), this.coord(py, 1), this.coord(pz, 2));
      if (key === lastKey) continue;
      lastKey = key;
      const list = this.cells.get(key);
      if (!list) continue;
      for (const tri of list) {
        if (seen.has(tri)) continue;
        seen.add(tri);
        this.corner(tri, 0, a); this.corner(tri, 1, b); this.corner(tri, 2, c);
        e1.subVectors(b, a); e2.subVectors(c, a);
        h.crossVectors(dir, e2);
        const det = e1.dot(h);
        if (Math.abs(det) < 1e-12) continue;
        const inv = 1 / det;
        s.subVectors(origin, a);
        const u = s.dot(h) * inv;
        if (u < 0 || u > 1) continue;
        qv.crossVectors(s, e1);
        const v = dir.dot(qv) * inv;
        if (v < 0 || u + v > 1) continue;
        const hit = e2.dot(qv) * inv;
        if (hit < 0 || hit > far) continue;
        anyT = Math.min(anyT, hit);
        n.crossVectors(e1, e2);
        if (n.dot(dir) > 0) exitT = Math.min(exitT, hit);
      }
    }
    if (Number.isFinite(exitT)) return exitT;
    return Number.isFinite(anyT) ? anyT : undefined;
  }
}

function closestOnTriangle(p: Vector3, a: Vector3, b: Vector3, c: Vector3, out: Vector3): Vector3 {
  // Ericson, Real-Time Collision Detection, 5.1.5.
  const ab = new Vector3().subVectors(b, a), ac = new Vector3().subVectors(c, a), ap = new Vector3().subVectors(p, a);
  const d1 = ab.dot(ap), d2 = ac.dot(ap);
  if (d1 <= 0 && d2 <= 0) return out.copy(a);
  const bp = new Vector3().subVectors(p, b), d3 = ab.dot(bp), d4 = ac.dot(bp);
  if (d3 >= 0 && d4 <= d3) return out.copy(b);
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return out.copy(a).addScaledVector(ab, d1 / (d1 - d3));
  const cp = new Vector3().subVectors(p, c), d5 = ab.dot(cp), d6 = ac.dot(cp);
  if (d6 >= 0 && d5 <= d6) return out.copy(c);
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return out.copy(a).addScaledVector(ac, d2 / (d2 - d6));
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) return out.copy(b).addScaledVector(c.clone().sub(b), (d4 - d3) / ((d4 - d3) + (d5 - d6)));
  const denom = 1 / (va + vb + vc);
  return out.copy(a).addScaledVector(ab, vb * denom).addScaledVector(ac, vc * denom);
}

// ---------------------------------------------------------------------------
// Skin samples in the human's current pose.

interface SkinPart { name: string; mesh: Mesh; points: Float64Array; normals: Float64Array; adjacency: Int32Array[] }

function posedSkin(human: HumanModel, names: readonly string[]): SkinPart[] {
  human.root.updateMatrixWorld(true);
  const parts: SkinPart[] = [];
  const v = new Vector3();
  for (const name of names) {
    const mesh = human.meshes[name];
    if (!mesh) continue;
    const g = mesh.geometry, count = g.getAttribute('position').count, ix = g.index!;
    const points = new Float64Array(count * 3);
    for (let i = 0; i < count; i++) {
      mesh.getVertexPosition(i, v).applyMatrix4(mesh.matrixWorld);
      points[i * 3] = v.x; points[i * 3 + 1] = v.y; points[i * 3 + 2] = v.z;
    }
    const normals = new Float64Array(count * 3), sets: Set<number>[] = Array.from({ length: count }, () => new Set());
    for (let t = 0; t < ix.count; t += 3) {
      const a = ix.getX(t), b = ix.getX(t + 1), c = ix.getX(t + 2);
      const ux = points[b * 3] - points[a * 3], uy = points[b * 3 + 1] - points[a * 3 + 1], uz = points[b * 3 + 2] - points[a * 3 + 2];
      const wx = points[c * 3] - points[a * 3], wy = points[c * 3 + 1] - points[a * 3 + 1], wz = points[c * 3 + 2] - points[a * 3 + 2];
      const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
      for (const k of [a, b, c]) { normals[k * 3] += nx; normals[k * 3 + 1] += ny; normals[k * 3 + 2] += nz; }
      sets[a].add(b); sets[a].add(c); sets[b].add(a); sets[b].add(c); sets[c].add(a); sets[c].add(b);
    }
    // Measure along the same normals the garment is rebuilt on (the mesh's
    // own, carried through the pose), so a height read in a crease (toes,
    // knuckles, the armpit) is laid back out in the same direction.
    const own = g.getAttribute('normal'), bind = g.getAttribute('position');
    const tip = new Vector3();
    for (let i = 0; i < count; i++) {
      if (own && mesh instanceof SkinnedMesh) {
        tip.fromBufferAttribute(bind, i).addScaledVector(v.fromBufferAttribute(own, i), 0.01);
        mesh.applyBoneTransform(i, tip).applyMatrix4(mesh.matrixWorld);
        mesh.getVertexPosition(i, v).applyMatrix4(mesh.matrixWorld);
        tip.sub(v);
        normals[i * 3] = tip.x; normals[i * 3 + 1] = tip.y; normals[i * 3 + 2] = tip.z;
      }
      const l = Math.hypot(normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2]) || 1;
      normals[i * 3] /= l; normals[i * 3 + 1] /= l; normals[i * 3 + 2] /= l;
    }
    parts.push({ name, mesh, points, normals, adjacency: sets.map(s => Int32Array.from(s)) });
  }
  return parts;
}

// ---------------------------------------------------------------------------
// Registration.

/**
 * Fit the raw mesh onto the body with a trimmed similarity ICP: yaw, uniform
 * scale and translation (meshers return an upright figure). The pairs kept
 * each round are the skin samples closest to the raw surface, which are the
 * bare ones (face, hands, any exposed skin); cloth stands off the skin and is
 * trimmed away, so it does not pull the body outward.
 */
export function registerRaw(human: HumanModel, raw: RawMesh, options: CaptureOptions = {}): { report: RegistrationReport; mesh: RawMesh } {
  const skin = posedSkin(human, Object.keys(human.meshes).filter(n => n.startsWith('body.')));
  const samples: Vector3[] = [], sampleNormals: Vector3[] = [];
  for (const part of skin) {
    const step = Math.max(1, Math.floor(part.points.length / 3 / 300));
    for (let i = 0; i < part.points.length / 3; i += step) {
      samples.push(new Vector3().fromArray(part.points, i * 3));
      sampleNormals.push(new Vector3().fromArray(part.normals, i * 3));
    }
  }
  const bodyMin = new Vector3(Infinity, Infinity, Infinity), bodyMax = new Vector3(-Infinity, -Infinity, -Infinity);
  for (const s of samples) { bodyMin.min(s); bodyMax.max(s); }
  const rawMin = new Vector3(Infinity, Infinity, Infinity), rawMax = new Vector3(-Infinity, -Infinity, -Infinity);
  for (let i = 0; i < raw.positions.length; i += 3) {
    const p = new Vector3().fromArray(raw.positions, i);
    rawMin.min(p); rawMax.max(p);
  }
  // Start: stand the raw figure on the body's floor at the body's height.
  let scale = (bodyMax.y - bodyMin.y) / Math.max(1e-6, rawMax.y - rawMin.y), yaw = 0;
  const rawCenter = rawMin.clone().add(rawMax).multiplyScalar(0.5), bodyCenter = bodyMin.clone().add(bodyMax).multiplyScalar(0.5);
  let translation = new Vector3(bodyCenter.x - scale * rawCenter.x, bodyMin.y - scale * rawMin.y, bodyCenter.z - scale * rawCenter.z);
  const grid = new TriangleGrid(raw, 0.025);
  const keep = options.inlierFraction ?? 0.35, iterations = options.iterations ?? 40;
  const toRaw = (p: Vector3) => {
    const q = p.clone().sub(translation).divideScalar(scale);
    const c = Math.cos(-yaw), s = Math.sin(-yaw);
    return new Vector3(c * q.x + s * q.z, q.y, -s * q.x + c * q.z);
  };
  const toBody = (p: Vector3) => {
    const c = Math.cos(yaw), s = Math.sin(yaw);
    return new Vector3(c * p.x + s * p.z, p.y, -s * p.x + c * p.z).multiplyScalar(scale).add(translation);
  };
  let pairs: { body: Vector3; raw: Vector3; normal: Vector3; d: number }[] = [];
  const hit = new Vector3();
  // Start from the best of a coarse yaw sweep about the figure's centre: a few
  // degrees off, the hands sit centimetres from their own fingers and the
  // trimmed fit settles on the wrong ones.
  const trimmedError = () => {
    const d: number[] = [];
    for (let i = 0; i < samples.length; i += 2) d.push(grid.closest(toRaw(samples[i]), 0.08 / scale, hit) ?? 0.08 / scale);
    d.sort((a, b) => a - b);
    return d.slice(0, Math.max(6, Math.floor(d.length * keep))).reduce((sum, v) => sum + v, 0);
  };
  const pivot = bodyCenter.clone();
  const turnAbout = (angle: number) => {
    const c = Math.cos(angle), sn = Math.sin(angle);
    const r = rawCenter;
    translation = pivot.clone().sub(new Vector3(c * r.x + sn * r.z, r.y, -sn * r.x + c * r.z).multiplyScalar(scale));
    translation.y = bodyMin.y - scale * rawMin.y;
    yaw = angle;
  };
  // Two error models share one Gauss-Newton step.
  // 'hull' asks only that the body fit inside the raw hull: a sample poking
  // out of the cloth costs fully (unless it is far out: a shape the mesher
  // drew differently), one on the surface (bare skin) costs fully, one a
  // little under it costs a little (cloth thickness is unknown) and one far
  // under it (a skirt, a cloak) almost nothing. Every sample takes part, so
  // the torso, legs and soles pin yaw and scale and the basin is wide.
  // 'trimmed' then fits the closest fraction exactly, which is the bare skin.
  // (Keeping the hull term to the end lets tight cloth and penetrations bias
  // the scale; the trimmed fit is exact on clean data and holds to about a
  // millimetre under 3 mm of surface jitter.)
  const refine = (mode: 'hull' | 'trimmed', rounds: number) => {
    for (let it = 0; it < rounds; it++) {
      pairs = [];
      const c0 = Math.cos(yaw), s0 = Math.sin(yaw);
      samples.forEach((b, k) => {
        const d = grid.closest(toRaw(b), 0.08 / scale, hit);
        if (d === undefined) return;
        // Keep only pairs facing the same way: a sample under the arm whose
        // closest raw surface is the inside of the sleeve is not poking out.
        const nr = grid.normal(grid.lastTriangle), sn = sampleNormals[k];
        if (sn.x * (c0 * nr.x + s0 * nr.z) + sn.y * nr.y + sn.z * (-s0 * nr.x + c0 * nr.z) < 0.3) return;
        pairs.push({ body: b, raw: hit.clone(), normal: nr, d: d * scale });
      });
      if (mode === 'trimmed') {
        pairs.sort((x, y) => x.d - y.d);
        pairs = pairs.slice(0, Math.max(12, Math.floor(pairs.length * keep)));
      }
      // Point-to-plane Gauss-Newton step in (scale, yaw, translation): the
      // error is the distance from each body sample to the tangent plane of
      // its closest raw point. Converges in a few rounds where point-to-point
      // ICP creeps along the surface for a hundred.
      const c = Math.cos(yaw), sn = Math.sin(yaw);
      const A = Array.from({ length: 5 }, () => new Float64Array(5)), g = new Float64Array(5);
      for (const { body, raw: r, normal: nr } of pairs) {
        const rr = new Vector3(c * r.x + sn * r.z, r.y, -sn * r.x + c * r.z);
        const dr = new Vector3(-sn * r.x + c * r.z, 0, -c * r.x - sn * r.z).multiplyScalar(scale);
        const n = new Vector3(c * nr.x + sn * nr.z, nr.y, -sn * nr.x + c * nr.z);
        const e = n.dot(rr.clone().multiplyScalar(scale).add(translation).sub(body));
        const J = [n.dot(rr), n.dot(dr), n.x, n.y, n.z];
        // e > 0: the sample lies under the raw surface.
        const w = mode === 'trimmed' ? 1 : e <= 0 ? 1 / (1 + (e / 0.008) ** 2) ** 2
          : (0.03 + 0.97 * Math.exp(-((e / 0.003) ** 2))) / (1 + (e / 0.04) ** 2) ** 2;
        for (let i = 0; i < 5; i++) { g[i] += w * J[i] * e; for (let j = 0; j < 5; j++) A[i][j] += w * J[i] * J[j]; }
      }
      for (let i = 0; i < 5; i++) A[i][i] += 1e-9 + A[i][i] * 1e-6;
      const delta = solve(A, Array.from(g, v => -v));
      if (!delta) break;
      scale += delta[0]; yaw += delta[1];
      translation.add(new Vector3(delta[2], delta[3], delta[4]));
      if (Math.abs(delta[0]) < 1e-6 && Math.abs(delta[1]) < 1e-6 && Math.hypot(delta[2], delta[3], delta[4]) < 1e-6) break;
    }
    return pairs.reduce((sum, p) => sum + p.d, 0) / Math.max(1, pairs.length);
  };
  if (options.initial) {
    scale = options.initial.scale; yaw = options.initial.yawDeg * Math.PI / 180;
    translation = new Vector3(...options.initial.translation);
  } else {
    let best = { angle: 0, error: Infinity };
    for (let deg = -12; deg <= 12; deg += 1.5) {
      turnAbout((deg + (options.yawGuess ?? 0)) * Math.PI / 180);
      const error = trimmedError();
      if (error < best.error) best = { angle: yaw, error };
    }
    turnAbout(best.angle);
    refine('hull', Math.max(10, Math.round(iterations / 2)));
  }
  refine('trimmed', iterations);
  const positions = new Float32Array(raw.positions.length);
  const v = new Vector3();
  for (let i = 0; i < positions.length; i += 3) toBody(v.fromArray(raw.positions, i)).toArray(positions, i);
  const distances = pairs.map(p => p.d).sort((a, b) => a - b);
  return {
    mesh: { positions, indices: raw.indices },
    report: {
      scale, yawDeg: yaw * 180 / Math.PI, translation: translation.toArray() as [number, number, number],
      residualMm: 1000 * distances.reduce((s, d) => s + d, 0) / Math.max(1, distances.length),
      p90Mm: 1000 * (distances[Math.floor(distances.length * 0.9)] ?? 0),
      inliers: pairs.length, samples: samples.length,
    },
  };
}

/** Gaussian elimination with partial pivoting; undefined when singular. */
function solve(A: Float64Array[], b: number[]): number[] | undefined {
  const n = b.length, m = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
    if (Math.abs(m[pivot][col]) < 1e-15) return undefined;
    [m[col], m[pivot]] = [m[pivot], m[col]];
    for (let r = col + 1; r < n; r++) {
      const f = m[r][col] / m[col][col];
      for (let k = col; k <= n; k++) m[r][k] -= f * m[col][k];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let sum = m[r][n];
    for (let k = r + 1; k < n; k++) sum -= m[r][k] * x[k];
    x[r] = sum / m[r][r];
  }
  return x;
}

// ---------------------------------------------------------------------------
// Measurement.

/**
 * Measure clothing on `human` (bare, posed as the raw figure stands) from a
 * raw mesh in the same pose. The raw mesh is registered first unless
 * `registered` says it already sits in the body's frame.
 */
export function captureOutfit(human: HumanModel, raw: RawMesh, options: CaptureOptions & { registered?: boolean } = {}):
  { outfit: CapturedOutfit; report: CaptureReport; registered: RawMesh } {
  const registration = options.registered
    ? { mesh: raw, report: { scale: 1, yawDeg: 0, translation: [0, 0, 0] as [number, number, number], residualMm: 0, p90Mm: 0, inliers: 0, samples: 0 } }
    : registerRaw(human, raw, options);
  const grid = new TriangleGrid(registration.mesh, 0.02);
  const hanging = options.hanging ?? 0.045, ease = options.ease ?? 0.004;
  const threshold = Math.max(0.006, 2.5 * registration.report.residualMm / 1000);
  const inset = 0.03, far = 0.35;
  const parts: CapturedOutfit['parts'] = {};
  const report: CaptureReport = { registration: registration.report, parts: {}, clothThresholdMm: threshold * 1000 };
  const origin = new Vector3(), dir = new Vector3(), near = new Vector3(), toward = new Vector3();
  for (const part of posedSkin(human, CAPTURE_PARTS)) {
    const count = part.points.length / 3, heights = new Array<number>(count);
    let outside = 0;
    for (let i = 0; i < count; i++) {
      dir.fromArray(part.normals, i * 3);
      origin.fromArray(part.points, i * 3).addScaledVector(dir, -inset);
      const t = grid.exit(origin, dir, far + inset);
      heights[i] = t === undefined ? -1 : Math.max(0, t - inset);
      // Skin standing out of the hull (a limb the mesher drew elsewhere, a
      // body thicker than the one meshed) has no cloth over it to measure:
      // its ray would cross to some other surface.
      origin.fromArray(part.points, i * 3);
      if (grid.closest(origin, 0.15, near) !== undefined
        && origin.sub(near).dot(grid.normal(grid.lastTriangle, toward)) > threshold) { heights[i] = -1; outside++; }
    }
    // A ray that slips past the cloth (into the armpit, between the legs) can
    // reach another limb. Cloth that really hangs clear does so together with
    // its neighbours, so cap each height at the local median plus a margin.
    for (let pass = 0; pass < 2; pass++) {
      const capped = heights.slice();
      for (let i = 0; i < count; i++) {
        // Two rings, so a rim point (a wrist, an ankle) with a few spiked
        // neighbours of its own still sees the cloth around it.
        const ring = new Set<number>();
        for (const j of part.adjacency[i]) { ring.add(j); for (const k of part.adjacency[j]) if (k !== i) ring.add(k); }
        const around = [...ring].map(j => heights[j]).filter(h => h >= 0).sort((a, b) => a - b);
        if (around.length < 3 || heights[i] < 0) continue;
        capped[i] = Math.min(heights[i], around[around.length >> 1] + 0.02);
      }
      heights.splice(0, count, ...capped);
    }
    // Fill the rays that found no surface (thin toes and fingers, where the
    // inset start passes clean through) from their measured neighbours.
    const missed = heights.filter(h => h < 0).length;
    for (let pass = 0; pass < 8 && heights.some(h => h < 0); pass++) {
      const filled = heights.slice();
      for (let i = 0; i < count; i++) {
        if (heights[i] >= 0) continue;
        const around = [...part.adjacency[i]].map(j => heights[j]).filter(h => h >= 0);
        if (around.length) filled[i] = around.reduce((a, b) => a + b, 0) / around.length;
      }
      heights.splice(0, count, ...filled);
    }
    // Coverage: cloth where the surface stands clear of the skin, smoothed over
    // the skin so the cut runs as a clean line rather than speckle.
    const known = options.covered?.includes(part.name as CapturePart) ?? false;
    let cover = heights.map(h => h < 0 ? -1 : known ? 1 : Math.max(-1, Math.min(1, (h - threshold) / threshold)));
    for (let pass = 0; pass < 4; pass++) {
      cover = cover.map((c, i) => {
        const around = part.adjacency[i];
        if (!around.length) return c;
        let sum = c;
        for (const j of around) sum += cover[j];
        return sum / (around.length + 1);
      });
    }
    smoothHeights(part, heights, options.smoothing ?? 0.015);
    let covered = 0, sum = 0, max = 0, hang = 0;
    for (let i = 0; i < count; i++) {
      if (cover[i] <= 0) continue;
      covered++; sum += Math.max(0, heights[i]); max = Math.max(max, heights[i]);
      if (heights[i] > hanging) hang++;
    }
    report.parts[part.name] = {
      coverage: covered / count, meanHeightMm: covered ? 1000 * sum / covered : 0, maxHeightMm: 1000 * max,
      hangingFraction: covered ? hang / covered : 0, missed, outside: outside / count,
    };
    if (covered) parts[part.name as CapturePart] = {
      vertices: count,
      heights: heights.map(h => Math.round(h * 1e5) / 1e5),
      cover: cover.map(c => Math.round(c * 1e3) / 1e3),
    };
  }
  const toes = human.meshes['body.foot.L']?.userData.toes !== false;
  return { outfit: { schema: 'parahuman-outfit/1', quality: human.quality, toes, ease, parts }, report, registered: registration.mesh };
}

/** Gaussian average of the heights over a fixed distance on the skin, so a
 * dense patch (the refined chest panel) is smoothed as far as a coarse one. */
function smoothHeights(part: SkinPart, heights: number[], radius: number): void {
  if (radius <= 0) return;
  const p = part.points, count = heights.length, out = heights.slice();
  const sigma2 = (radius / 2) ** 2, seen = new Int32Array(count).fill(-1);
  for (let i = 0; i < count; i++) {
    if (heights[i] < 0) continue;
    let sum = 0, weight = 0;
    const queue = [i];
    seen[i] = i;
    for (let q = 0; q < queue.length; q++) {
      const j = queue[q];
      const d2 = (p[j * 3] - p[i * 3]) ** 2 + (p[j * 3 + 1] - p[i * 3 + 1]) ** 2 + (p[j * 3 + 2] - p[i * 3 + 2]) ** 2;
      if (d2 > radius * radius) continue;
      if (heights[j] >= 0) { const w = Math.exp(-d2 / (2 * sigma2)); sum += w * heights[j]; weight += w; }
      for (const k of part.adjacency[j]) if (seen[k] !== i) { seen[k] = i; queue.push(k); }
    }
    out[i] = sum / weight;
  }
  heights.splice(0, count, ...out);
}

export function readCapturedOutfit(value: unknown): CapturedOutfit {
  const o = value as Partial<CapturedOutfit> | null;
  if (o?.schema !== 'parahuman-outfit/1' || !o.parts || typeof o.parts !== 'object' || !(Number(o.ease) >= 0)
    || !['low', 'medium', 'high'].includes(o.quality as string) || typeof o.toes !== 'boolean') {
    throw new Error('A captured outfit needs schema parahuman-outfit/1, a quality, toes, an ease and its measured parts.');
  }
  for (const [name, part] of Object.entries(o.parts)) {
    if ((!(CAPTURE_PARTS as readonly string[]).includes(name) && name !== 'body.skin') || !part || !Number.isInteger(part.vertices)
      || part.heights?.length !== part.vertices || part.cover?.length !== part.vertices) {
      throw new Error(`Captured part ${name} needs one height and one cover value per skin vertex.`);
    }
  }
  if (o.garmentResiduals !== undefined) {
    if (!o.garmentResiduals || typeof o.garmentResiduals !== 'object') {
      throw new Error('Captured outfit garmentResiduals must be an object keyed by garment mesh name.');
    }
    for (const [name, part] of Object.entries(o.garmentResiduals)) {
      if (!part || !Number.isInteger(part.vertices)
        || part.heights?.length !== part.vertices || part.cover?.length !== part.vertices) {
        throw new Error(`Captured garment residual ${name} needs one height and one cover value per vertex.`);
      }
    }
  }
  return o as CapturedOutfit;
}
