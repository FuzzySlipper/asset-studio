/**
 * Track 1 Parametric 2D Sewing-Pattern Wardrobe for the MPFB morph kernel.
 *
 * Cuts flat 2D sewing panels parametrically from the live morphed body's
 * cross-sections and landmarks, triangulates them, wraps and stitches them
 * around the body, drapes them deterministically via `drape.ts` (XPBD +
 * isometric cotangent bending + BodyField SDF & layer stacking), packs
 * distortion-free flat-panel UVs for virtual texturing, and audits coverage
 * with `cover.ts`.
 *
 * Pattern geometry, cross-section placement, belt gathering, and panel UV
 * packing are adapted from MeshTailor's `garment_core.js` (MIT license).
 */

import { BodyField, Cloth, type MeshLike } from './drape';
import { inspectGarmentCoverage, type GarmentCoverageReport } from './cover';
import type { MorphEvaluation } from './types';

export type PatternTunicStyle = 'tunic' | 'robe' | 'shirt' | 'longsleeve' | 'tee' | 'tank' | 'jerkin';
export type PatternNecklineStyle = 'crew' | 'v-neck' | 'slit' | 'scoop' | 'square' | 'mandarin' | 'folded';
export type PatternBottomStyle =
  | 'trousers'
  | 'breeches'
  | 'jeans'
  | 'shorts'
  | 'skirt'
  | 'long-skirt'
  | 'kilt'
  | 'loincloth';
export type PatternCloakStyle = 'short' | 'long' | 'tabard' | 'poncho' | 'coat' | 'waistcoat' | 'apron';
export type PatternBeltStyle = 'none' | 'cinched' | 'sash';
/** Shoes made on a last that is formed from the foot. */
export type LastedShoeStyle = 'laced-boots' | 'elastic-boots' | 'button-boots' | 'tall-boots' | 'low-shoes';
export type PatternBootStyle = 'none' | 'riding-boots' | 'boots' | 'sneakers' | LastedShoeStyle;

export interface TunicPatternOptions {
  /** End a shirt above the hem of the waistcoat worn over it, as one that is tucked in. */
  underWaistcoat?: boolean;
  /** Worn under a coat, whose fit was tuned over the sleeves as they are: leave short sleeves where they begin. */
  underCoat?: boolean;
  style: PatternTunicStyle;
  /** 0 = loose flowing drape, 1 = close tailored fit. */
  fit?: number;
  /** Independent garment volume (0 = trim, 0.5 = default, up to 1.5 = full fantasy billow). */
  fullness?: number;
  /** Continuous vertical hem shift in metres (+ longer, - shorter; 0 = style default). */
  hemLength?: number;
  /** Continuous sleeve length multiplier (0.2..1.35; 1 = style default, >1 extends toward wrist). */
  sleeveLength?: number;
  /** Front collar/neckline cut shape (default 'crew'). */
  neckline?: PatternNecklineStyle;
  /** Front neckline depth adjustment in metres (-0.035 high collar .. +0.14 deep V/scoop; 0 = default). */
  neckDepth?: number;
  /** Collar horizontal width adjustment in metres (-0.025 snug .. +0.045 wide; 0 = default). */
  neckWidth?: number;
  /** Independent A-line hem flare adjustment (-0.25..+0.65; 0 = default). */
  hemFlare?: number;
  /** Gather the waist with a cinched belt band. */
  belted?: boolean;
  /** Target triangle edge length in metres (default 0.022 for interactive speed). */
  edgeLength?: number;
  /** Simulation settle time in seconds (default 1.35 s). */
  settleSecs?: number;
  /** Optional prebuilt BodyField to reuse across layers. */
  field?: BodyField;
  /** Shorten jerkin/shirt cleanly to waist-bodice length when layered over a flared skirt. */
  overSkirt?: boolean;
  /** Height of the waistband under a top worn over a skirt without a belt. A top that ends above it is cut longer. */
  skirtTopY?: number;
  /** Extra length at the hem of a top worn over a skirt, in metres. */
  hemDrop?: number;
  /** Run cover_core coverage diagnostics (default true). */
  runCoverage?: boolean;
}

export interface CloakPatternOptions {
  style: 'short' | 'long';
  /** Optional prebuilt BodyField (with any inner tunic/robe already stacked via addLayer). */
  field?: BodyField;
  /** Optional inner garment mesh to stack onto the BodyField before draping the cloak. */
  underLayer?: { positions: Float32Array; thickness?: number };
  /** Target triangle edge length in metres (default 0.028). */
  edgeLength?: number;
  /** Simulation settle time in seconds (default 1.25 s). */
  settleSecs?: number;
  /** Run cover_core coverage diagnostics (default true). */
  runCoverage?: boolean;
}

export interface DrapedGarmentStats {
  verts: number;
  tris: number;
  drapeMs: number;
  strain95: number;
  insideCount: number;
  selfCrossings: number;
  coverage?: GarmentCoverageReport;
}

export interface ShoeOnFoot {
  /** Whether a point of the skin is out of sight inside a shoe. */
  hides: (x: number, y: number, z: number) => boolean;
  /** The outside of each shoe as one plain surface, with three bone shares per point, and the height of its top. */
  forms: { side: 1 | -1; points: Float32Array; tris: Uint32Array; names: readonly string[]; shares: Float32Array; top: number }[];
}

export type GarmentKind =
  | 'tunic'
  | 'robe'
  | 'shirt'
  | 'longsleeve'
  | 'tee'
  | 'tank'
  | 'jerkin'
  | 'trousers'
  | 'breeches'
  | 'jeans'
  | 'shorts'
  | 'skirt'
  | 'kilt'
  | 'loincloth'
  | 'cloak'
  | 'tabard'
  | 'poncho'
  | 'coat'
  | 'waistcoat'
  | 'apron'
  | 'belt'
  | 'boots'
  | 'sneakers'
  | 'armor'
  | 'external';

export interface DrapedGarmentResult {
  name: string;
  kind: GarmentKind;
  /** UV-split render vertex positions (3 floats/vert). */
  positions: Float32Array;
  /** Smooth outward vertex normals (3 floats/vert). */
  normals: Float32Array;
  /** Canonical distortion-free 2D sewing-pattern UVs in [0, 1]^2 (2 floats/vert). */
  uvs: Float32Array;
  /** Optional legacy v1 packTwoPanels UVs on the exact same vertex buffer for zero-break v1 texture fallback. */
  uvsV1?: Float32Array;
  /** Triangle indices into render vertices. */
  indices: Uint32Array;
  /** Per-vertex panel side (+1 front, -1 back, 0 single-panel/loop). */
  panelSide: Int8Array;
  /** Flat-pattern scale (UV units per metre) for consistent virtual-texture density. */
  uvScale: number;
  /** Points of two front edges that are buttoned to each other. */
  closure?: [number, number][];
  /** Belt Y band [y0, y1] in metres if belted. */
  beltBandY: [number, number] | null;
  /** Optional per-vertex leg side (+1 left leg, -1 right leg, 0 center/pelvis) for isolated leg skinning. */
  legSide?: Int8Array;
  /** Sewing panel before posing (+1 left sleeve, -1 right sleeve, 0 bodice). */
  sleeveSide?: Int8Array;
  /** Optional rigid bone binding (e.g. plate armor attached solidly to spine_03, upperarm_l, lowerarm_l, calf_l). */
  rigidBones?: Array<{ bone: string; weight: number }>;
  /** Optional weight transfer strategy hint for builder.ts. */
  weightMode?: 'all' | 'torso' | 'upperBody' | 'legSplit' | 'rigid' | 'shares';
  /** For `shares`: three weights per point, and which group of bones they belong to. */
  shares?: { names: readonly (readonly string[])[]; bones: readonly number[]; shares: Float32Array };
  /** What a shoe does to the leg inside it and the trousers near it. */
  shoe?: ShoeOnFoot;
  stats: DrapedGarmentStats;
}

export type Pt2 = [number, number];

export interface TunicSpec {
  top: Pt2[];
  sides: [number, number][]; // [y, halfWidth], top to bottom
  hemY: number;
  armholeY: number;
  neckDepth: number;
  neckline?: PatternNecklineStyle;
  sleeve?: { width: number };
  /** Leave left/right sides unsewn (open-sided heraldic tabard / surcoat). */
  openSides?: boolean;
}

export interface PatternOutline {
  outline: Pt2[];
  seam: boolean[];
  kinds: string[];
  W: (y: number) => number;
}

export interface PatternMesh2D {
  uv: Float64Array;
  side: Int8Array;
  open: Uint8Array;
  kind: string[];
  T: Uint32Array;
  n: number;
  nb: number;
  h: number;
  nF: number;
}

export interface ArmAxis {
  o: [number, number, number];
  a: [number, number, number];
  up: [number, number, number];
  fw: [number, number, number];
  /** Distance along upper-arm axis from `o` to elbow joint. */
  elbowDist?: number;
  /** Forearm unit axis from elbow to wrist for full-length sleeves. */
  a2?: [number, number, number];
  up2?: [number, number, number];
  fw2?: [number, number, number];
}

function sampleArmAxis(
  ax: ArmAxis,
  sl: number,
): { c: [number, number, number]; up: [number, number, number]; fw: [number, number, number] } {
  const { o, a, up, fw, elbowDist, a2, up2, fw2 } = ax;
  if (!a2 || !up2 || !fw2 || elbowDist === undefined) {
    return {
      c: [o[0] + a[0] * sl, o[1] + a[1] * sl, o[2] + a[2] * sl],
      up,
      fw,
    };
  }
  const rBlend = Math.min(0.045, elbowDist * 0.25);
  if (sl <= elbowDist - rBlend) {
    return {
      c: [o[0] + a[0] * sl, o[1] + a[1] * sl, o[2] + a[2] * sl],
      up,
      fw,
    };
  }
  if (sl >= elbowDist + rBlend) {
    const rem = sl - elbowDist;
    return {
      c: [
        o[0] + a[0] * elbowDist + a2[0] * rem,
        o[1] + a[1] * elbowDist + a2[1] * rem,
        o[2] + a[2] * elbowDist + a2[2] * rem,
      ],
      up: up2,
      fw: fw2,
    };
  }
  // Smooth quadratic Bezier bend across the elbow hinge + parallel-transported frame blend
  const t = (sl - (elbowDist - rBlend)) / (2 * rBlend);
  const u = 1 - t;
  const p0x = o[0] + a[0] * (elbowDist - rBlend);
  const p0y = o[1] + a[1] * (elbowDist - rBlend);
  const p0z = o[2] + a[2] * (elbowDist - rBlend);
  const p1x = o[0] + a[0] * elbowDist;
  const p1y = o[1] + a[1] * elbowDist;
  const p1z = o[2] + a[2] * elbowDist;
  const p2x = p1x + a2[0] * rBlend;
  const p2y = p1y + a2[1] * rBlend;
  const p2z = p1z + a2[2] * rBlend;
  const cx = u * u * p0x + 2 * u * t * p1x + t * t * p2x;
  const cy = u * u * p0y + 2 * u * t * p1y + t * t * p2y;
  const cz = u * u * p0z + 2 * u * t * p1z + t * t * p2z;
  const st = t * t * (3 - 2 * t);
  let ux = up[0] + (up2[0] - up[0]) * st;
  let uy = up[1] + (up2[1] - up[1]) * st;
  let uz = up[2] + (up2[2] - up[2]) * st;
  const ul = Math.hypot(ux, uy, uz) || 1;
  ux /= ul; uy /= ul; uz /= ul;
  let fx = fw[0] + (fw2[0] - fw[0]) * st;
  let fy = fw[1] + (fw2[1] - fw[1]) * st;
  let fz = fw[2] + (fw2[2] - fw[2]) * st;
  const fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl; fy /= fl; fz /= fl;
  return { c: [cx, cy, cz], up: [ux, uy, uz], fw: [fx, fy, fz] };
}

// ── 2D geometry helpers ──────────────────────────────────────────────────────

export function inPoly(x: number, y: number, poly: readonly Pt2[]): boolean {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a[1] > y) !== (b[1] > y) && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0]) c = !c;
  }
  return c;
}

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

function polyDist(x: number, y: number, poly: readonly Pt2[]): number {
  let d = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const sd = segDist(x, y, a[0], a[1], b[0], b[1]);
    if (sd < d) d = sd;
  }
  return d;
}

function bez(a: Pt2, c: Pt2, b: Pt2, n: number): Pt2[] {
  const o: Pt2[] = [];
  for (let k = 0; k <= n; k++) {
    const t = k / n, u = 1 - t;
    o.push([u * u * a[0] + 2 * u * t * c[0] + t * t * b[0], u * u * a[1] + 2 * u * t * c[1] + t * t * b[1]]);
  }
  return o;
}

export function hull2(pts: Pt2[]): Pt2[] {
  const sorted = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cr = (o: Pt2, a: Pt2, b: Pt2) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo: Pt2[] = [], up: Pt2[] = [];
  for (const p of sorted) {
    while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop();
    lo.push(p);
  }
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (up.length >= 2 && cr(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop();
    up.push(p);
  }
  lo.pop();
  up.pop();
  return lo.concat(up);
}

export function perim(h: readonly Pt2[]): number {
  let s = 0;
  for (let i = 0; i < h.length; i++) {
    const a = h[i], b = h[(i + 1) % h.length];
    s += Math.hypot(a[0] - b[0], a[1] - b[1]);
  }
  return s;
}

export function inflateHull(h: readonly Pt2[], by: number): { pts: Pt2[]; cx: number; cz: number } {
  let cx = 0, cz = 0;
  for (const p of h) { cx += p[0]; cz += p[1]; }
  cx /= h.length; cz /= h.length;
  return {
    pts: h.map((p) => {
      const dx = p[0] - cx, dz = p[1] - cz, l = Math.hypot(dx, dz) || 1;
      return [p[0] + (dx / l) * by, p[1] + (dz / l) * by] as Pt2;
    }),
    cx,
    cz,
  };
}

// ── Bowyer-Watson Delaunay triangulation inside a 2D outline ─────────────────

function delaunay(pts: readonly Pt2[]): [number, number, number][] {
  const n = pts.length;
  let lx = Infinity, ly = Infinity, hx = -Infinity, hy = -Infinity;
  for (const p of pts) {
    if (p[0] < lx) lx = p[0]; if (p[0] > hx) hx = p[0];
    if (p[1] < ly) ly = p[1]; if (p[1] > hy) hy = p[1];
  }
  const d = Math.max(hx - lx, hy - ly) * 20;
  const mx = (lx + hx) / 2, my = (ly + hy) / 2;
  const P: Pt2[] = pts.concat([[mx - d, my - d], [mx + d, my - d], [mx, my + d]]);
  let tris: [number, number, number][] = [[n, n + 1, n + 2]];

  const circ = (t: [number, number, number]): [number, number, number] => {
    const a = P[t[0]], b = P[t[1]], c = P[t[2]];
    const D = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
    if (Math.abs(D) < 1e-18) return [0, 0, Infinity];
    const a2 = a[0] * a[0] + a[1] * a[1];
    const b2 = b[0] * b[0] + b[1] * b[1];
    const c2 = c[0] * c[0] + c[1] * c[1];
    const ux = (a2 * (b[1] - c[1]) + b2 * (c[1] - a[1]) + c2 * (a[1] - b[1])) / D;
    const uy = (a2 * (c[0] - b[0]) + b2 * (a[0] - c[0]) + c2 * (b[0] - a[0])) / D;
    return [ux, uy, (a[0] - ux) ** 2 + (a[1] - uy) ** 2];
  };

  let C = tris.map(circ);
  for (let i = 0; i < n; i++) {
    const p = P[i];
    const bad: [number, number, number][] = [];
    const keepT: [number, number, number][] = [];
    const keepC: [number, number, number][] = [];
    for (let k = 0; k < tris.length; k++) {
      const c = C[k];
      if ((p[0] - c[0]) ** 2 + (p[1] - c[1]) ** 2 < c[2]) bad.push(tris[k]);
      else { keepT.push(tris[k]); keepC.push(c); }
    }
    const cnt = new Map<string, [number, number, number]>();
    for (const t of bad) {
      for (let e = 0; e < 3; e++) {
        const a = t[e], b = t[(e + 1) % 3];
        const key = a < b ? `${a},${b}` : `${b},${a}`;
        const v = cnt.get(key);
        cnt.set(key, v ? [v[0] + 1, a, b] : [1, a, b]);
      }
    }
    tris = keepT;
    C = keepC;
    for (const v of cnt.values()) {
      if (v[0] === 1) {
        const t: [number, number, number] = [v[1], v[2], i];
        tris.push(t);
        C.push(circ(t));
      }
    }
  }
  return tris.filter((t) => t[0] < n && t[1] < n && t[2] < n);
}

export function lattice(poly: readonly Pt2[], h: number, seed: number): Pt2[] {
  let lx = Infinity, ly = Infinity, hx = -Infinity, hy = -Infinity;
  for (const p of poly) {
    if (p[0] < lx) lx = p[0]; if (p[0] > hx) hx = p[0];
    if (p[1] < ly) ly = p[1]; if (p[1] > hy) hy = p[1];
  }
  // Anchor the hex grid in pattern coordinates with per-(r,c) hashing so small outline edits
  // never shift or scramble the interior triangulation across rows.
  const hash01 = (r: number, c: number, s: number): number => {
    let v = (Math.imul(r, 374761393) + Math.imul(c, 668265263) + Math.imul(s, 1442695041)) | 0;
    v = Math.imul(v ^ (v >>> 13), 1274126177);
    return ((v ^ (v >>> 16)) >>> 0) / 4294967296;
  };
  const out: Pt2[] = [];
  const dy = (h * Math.sqrt(3)) / 2;
  const r0 = Math.floor(ly / dy);
  const r1 = Math.ceil(hy / dy);
  const c0 = Math.floor(lx / h) - 1;
  const c1 = Math.ceil(hx / h) + 1;
  for (let r = r0; r <= r1; r++) {
    const y = r * dy;
    const xOff = (r & 1) !== 0 ? h / 2 : 0;
    for (let c = c0; c <= c1; c++) {
      const x = c * h + xOff;
      const px = x + (hash01(r, c, seed) - 0.5) * 0.25 * h;
      const py = y + (hash01(r, c, seed ^ 0x9e3779b9) - 0.5) * 0.25 * h;
      if (inPoly(px, py, poly) && polyDist(px, py, poly) > 0.55 * h) out.push([px, py]);
    }
  }
  return out;
}

export function meshPanel(boundary: readonly Pt2[], interior: readonly Pt2[], poly: readonly Pt2[]): [number, number, number][] {
  const pts = boundary.concat(interior);
  const T = delaunay(pts);
  return T.filter((t) => {
    const cx = (pts[t[0]][0] + pts[t[1]][0] + pts[t[2]][0]) / 3;
    const cy = (pts[t[0]][1] + pts[t[1]][1] + pts[t[2]][1]) / 3;
    return inPoly(cx, cy, poly);
  });
}

function buildNeckCurve(rPt: Pt2, lPt: Pt2, depth: number, style: PatternNecklineStyle): Pt2[] {
  const y0 = rPt[1];
  const w = Math.abs(rPt[0]);
  if (style === 'crew') {
    return bez(rPt, [0, y0 - depth], lPt, 14);
  }
  const lerpSeg = (a: Pt2, b: Pt2, steps: number, includeEnd = false): Pt2[] => {
    const out: Pt2[] = [];
    for (let k = 0; k < (includeEnd ? steps + 1 : steps); k++) {
      const t = k / steps;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
    return out;
  };
  if (style === 'v-neck') {
    const drop = Math.max(0.065, depth * 0.88);
    const tipHalf = Math.min(0.008, w * 0.10);
    return [
      ...lerpSeg(rPt, [tipHalf, y0 - drop], 6, false),
      [tipHalf, y0 - drop],
      [0, y0 - drop - 0.004],
      ...lerpSeg([-tipHalf, y0 - drop], lPt, 6, true),
    ];
  }
  if (style === 'slit') {
    const collarDrop = Math.max(0.026, Math.min(0.055, depth * 0.34));
    const slitDrop = Math.max(collarDrop + 0.075, depth * 1.12);
    const slitHalfTop = Math.min(0.022, w * 0.28);
    const slitHalfBot = 0.006;
    const cR = bez(rPt, [w * 0.55, y0 - collarDrop * 0.92], [slitHalfTop, y0 - collarDrop], 5);
    const cL = bez([-slitHalfTop, y0 - collarDrop], [-w * 0.55, y0 - collarDrop * 0.92], lPt, 5);
    return [
      ...cR.slice(0, -1),
      ...lerpSeg([slitHalfTop, y0 - collarDrop], [slitHalfBot, y0 - slitDrop], 4, false),
      [slitHalfBot, y0 - slitDrop],
      [0, y0 - slitDrop - 0.004],
      ...lerpSeg([-slitHalfBot, y0 - slitDrop], [-slitHalfTop, y0 - collarDrop], 4, false),
      ...cL,
    ];
  }
  if (style === 'scoop') {
    const drop = Math.max(0.065, depth * 0.78);
    const out: Pt2[] = [];
    const n = 16;
    const c1: Pt2 = [w * 0.92, y0 - drop * 1.08];
    const c2: Pt2 = [-w * 0.92, y0 - drop * 1.08];
    for (let k = 0; k <= n; k++) {
      const t = k / n;
      const u = 1 - t;
      out.push([
        u * u * u * rPt[0] + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t * t * t * lPt[0],
        u * u * u * rPt[1] + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t * t * t * lPt[1],
      ]);
    }
    return out;
  }
  if (style === 'square') {
    const drop = Math.max(0.055, depth * 0.72);
    const sw = w * 0.88;
    const cornerR: Pt2 = [sw, y0 - drop];
    const cornerL: Pt2 = [-sw, y0 - drop];
    return [
      ...lerpSeg(rPt, cornerR, 4, false),
      ...lerpSeg(cornerR, cornerL, 8, false),
      ...lerpSeg(cornerL, lPt, 4, true),
    ];
  }
  if (style === 'folded') {
    // High collar base with a crisp V-notch at front center; 3D folded turnover flange is extruded post-drape.
    const rise = 0.012;
    const drop = Math.max(0.036, depth * 0.42);
    return [
      ...lerpSeg(rPt, [w * 0.56, y0 + rise], 3, false),
      ...lerpSeg([w * 0.56, y0 + rise], [0, y0 - drop], 4, false),
      ...lerpSeg([0, y0 - drop], [-w * 0.56, y0 + rise], 4, false),
      ...lerpSeg([-w * 0.56, y0 + rise], lPt, 3, true),
    ];
  }
  // mandarin: snug stand-up collar rising slightly above the clavicle line with a small front notch
  const rise = Math.max(0.014, 0.024 - Math.max(0, depth - 0.08) * 0.25);
  const notch = Math.max(0.008, depth * 0.22);
  return [
    ...lerpSeg(rPt, [w * 0.65, y0 + rise], 3, false),
    ...lerpSeg([w * 0.65, y0 + rise], [0.012, y0 + rise - 0.004], 3, false),
    [0, y0 + rise - notch],
    ...lerpSeg([-0.012, y0 + rise - 0.004], [-w * 0.65, y0 + rise], 3, false),
    ...lerpSeg([-w * 0.65, y0 + rise], lPt, 3, true),
  ];
}

// ── Tunic / Robe 2D pattern outline & mesh ───────────────────────────────────

export function buildTunicOutline(m: TunicSpec): PatternOutline {
  const W = (y: number): number => {
    const s = m.sides;
    if (y >= s[0][0]) return s[0][1];
    for (let k = 1; k < s.length; k++) {
      if (y >= s[k][0]) {
        const t = (y - s[k][0]) / (s[k - 1][0] - s[k][0] || 1e-6);
        return s[k][1] + t * (s[k - 1][1] - s[k][1]);
      }
    }
    return s[s.length - 1][1];
  };

  const sideSeam = !m.openSides;
  const segs: [Pt2[], string, boolean][] = [];
  const hemL: Pt2 = [-W(m.hemY), m.hemY];
  const hemR: Pt2 = [W(m.hemY), m.hemY];
  const sideR: Pt2[] = [];
  for (let k = m.sides.length - 1; k >= 0; k--) {
    if (m.sides[k][0] > m.hemY && m.sides[k][0] < m.armholeY) sideR.push([m.sides[k][1], m.sides[k][0]]);
  }
  segs.push([[hemL, hemR], 'hem', false]);
  segs.push([[hemR, ...sideR, [W(m.armholeY), m.armholeY]], 'side', sideSeam]);

  const top = m.top;
  const tip = top[top.length - 1];
  let under: Pt2 | null = null;
  if (m.sleeve) {
    const a = top[top.length - 2];
    const dx = tip[0] - a[0], dy = tip[1] - a[1], l = Math.hypot(dx, dy) || 1;
    const w = m.sleeve.width;
    const sg = dx > 0 ? 1 : -1;
    under = [tip[0] + (sg * dy / l) * w, tip[1] - (sg * dx / l) * w];
    segs.push([[[W(m.armholeY), m.armholeY], under], 'underarm', true]);
    segs.push([[under, tip], 'cuff', false]);
  } else {
    segs.push([[[W(m.armholeY), m.armholeY], tip], 'armhole', false]);
  }
  segs.push([top.slice().reverse(), 'shoulder', true]);

  const mtop: Pt2[] = top.map((p) => [-p[0], p[1]]);
  const mtip = mtop[mtop.length - 1];
  segs.push([buildNeckCurve(top[0], mtop[0], m.neckDepth, m.neckline ?? 'crew'), 'neck', false]);
  segs.push([mtop, 'shoulder', true]);

  if (under) {
    const mu: Pt2 = [-under[0], under[1]];
    segs.push([[mtip, mu], 'cuff', false]);
    segs.push([[mu, [-W(m.armholeY), m.armholeY]], 'underarm', true]);
  } else {
    segs.push([[mtip, [-W(m.armholeY), m.armholeY]], 'armhole', false]);
  }
  const sideL: Pt2[] = [];
  for (let k = 0; k < m.sides.length; k++) {
    if (m.sides[k][0] > m.hemY && m.sides[k][0] < m.armholeY) sideL.push([-m.sides[k][1], m.sides[k][0]]);
  }
  segs.push([[[-W(m.armholeY), m.armholeY], ...sideL, hemL], 'side', sideSeam]);

  const outline: Pt2[] = [], seam: boolean[] = [], kinds: string[] = [];
  for (const [pts, kind, sm] of segs) {
    for (let k = 0; k < pts.length - 1; k++) {
      outline.push(pts[k]);
      seam.push(sm);
      kinds.push(kind);
    }
  }
  return { outline, seam, kinds, W };
}

function resamplePatternOutline(o: PatternOutline, h: number): { pts: Pt2[]; seam: boolean[]; kinds: string[]; onSeam: Uint8Array } {
  const pts: Pt2[] = [], seam: boolean[] = [], kinds: string[] = [];
  for (let i = 0; i < o.outline.length; i++) {
    const a = o.outline[i], b = o.outline[(i + 1) % o.outline.length];
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const k = Math.max(1, Math.round(L / h));
    for (let s = 0; s < k; s++) {
      pts.push([a[0] + ((b[0] - a[0]) * s) / k, a[1] + ((b[1] - a[1]) * s) / k]);
      seam.push(o.seam[i]);
      kinds.push(o.kinds[i]);
    }
  }
  const nb = pts.length;
  const onSeam = new Uint8Array(nb);
  for (let i = 0; i < nb; i++) onSeam[i] = seam[i] || seam[(i - 1 + nb) % nb] ? 1 : 0;
  return { pts, seam, kinds, onSeam };
}

export function buildTunicMesh(o: PatternOutline, h: number, backOutline?: PatternOutline): PatternMesh2D {
  const front = resamplePatternOutline(o, h);
  const { pts, seam, kinds, onSeam } = front;
  const nb = pts.length;

  const intF = lattice(pts, h, 7);
  const TF = meshPanel(pts, intF, pts);

  if (!backOutline) {
    const intB = lattice(pts, h, 13);
    const TB = meshPanel(pts, intB, pts);

    const uv: number[] = [], side: number[] = [], open: number[] = [], kind: string[] = [];
    const mapB = new Int32Array(nb);
    for (let i = 0; i < nb; i++) {
      uv.push(pts[i][0], pts[i][1]);
      side.push(onSeam[i] ? 0 : 1);
      open.push(onSeam[i] ? 0 : 1);
      kind.push(kinds[i]);
      mapB[i] = i;
    }
    for (let i = 0; i < nb; i++) {
      if (!onSeam[i]) {
        mapB[i] = uv.length / 2;
        uv.push(pts[i][0], pts[i][1]);
        side.push(-1);
        open.push(1);
        kind.push(kinds[i]);
      }
    }
    for (let i = 0; i < nb; i++) {
      if (onSeam[i] && (!seam[i] || !seam[(i - 1 + nb) % nb])) open[i] = 1;
    }
    const f0 = uv.length / 2;
    for (const p of intF) { uv.push(p[0], p[1]); side.push(1); open.push(0); kind.push(''); }
    const b0 = uv.length / 2;
    for (const p of intB) { uv.push(p[0], p[1]); side.push(-1); open.push(0); kind.push(''); }

    const T: number[] = [];
    for (const t of TF) T.push(t[0] < nb ? t[0] : f0 + t[0] - nb, t[1] < nb ? t[1] : f0 + t[1] - nb, t[2] < nb ? t[2] : f0 + t[2] - nb);
    for (const t of TB) {
      const a = t[0] < nb ? mapB[t[0]] : b0 + t[0] - nb;
      const b = t[1] < nb ? mapB[t[1]] : b0 + t[1] - nb;
      const c = t[2] < nb ? mapB[t[2]] : b0 + t[2] - nb;
      T.push(a, c, b);
    }

    return {
      uv: new Float64Array(uv),
      side: new Int8Array(side),
      open: new Uint8Array(open),
      kind,
      T: new Uint32Array(T),
      n: uv.length / 2,
      nb,
      h,
      nF: TF.length,
    };
  }

  // Asymmetric front/back pattern (e.g. V-neck, slit, scoop, square front with tailored back nape)
  const back = resamplePatternOutline(backOutline, h);
  const nbB = back.pts.length;
  const intB = lattice(back.pts, h, 13);
  const TB = meshPanel(back.pts, intB, back.pts);

  const uv: number[] = [], side: number[] = [], open: number[] = [], kind: string[] = [];
  const seamLookup = new Map<string, number>();
  const keyOf = (p: Pt2) => `${Math.round(p[0] * 10000)},${Math.round(p[1] * 10000)}`;
  for (let i = 0; i < nb; i++) {
    uv.push(pts[i][0], pts[i][1]);
    side.push(onSeam[i] ? 0 : 1);
    open.push(onSeam[i] ? 0 : 1);
    kind.push(kinds[i]);
    if (onSeam[i]) seamLookup.set(keyOf(pts[i]), i);
  }
  const mapB = new Int32Array(nbB);
  for (let j = 0; j < nbB; j++) {
    const matched = back.onSeam[j] ? seamLookup.get(keyOf(back.pts[j])) : undefined;
    if (matched !== undefined) {
      mapB[j] = matched;
    } else {
      mapB[j] = uv.length / 2;
      uv.push(back.pts[j][0], back.pts[j][1]);
      side.push(-1);
      open.push(1);
      kind.push(back.kinds[j]);
    }
  }
  for (let i = 0; i < nb; i++) {
    if (onSeam[i] && (!seam[i] || !seam[(i - 1 + nb) % nb])) open[i] = 1;
  }
  const f0 = uv.length / 2;
  for (const p of intF) { uv.push(p[0], p[1]); side.push(1); open.push(0); kind.push(''); }
  const b0 = uv.length / 2;
  for (const p of intB) { uv.push(p[0], p[1]); side.push(-1); open.push(0); kind.push(''); }

  const T: number[] = [];
  for (const t of TF) T.push(t[0] < nb ? t[0] : f0 + t[0] - nb, t[1] < nb ? t[1] : f0 + t[1] - nb, t[2] < nb ? t[2] : f0 + t[2] - nb);
  for (const t of TB) {
    const a = t[0] < nbB ? mapB[t[0]] : b0 + t[0] - nbB;
    const b = t[1] < nbB ? mapB[t[1]] : b0 + t[1] - nbB;
    const c = t[2] < nbB ? mapB[t[2]] : b0 + t[2] - nbB;
    T.push(a, c, b);
  }

  return {
    uv: new Float64Array(uv),
    side: new Int8Array(side),
    open: new Uint8Array(open),
    kind,
    T: new Uint32Array(T),
    n: uv.length / 2,
    nb,
    h,
    nF: TF.length,
  };
}

/**
 * Build two independent left/right front half-panel outlines for an open-front coat or waistcoat
 * sharing the exact shoulder, underarm, and side seam coordinates of the full back outline.
 */
export function buildOpenFrontOutlines(
  m: TunicSpec,
  frontGapAt: (y: number) => number,
  /** Least distance of a front edge from the middle. */
  least = 0.012,
): { frontR: PatternOutline; frontL: PatternOutline; back: PatternOutline } {
  const W = (y: number): number => {
    const s = m.sides;
    if (y >= s[0][0]) return s[0][1];
    for (let k = 1; k < s.length; k++) {
      if (y >= s[k][0]) {
        const t = (y - s[k][0]) / (s[k - 1][0] - s[k][0] || 1e-6);
        return s[k][1] + t * (s[k - 1][1] - s[k][1]);
      }
    }
    return s[s.length - 1][1];
  };

  const back = buildTunicOutline({
    ...m,
    neckline: m.neckline === 'folded' || m.neckline === 'mandarin' ? 'mandarin' : 'crew',
    neckDepth: Math.min(0.036, m.neckDepth * 0.45),
  });

  const top = m.top;
  const tip = top[top.length - 1];
  let under: Pt2 | null = null;
  if (m.sleeve) {
    const a = top[top.length - 2];
    const dx = tip[0] - a[0], dy = tip[1] - a[1], l = Math.hypot(dx, dy) || 1;
    const w = m.sleeve.width;
    const sg = dx > 0 ? 1 : -1;
    under = [tip[0] + (sg * dy / l) * w, tip[1] - (sg * dx / l) * w];
  }

  const sideR: Pt2[] = [];
  for (let k = m.sides.length - 1; k >= 0; k--) {
    if (m.sides[k][0] > m.hemY && m.sides[k][0] < m.armholeY) sideR.push([m.sides[k][1], m.sides[k][0]]);
  }

  const neckInner = top[0];
  const lapelBreakY = Math.max(m.hemY + 0.08, neckInner[1] - m.neckDepth);
  const frontEdgePtsR: Pt2[] = [];
  // Upper lapel edge from shoulder-neck corner to lapel break
  const nLapel = 5;
  for (let k = 0; k <= nLapel; k++) {
    const t = k / nLapel;
    const y = neckInner[1] + (lapelBreakY - neckInner[1]) * t;
    const gx = Math.max(least, Math.min(W(y) * 0.45, neckInner[0] * (1 - t) + frontGapAt(y) * t));
    frontEdgePtsR.push([gx, y]);
  }
  // Vertical open front edge from lapel break down to hem
  const nVert = 8;
  for (let k = 1; k <= nVert; k++) {
    const t = k / nVert;
    const y = lapelBreakY + (m.hemY - lapelBreakY) * t;
    const gx = Math.max(least, Math.min(W(y) * 0.48, frontGapAt(y)));
    frontEdgePtsR.push([gx, y]);
  }

  const hemGapR = frontEdgePtsR[frontEdgePtsR.length - 1];
  const hemR: Pt2 = [W(m.hemY), m.hemY];
  const segsR: [Pt2[], string, boolean][] = [
    [[hemGapR, hemR], 'hem', false],
    [[hemR, ...sideR, [W(m.armholeY), m.armholeY]], 'side', true],
  ];
  if (under) {
    segsR.push([[[W(m.armholeY), m.armholeY], under], 'underarm', true]);
    segsR.push([[under, tip], 'cuff', false]);
  } else {
    segsR.push([[[W(m.armholeY), m.armholeY], tip], 'armhole', false]);
  }
  segsR.push([top.slice().reverse(), 'shoulder', true]);
  segsR.push([frontEdgePtsR.slice(0, nLapel + 1), 'lapel', false]);
  segsR.push([frontEdgePtsR.slice(nLapel), 'front-open', false]);

  const assemble = (segs: [Pt2[], string, boolean][]): PatternOutline => {
    const outline: Pt2[] = [], seam: boolean[] = [], kinds: string[] = [];
    for (const [pts, kind, sm] of segs) {
      for (let k = 0; k < pts.length - 1; k++) {
        outline.push(pts[k]);
        seam.push(sm);
        kinds.push(kind);
      }
    }
    return { outline, seam, kinds, W };
  };

  // Mirror right half-panel to left half-panel (reversed winding to stay CCW in 2D!)
  const mirrorPts = (pts: Pt2[]): Pt2[] => pts.slice().reverse().map((p) => [-p[0], p[1]]);
  const segsL: [Pt2[], string, boolean][] = segsR.slice().reverse().map(([pts, kind, sm]) => [mirrorPts(pts), kind, sm]);

  return { frontR: assemble(segsR), frontL: assemble(segsL), back };
}

/**
 * Triangulate and stitch two separate open-front half-panels onto a continuous back panel.
 */
export function buildOpenFrontMesh(
  frontR: PatternOutline,
  frontL: PatternOutline,
  backOutline: PatternOutline,
  h: number,
): PatternMesh2D {
  const fR = resamplePatternOutline(frontR, h);
  const fL = resamplePatternOutline(frontL, h);
  const back = resamplePatternOutline(backOutline, h);

  // Cut the waistcoat away from the sleeve cap. Ease further into the front
  // for the moving upper arm, keeping the shoulder and side stitch points.
  if (frontR.kinds.includes('armhole')) {
    for (const panel of [fR, fL, back]) {
      const rim = panel.pts.filter((_, i) => panel.kinds[i] === 'armhole' && !panel.onSeam[i]);
      if (rim.length < 2) continue;
      const bottom = Math.min(...rim.map(p => p[1])) - h;
      const depth = Math.max(...rim.map(p => p[1])) + h - bottom;
      for (const p of rim) {
        const t = (p[1] - bottom) / depth;
        const scoop = Math.sin(Math.PI * t) * (1.25 - 0.5 * t);
        const inset = Math.min(0.034, depth * (panel === back ? 0.085 : 0.14));
        p[0] -= Math.sign(p[0]) * inset * scoop;
      }
    }
  }

  const intR = lattice(fR.pts, h, 7);
  const TR = meshPanel(fR.pts, intR, fR.pts);
  const intL = lattice(fL.pts, h, 11);
  const TL = meshPanel(fL.pts, intL, fL.pts);
  const intB = lattice(back.pts, h, 13);
  const TB = meshPanel(back.pts, intB, back.pts);

  const uv: number[] = [], side: number[] = [], open: number[] = [], kind: string[] = [];
  const seamLookup = new Map<string, number>();
  const keyOf = (p: Pt2) => `${Math.round(p[0] * 10000)},${Math.round(p[1] * 10000)}`;

  const mapR = new Int32Array(fR.pts.length);
  for (let i = 0; i < fR.pts.length; i++) {
    const idx = uv.length / 2;
    mapR[i] = idx;
    uv.push(fR.pts[i][0], fR.pts[i][1]);
    side.push(fR.onSeam[i] ? 0 : 1);
    open.push(fR.onSeam[i] ? 0 : 1);
    kind.push(fR.kinds[i]);
    if (fR.onSeam[i]) seamLookup.set(keyOf(fR.pts[i]), idx);
  }
  const mapL = new Int32Array(fL.pts.length);
  for (let i = 0; i < fL.pts.length; i++) {
    const idx = uv.length / 2;
    mapL[i] = idx;
    uv.push(fL.pts[i][0], fL.pts[i][1]);
    side.push(fL.onSeam[i] ? 0 : 1);
    open.push(fL.onSeam[i] ? 0 : 1);
    kind.push(fL.kinds[i]);
    if (fL.onSeam[i]) seamLookup.set(keyOf(fL.pts[i]), idx);
  }
  const nb = uv.length / 2;

  const mapB = new Int32Array(back.pts.length);
  for (let j = 0; j < back.pts.length; j++) {
    const matched = back.onSeam[j] ? seamLookup.get(keyOf(back.pts[j])) : undefined;
    if (matched !== undefined) {
      mapB[j] = matched;
    } else {
      mapB[j] = uv.length / 2;
      uv.push(back.pts[j][0], back.pts[j][1]);
      side.push(-1);
      open.push(1);
      kind.push(back.kinds[j]);
    }
  }

  const r0 = uv.length / 2;
  for (const p of intR) { uv.push(p[0], p[1]); side.push(1); open.push(0); kind.push(''); }
  const l0 = uv.length / 2;
  for (const p of intL) { uv.push(p[0], p[1]); side.push(1); open.push(0); kind.push(''); }
  const b0 = uv.length / 2;
  for (const p of intB) { uv.push(p[0], p[1]); side.push(-1); open.push(0); kind.push(''); }

  const T: number[] = [];
  for (const t of TR) T.push(t[0] < fR.pts.length ? mapR[t[0]] : r0 + t[0] - fR.pts.length, t[1] < fR.pts.length ? mapR[t[1]] : r0 + t[1] - fR.pts.length, t[2] < fR.pts.length ? mapR[t[2]] : r0 + t[2] - fR.pts.length);
  for (const t of TL) T.push(t[0] < fL.pts.length ? mapL[t[0]] : l0 + t[0] - fL.pts.length, t[1] < fL.pts.length ? mapL[t[1]] : l0 + t[1] - fL.pts.length, t[2] < fL.pts.length ? mapL[t[2]] : l0 + t[2] - fL.pts.length);
  for (const t of TB) {
    const a = t[0] < back.pts.length ? mapB[t[0]] : b0 + t[0] - back.pts.length;
    const b = t[1] < back.pts.length ? mapB[t[1]] : b0 + t[1] - back.pts.length;
    const c = t[2] < back.pts.length ? mapB[t[2]] : b0 + t[2] - back.pts.length;
    T.push(a, c, b);
  }

  return {
    uv: new Float64Array(uv),
    side: new Int8Array(side),
    open: new Uint8Array(open),
    kind,
    T: new Uint32Array(T),
    n: uv.length / 2,
    nb,
    h,
    nF: TR.length + TL.length,
  };
}

/**
 * Append a 3D folded turn-down collar (and optional turned-back coat lapels) along boundary edges
 * of a packed garment mesh, pushing the folded flap cleanly outside the composite BodyField.
 */
export function appendFoldedCollarAndLapels<
  R extends { P: Float32Array; U: Float32Array; Uv1?: Float32Array; T: Uint32Array; panelSide: Int8Array; sleeveSide?: Int8Array; scale: number },
>(
  packed: R,
  field: BodyField,
  neckCenter: [number, number, number],
  H: number,
  opts: {
    neckMaxY: number;
    neckMinY: number;
    /** The closed shirt's pattern identifies its exact neckline and front placket. */
    shirtPattern?: PatternMesh2D;
    /** The original cut defines both fold lines even when the drape rolls sideways. */
    coatPattern?: PatternMesh2D;
    collarWidth?: number;
    collarStand?: number;
    /** Vertical turn-down ratio of the collar outer tip relative to collarWidth (higher folds flatter onto shoulders). */
    foldDownRatio?: number;
    addLapels?: boolean;
    lapelMinY?: number;
    lapelWidth?: number;
  },
): R {
  const nv = packed.P.length / 3;
  const nT = packed.T.length / 3;
  // Find TRUE open boundary edges by spatial vertex identity (so stitched shoulder/side seams
  // that packTwoPanels duplicated for front/back UV islands are never mistaken for open edges).
  const posKey = (vi: number): string =>
    `${Math.round(packed.P[vi * 3] * 2000)}_${Math.round(packed.P[vi * 3 + 1] * 2000)}_${Math.round(packed.P[vi * 3 + 2] * 2000)}`;
  const vKeys = new Array<string>(nv);
  for (let i = 0; i < nv; i++) vKeys[i] = posKey(i);

  // Use the cut, before the shoulders settle or the UV seams split. A
  // single height band can miss the entire nape on a sloping shoulder.
  const rim = new Set<string>();
  let throat = -1;
  let foldZ = neckCenter[2];
  const pattern = opts.shirtPattern;
  if (pattern) {
    let backZ = Infinity;
    for (let i = 0; i < pattern.n; i++) {
      if (pattern.kind[i] !== 'neck') continue;
      rim.add(vKeys[i]);
      backZ = Math.min(backZ, packed.P[3 * i + 2]);
      if (pattern.side[i] > 0 && (throat < 0 || Math.abs(pattern.uv[2 * i]) < Math.abs(pattern.uv[2 * throat]))) {
        throat = i;
      }
    }
    // The chest centre can be in front of the neckline on a hunched
    // figure. Roll the collar outwards from the opening itself.
    if (throat >= 0) foldZ = (backZ + packed.P[3 * throat + 2]) / 2;
  }

  // Front outlines are sampled in order before splitting the UV islands.
  // Track their lapel intervals by the cut's height, not the posed vertex height.
  const lapelHeight = new Map<string, number>();
  const coat = opts.coatPattern;
  if (coat) {
    // nb ends after the two front outlines. Back-neck points come later.
    for (let i = 0; i < coat.n; i++) {
      if (coat.kind[i] === 'neck') rim.add(vKeys[i]);
      if (coat.kind[i] !== 'lapel') continue;
      for (const j of [i, i + 1]) lapelHeight.set(vKeys[j], coat.uv[j * 2 + 1]);
    }
  }
  const low = Math.min(...lapelHeight.values());
  const high = Math.max(...lapelHeight.values());

  const edgeCounts = new Map<string, { a: number; b: number; count: number }>();
  for (let t = 0; t < nT; t++) {
    const tri = [packed.T[t * 3], packed.T[t * 3 + 1], packed.T[t * 3 + 2]];
    for (let e = 0; e < 3; e++) {
      const a = tri[e], b = tri[(e + 1) % 3];
      const ka = vKeys[a], kb = vKeys[b];
      const key = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
      const rec = edgeCounts.get(key);
      if (rec) rec.count += 1;
      else edgeCounts.set(key, { a, b, count: 1 });
    }
  }

  const extraP: number[] = [];
  const extraU: number[] = [];
  const extraUv1: number[] = [];
  const extraSide: number[] = [];
  const extraT: number[] = [];
  const stand = opts.collarStand ?? 0.015 * H;
  const flapW = opts.collarWidth ?? 0.030 * H;
  const foldDownRatio = opts.foldDownRatio ?? 0.70;
  const radialScale = foldDownRatio >= 0.85 ? 0.76 : 0.92;
  const lapelW = opts.lapelWidth ?? 0.034 * H;
  const lapelMinY = opts.lapelMinY ?? (neckCenter[1] - 0.16 * H);

  // Compute torso UV bounds per panelSide and UV1-to-UV0 scale ratio so collar/lapel
  // flaps receive real, isotropic 1:1 texel density inside the garment's painted torso islands
  // (avoiding degenerate 0-area UV triangles that stretch boundary pixels into stripes).
  let hasAboveBand = false;
  let hasGapVerts = false;
  for (let i = 0; i < nv; i++) {
    const v = packed.U[i * 2 + 1];
    if (v > 0.582) hasAboveBand = true;
    else if (v > 0.562) hasGapVerts = true;
  }
  const torsoVLimit = hasAboveBand && !hasGapVerts ? 0.57 : 0.99;
  let fUMin = 0.02, fUMax = 0.48, bUMin = 0.52, bUMax = 0.98;
  let fVMin = 0.02, fVMax = torsoVLimit, bVMin = 0.02, bVMax = torsoVLimit;
  let hasFrontBounds = false, hasBackBounds = false;
  let uv1Sum = 0, uv0Sum = 0;
  for (let i = 0; i < nv; i++) {
    const u = packed.U[i * 2], v = packed.U[i * 2 + 1];
    if (v > torsoVLimit) continue;
    if (packed.panelSide[i] >= 0) {
      if (!hasFrontBounds) { fUMin = fUMax = u; fVMin = fVMax = v; hasFrontBounds = true; }
      else {
        if (u < fUMin) fUMin = u; if (u > fUMax) fUMax = u;
        if (v < fVMin) fVMin = v; if (v > fVMax) fVMax = v;
      }
    } else {
      if (!hasBackBounds) { bUMin = bUMax = u; bVMin = bVMax = v; hasBackBounds = true; }
      else {
        if (u < bUMin) bUMin = u; if (u > bUMax) bUMax = u;
        if (v < bVMin) bVMin = v; if (v > bVMax) bVMax = v;
      }
    }
  }
  if (packed.Uv1) {
    for (let t = 0; t < nT && uv0Sum < 5; t++) {
      const a = packed.T[t * 3], b = packed.T[t * 3 + 1];
      if (packed.panelSide[a] !== packed.panelSide[b]) continue;
      const d0 = Math.hypot(packed.U[b * 2] - packed.U[a * 2], packed.U[b * 2 + 1] - packed.U[a * 2 + 1]);
      const d1 = Math.hypot(packed.Uv1[b * 2] - packed.Uv1[a * 2], packed.Uv1[b * 2 + 1] - packed.Uv1[a * 2 + 1]);
      if (d0 > 1e-4 && d0 < 0.15 && d1 > 1e-4 && d1 < 0.15) {
        uv0Sum += d0;
        uv1Sum += d1;
      }
    }
  }
  const uvScale = packed.scale > 1e-4 ? packed.scale : 0.45;
  const uv1Ratio = uv0Sum > 1e-4 ? uv1Sum / uv0Sum : 0.5;
  const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);

  const addFlange = (edges: Array<[number, number]>, isLapel: boolean) => {
    if (edges.length === 0) return;
    const vertMap = new Map<number, [number, number]>(); // baseIdx -> [midIdx, tipIdx]
    const returns = new Map<number, number>();
    const getOrCreate = (vi: number, other: number): [number, number] => {
      // The stand meets at the top button. Each wing needs its own free
      // end there, otherwise the flap bridges the throat like a bib.
      const leftPoint = vi === throat && packed.U[2 * other] < packed.U[2 * vi];
      const key = leftPoint ? -1 : vi;
      const ex = vertMap.get(key);
      if (ex) return ex;
      const px = packed.P[vi * 3], py = packed.P[vi * 3 + 1], pz = packed.P[vi * 3 + 2];
      const pu = packed.U[vi * 2], pv = packed.U[vi * 2 + 1];
      const pu1 = packed.Uv1 ? packed.Uv1[vi * 2] : pu;
      const pv1 = packed.Uv1 ? packed.Uv1[vi * 2 + 1] : pv;
      const ps = packed.panelSide[vi];

      let mx: number, my: number, mz: number;
      let tx: number, ty: number, tz: number;
      let duMid = 0, dvMid = 0, duTip = 0, dvTip = 0;
      if (isLapel) {
        // Fold a wide 19th-century notched coat lapel cleanly across the upper chest,
        // sitting proudly (~6-9mm) in front of the coat panel from the collar notch down to lapelMinY.
        const sx = px >= 0 ? 1 : -1;
        const cutY = lapelHeight.get(vKeys[vi]);
        const t = cutY !== undefined ? (cutY - low) / Math.max(0.001, high - low)
          : clamp((py - lapelMinY) / Math.max(0.05, opts.neckMaxY - lapelMinY), 0, 1);
        // A tapered break at the button, a notch below the collar and a
        // rounded roll. Follow the front panel as it turns away over the chest.
        const taper = (0.12 + 0.88 * Math.pow(t, 0.72)) * (1 - 0.42 * Math.max(0, (t - 0.78) / 0.22));
        const w = lapelW * taper;
        const fall = (0.005 + 0.012 * (1 - t)) * H * taper;
        mx = px + sx * w * 0.45;
        my = py - fall * 0.45;
        tx = px + sx * w;
        ty = py - fall;
        const frontAt = (x: number, y: number) => {
          let z = pz - 0.024 * H;
          for (let j = 0; j < nv; j++) {
            if (packed.panelSide[j] < 0 || packed.sleeveSide?.[j]) continue;
            const dx = x - packed.P[3 * j], dy = y - packed.P[3 * j + 1];
            z = Math.max(z, packed.P[3 * j + 2] - (dx * dx + dy * dy) / (0.036 * H));
          }
          return z;
        };
        mz = frontAt(mx, my) + H * (0.004 + 0.004 * taper);
        tz = frontAt(tx, ty) + H * 0.0045;
        // Map lapel outward across the front coat chest panel at 1:1 texel density (sx matches +U in packTwoPanelsV2).
        const wEff = Math.max(w, 0.006 * H);
        duMid = sx * (wEff * 0.45) * uvScale;
        dvMid = -fall * 0.45 * uvScale;
        duTip = sx * wEff * uvScale;
        dvTip = -fall * uvScale;
      } else {
        // Stand-up collar ridge then natural turn-down folded flap resting against the shoulders/upper back
        let rx = px - neckCenter[0];
        let rz = pz - foldZ;
        const rl = Math.hypot(rx, rz) || 1;
        rx /= rl;
        rz /= rl;
        // Soften stand height toward the front V throat so collar transitions smoothly into the lapels
        const frontFrac = Math.max(0, rz);
        const localStand = stand * (1 - 0.34 * frontFrac * frontFrac);
        const localFlap = flapW * (0.92 + 0.16 * frontFrac);
        mx = px + rx * 0.005 * H;
        my = py + localStand;
        mz = pz + rz * 0.005 * H;
        tx = px + rx * localFlap * radialScale;
        ty = py + localStand - localFlap * foldDownRatio;
        tz = pz + rz * localFlap * radialScale;
        // Unfold collar UVs inward into the upper torso/shoulder fabric along the physical fold direction
        // (downward -V at front/back center, fanning outward ±U across the shoulders) with exact 1:1 arc-length density.
        const sMid = Math.hypot(mx - px, my - py, mz - pz);
        const sTip = sMid + Math.hypot(tx - mx, ty - my, tz - mz);
        const rawU = rx * 0.78;
        const rawV = -(0.58 + 0.42 * Math.abs(rz));
        const dLen = Math.hypot(rawU, rawV) || 1;
        const dirU = rawU / dLen;
        const dirV = rawV / dLen;
        duMid = dirU * sMid * uvScale;
        dvMid = dirV * sMid * uvScale;
        duTip = dirU * sTip * uvScale;
        dvTip = dirV * sTip * uvScale;

        if (pattern && throat >= 0 && ps > 0) {
          // Cut the points on the bias, sloping down and away from the
          // placket. Blend back into the narrower roll over the shoulder.
          const side = vi === throat ? (leftPoint ? -1 : 1) : Math.sign(rx);
          const center = Math.max(0, 1 - Math.abs(px - packed.P[3 * throat]) / (0.051 * H));
          const point = vi === throat ? 1 : 0;
          const spread = side * center * H;
          mx += side * point * 0.004 * H;
          my += center * 0.004 * H;
          tx += spread * (0.017 + 0.005 * point);
          ty -= center * (0.005 + 0.011 * point) * H;
          tz += center * 0.005 * H;
          // Pick up fabric beside the placket and below the painted
          // neckline. Otherwise each wing repeats the button and seam.
          duMid += spread * 0.019 * uvScale;
          duTip += spread * 0.029 * uvScale;
          dvMid -= 0.072 * H * uvScale;
          dvTip -= 0.072 * H * uvScale;
        }
      }

      const uLo = ps >= 0 ? fUMin : bUMin;
      const uHi = ps >= 0 ? fUMax : bUMax;
      const vLo = ps >= 0 ? fVMin : bVMin;
      const vHi = ps >= 0 ? fVMax : bVMax;
      const u1Lo = ps >= 0 ? 0.015 : 0.515;
      const u1Hi = ps >= 0 ? 0.485 : 0.985;

      const midU = clamp(pu + duMid, uLo, uHi);
      const midV = clamp(pv + dvMid, vLo, vHi);
      const tipU = clamp(pu + duTip, uLo, uHi);
      const tipV = clamp(pv + dvTip, vLo, vHi);

      const midIdx = nv + extraP.length / 3;
      extraP.push(mx, my, mz);
      extraU.push(midU, midV);
      if (packed.Uv1) {
        extraUv1.push(clamp(pu1 + duMid * uv1Ratio, u1Lo, u1Hi), clamp(pv1 + dvMid * uv1Ratio, 0.015, 0.985));
      }
      extraSide.push(ps);
      const tipIdx = nv + extraP.length / 3;
      extraP.push(tx, ty, tz);
      extraU.push(tipU, tipV);
      if (packed.Uv1) {
        extraUv1.push(clamp(pu1 + duTip * uv1Ratio, u1Lo, u1Hi), clamp(pv1 + dvTip * uv1Ratio, 0.015, 0.985));
      }
      extraSide.push(ps);
      if (isLapel) {
        // Turn the free edge under. Keep it wide enough to survive seam welding
        // and reuse cloth just inside the painted edge on both atlas layouts.
        returns.set(vi, nv + extraP.length / 3);
        extraP.push(tx + (mx - tx) * 0.14, ty + (my - ty) * 0.14, tz - 0.003 * H);
        extraU.push(tipU + (midU - tipU) * 0.14, tipV + (midV - tipV) * 0.14);
        if (packed.Uv1) {
          const j = extraUv1.length;
          extraUv1.push(extraUv1[j - 2] * 0.86 + extraUv1[j - 4] * 0.14,
            extraUv1[j - 1] * 0.86 + extraUv1[j - 3] * 0.14);
        }
        extraSide.push(ps);
      }
      vertMap.set(key, [midIdx, tipIdx]);
      return [midIdx, tipIdx];
    };

    const getPos = (idx: number): [number, number, number] => {
      if (idx < nv) return [packed.P[idx * 3], packed.P[idx * 3 + 1], packed.P[idx * 3 + 2]];
      const o = (idx - nv) * 3;
      return [extraP[o], extraP[o + 1], extraP[o + 2]];
    };
    const emitOrientedQuad = (i0: number, i1: number, i2: number, i3: number, wantX: number, wantY: number, wantZ: number) => {
      const p0 = getPos(i0), p1 = getPos(i1), p2 = getPos(i2);
      const e1x = p1[0] - p0[0], e1y = p1[1] - p0[1], e1z = p1[2] - p0[2];
      const e2x = p2[0] - p0[0], e2y = p2[1] - p0[1], e2z = p2[2] - p0[2];
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      if (nx * wantX + ny * wantY + nz * wantZ >= 0) {
        extraT.push(i0, i1, i2, i0, i2, i3);
      } else {
        extraT.push(i0, i2, i1, i0, i3, i2);
      }
    };

    for (const [a, b] of edges) {
      const [ma, ta] = getOrCreate(a, b);
      const [mb, tb] = getOrCreate(b, a);
      const pa = getPos(a), pb = getPos(b);
      const cx = 0.5 * (pa[0] + pb[0]);
      const cz = 0.5 * (pa[2] + pb[2]);
      let wx: number, wy: number, wz: number;
      if (isLapel) {
        wx = cx >= 0 ? 0.25 : -0.25;
        wy = 0.15;
        wz = 1.0;
      } else {
        let rx = cx - neckCenter[0];
        let rz = cz - foldZ;
        const rl = Math.hypot(rx, rz) || 1;
        wx = rx / rl;
        wy = 0.40;
        wz = rz / rl;
      }
      emitOrientedQuad(a, b, mb, ma, wx, wy, wz);
      emitOrientedQuad(ma, mb, tb, ta, wx, wy, wz);
      if (isLapel) emitOrientedQuad(ta, tb, returns.get(b)!, returns.get(a)!, Math.sign(cx), 0, -0.25);
    }
  };

  const neckEdges: Array<[number, number]> = [];
  const lapelEdges: Array<[number, number]> = [];
  const neckRadMax = 0.115 * H;
  for (const rec of edgeCounts.values()) {
    if (rec.count !== 1) continue;
    const { a, b } = rec;
    if (pattern) {
      if (rim.has(vKeys[a]) || rim.has(vKeys[b])) neckEdges.push([a, b]);
      continue;
    }
    if (coat) {
      if (lapelHeight.has(vKeys[a]) && lapelHeight.has(vKeys[b])) lapelEdges.push([a, b]);
      else if (rim.has(vKeys[a]) || rim.has(vKeys[b])) neckEdges.push([a, b]);
      continue;
    }
    const ax = packed.P[a * 3], ay = packed.P[a * 3 + 1], az = packed.P[a * 3 + 2];
    const bx = packed.P[b * 3], by = packed.P[b * 3 + 1], bz = packed.P[b * 3 + 2];
    const my = 0.5 * (ay + by);
    const mx = 0.5 * (ax + bx);
    const mz = 0.5 * (az + bz);
    const rNeck = Math.hypot(mx - neckCenter[0], mz - neckCenter[2]);
    if (
      opts.addLapels &&
      my >= lapelMinY &&
      my <= opts.neckMaxY &&
      mz > neckCenter[2] + 0.025 * H &&
      Math.abs(mx) < 0.145 * H &&
      Math.abs(ay - by) > Math.abs(ax - bx) * 0.40
    ) {
      lapelEdges.push([a, b]);
    } else if (my >= opts.neckMinY && my <= opts.neckMaxY && rNeck <= neckRadMax) {
      neckEdges.push([a, b]);
    }
  }

  addFlange(neckEdges, false);
  const collarVertCount = extraP.length / 3;
  if (opts.addLapels) addFlange(lapelEdges, true);
  if (extraP.length === 0) return packed;

  // Push newly appended collar/lapel vertices cleanly outside the composite BodyField.
  // Lapels fold over the outer coat chest (~0.0145 clearance), so give lapels extra clearance (~0.020)
  // so they sit proudly outside the coat front without clipping into it.
  const flangeP = new Float32Array(extraP);
  if (collarVertCount > 0) {
    const collarSlice = flangeP.subarray(0, collarVertCount * 3);
    field.pushOut(collarSlice, 0.011);
    field.exactOut(collarSlice, 0.010);
  }
  if (collarVertCount * 3 < flangeP.length) {
    const lapelSlice = flangeP.subarray(collarVertCount * 3);
    field.pushOut(lapelSlice, 0.0205);
    field.exactOut(lapelSlice, 0.0195);
  }

  const outP = new Float32Array(packed.P.length + flangeP.length);
  outP.set(packed.P);
  outP.set(flangeP, packed.P.length);

  const outU = new Float32Array(packed.U.length + extraU.length);
  outU.set(packed.U);
  outU.set(extraU, packed.U.length);

  let outUv1: Float32Array | undefined;
  if (packed.Uv1) {
    outUv1 = new Float32Array(packed.Uv1.length + extraUv1.length);
    outUv1.set(packed.Uv1);
    outUv1.set(extraUv1, packed.Uv1.length);
  }

  const outSide = new Int8Array(packed.panelSide.length + extraSide.length);
  outSide.set(packed.panelSide);
  outSide.set(extraSide, packed.panelSide.length);

  const outT = new Uint32Array(packed.T.length + extraT.length);
  outT.set(packed.T);
  outT.set(extraT, packed.T.length);

  const result = { ...packed, P: outP, U: outU, ...(outUv1 ? { Uv1: outUv1 } : {}), T: outT, panelSide: outSide };
  if (packed.sleeveSide) {
    result.sleeveSide = new Int8Array(outSide.length);
    result.sleeveSide.set(packed.sleeveSide);
  }
  return result;
}

// ── Body cross-sections for clean garment wrapping ───────────────────────────

export interface SectionResult {
  hull: Pt2[];
  parts: number;
  ranges: [number, number][];
}

export function sectionAt(
  field: BodyField,
  y: number,
  gridStep: number,
  near: number,
  follow?: [number, number][] | null,
): SectionResult | null {
  const lo = field.lo;
  const s = [0, 0, 0, 0];
  const x0 = lo[0], z0 = lo[2];
  const nx = Math.max(1, Math.floor((field.nx * field.cs) / gridStep));
  const nz = Math.max(1, Math.floor((field.nz * field.cs) / gridStep));
  const iso = -0.45 * gridStep;
  const inside = new Uint8Array(nx * nz);
  for (let i = 0; i < nx; i++) {
    for (let k = 0; k < nz; k++) {
      if (field.sample(x0 + i * gridStep, y, z0 + k * gridStep, s) && s[0] < iso) inside[i * nz + k] = 1;
    }
  }
  const lab = new Int32Array(nx * nz).fill(-1);
  const parts: { cells: number[]; lx: number; hx: number }[] = [];
  for (let c = 0; c < nx * nz; c++) {
    if (!inside[c] || lab[c] >= 0) continue;
    const q = [c], cells: number[] = [];
    lab[c] = parts.length;
    while (q.length) {
      const a = q.pop()!;
      cells.push(a);
      const i = (a / nz) | 0, k = a % nz;
      if (i + 1 < nx && inside[(i + 1) * nz + k] && lab[(i + 1) * nz + k] < 0) { lab[(i + 1) * nz + k] = parts.length; q.push((i + 1) * nz + k); }
      if (i - 1 >= 0 && inside[(i - 1) * nz + k] && lab[(i - 1) * nz + k] < 0) { lab[(i - 1) * nz + k] = parts.length; q.push((i - 1) * nz + k); }
      if (k + 1 < nz && inside[i * nz + k + 1] && lab[i * nz + k + 1] < 0) { lab[i * nz + k + 1] = parts.length; q.push(i * nz + k + 1); }
      if (k - 1 >= 0 && inside[i * nz + k - 1] && lab[i * nz + k - 1] < 0) { lab[i * nz + k - 1] = parts.length; q.push(i * nz + k - 1); }
    }
    let lx = Infinity, hx = -Infinity;
    for (const a of cells) {
      const x = x0 + ((a / nz) | 0) * gridStep;
      if (x < lx) lx = x; if (x > hx) hx = x;
    }
    parts.push({ cells, lx, hx });
  }
  if (!parts.length) return null;
  parts.sort((a, b) => b.cells.length - a.cells.length);

  let keep = [parts[0]];
  let klo = parts[0].lx, khi = parts[0].hx;
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of parts) {
      if (keep.includes(p) || p.cells.length < 0.25 * parts[0].cells.length) continue;
      const gap = Math.max(p.lx - khi, klo - p.hx);
      if (gap <= near) {
        keep.push(p);
        klo = Math.min(klo, p.lx);
        khi = Math.max(khi, p.hx);
        grew = true;
      }
    }
  }
  if (follow && follow.length) {
    const tol = 2 * gridStep;
    const f = parts.filter(
      (p) => p.cells.length >= 0.1 * parts[0].cells.length && follow.some((r) => p.lx <= r[1] + tol && p.hx >= r[0] - tol),
    );
    if (f.length) keep = f;
  }
  const pts: Pt2[] = [];
  for (const p of keep) {
    for (const a of p.cells) {
      const i = (a / nz) | 0;
      const k = a % nz;
      const gx = x0 + i * gridStep;
      const gz = z0 + k * gridStep;
      // Project boundary cells continuously onto the exact s[0] = iso contour along the XZ gradient
      // (matching the unbiased mean radius of the discrete grid while removing gridStep staircase jumps).
      const isBorder =
        i === 0 || i + 1 >= nx || k === 0 || k + 1 >= nz ||
        !inside[(i - 1) * nz + k] || !inside[(i + 1) * nz + k] ||
        !inside[i * nz + k - 1] || !inside[i * nz + k + 1];
      if (isBorder && field.sample(gx, y, gz, s) && s[0] < iso) {
        const gLen = Math.hypot(s[1], s[3]);
        if (gLen > 0.2) {
          const push = Math.min(gridStep, (iso - s[0]) / gLen);
          pts.push([gx + (s[1] / gLen) * push, gz + (s[3] / gLen) * push]);
          continue;
        }
      }
      pts.push([gx, gz]);
    }
  }
  if (pts.length < 3) return null;
  return { hull: hull2(pts), parts: keep.length, ranges: keep.map((p) => [p.lx, p.hx]) };
}

function sectionsDown(
  field: BodyField,
  ys: number[],
  gridStep: number,
  near: number,
  crotchY: number,
): (SectionResult | null)[] {
  const out: (SectionResult | null)[] = new Array(ys.length).fill(null);
  let follow: [number, number][] | null = null;
  for (let k = ys.length - 1; k >= 0; k--) {
    const y = ys[k];
    const sec = sectionAt(field, y, gridStep, near, follow && y < crotchY ? follow : null);
    out[k] = sec;
    if (sec && (follow || sec.parts >= 2 || y <= crotchY + 0.03)) follow = sec.ranges;
  }
  return out;
}

export interface ArcSplit {
  front: Pt2[];
  back: Pt2[];
  fl: number[];
  bl: number[];
}

export function splitArcs(loop: Pt2[], cz: number): ArcSplit {
  const L2: [number, number, number][] = [];
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i], b = loop[(i + 1) % loop.length];
    L2.push([a[0], a[1], 0]);
    if ((a[1] - cz) * (b[1] - cz) < 0) {
      const t = (cz - a[1]) / (b[1] - a[1]);
      L2.push([a[0] + t * (b[0] - a[0]), cz, 1]);
    }
  }
  let il = -1, ir = -1;
  for (let i = 0; i < L2.length; i++) {
    if (L2[i][2]) {
      if (il < 0 || L2[i][0] < L2[il][0]) il = i;
      if (ir < 0 || L2[i][0] > L2[ir][0]) ir = i;
    }
  }
  if (il < 0 || il === ir) {
    il = 0; ir = 0;
    for (let i = 0; i < L2.length; i++) {
      if (L2[i][0] < L2[il][0]) il = i;
      if (L2[i][0] > L2[ir][0]) ir = i;
    }
  }
  const walk = (a: number, b: number): Pt2[] => {
    const o: Pt2[] = [[L2[a][0], L2[a][1]]];
    for (let i = a; i !== b;) { i = (i + 1) % L2.length; o.push([L2[i][0], L2[i][1]]); }
    return o;
  };
  let A = walk(il, ir);
  let B = walk(ir, il).reverse();
  const meanZ = (a: Pt2[]) => a.reduce((s, p) => s + p[1], 0) / a.length;
  if (meanZ(A) < meanZ(B)) { const t = A; A = B; B = t; }
  const cumLen = (a: Pt2[]) => {
    const c = [0];
    for (let i = 1; i < a.length; i++) c.push(c[i - 1] + Math.hypot(a[i][0] - a[i - 1][0], a[i][1] - a[i - 1][1]));
    return c;
  };
  return { front: A, back: B, fl: cumLen(A), bl: cumLen(B) };
}

export function alongArc(arc: Pt2[], cum: number[], t: number): Pt2 {
  const L = cum[cum.length - 1] * Math.max(0, Math.min(1, t));
  let k = 1;
  while (k < cum.length - 1 && cum[k] < L) k++;
  const f = (L - cum[k - 1]) / (cum[k] - cum[k - 1] || 1);
  return [arc[k - 1][0] + f * (arc[k][0] - arc[k - 1][0]), arc[k - 1][1] + f * (arc[k][1] - arc[k - 1][1])];
}

export interface SectionRow {
  y: number;
  a: ArcSplit;
  cx: number;
  cz: number;
}

export function buildSectionTable(
  field: BodyField,
  yLo: number,
  yHi: number,
  step: number,
  W: (y: number) => number,
  clear: number,
  crotchY: number,
  expandMode: 'z' | 'radial' = 'z',
): { rows: SectionRow[]; yLo: number; step: number } {
  const ys: number[] = [];
  for (let y = yLo; y <= yHi + 1e-9; y += step) ys.push(y);
  const secs = sectionsDown(field, ys, 0.008, 0.16, crotchY);
  const raw: (SectionRow | null)[] = [];
  for (let k = 0; k < ys.length; k++) {
    const y = ys[k], sec = secs[k];
    if (!sec || sec.hull.length < 3) { raw.push(null); continue; }
    const inf = inflateHull(sec.hull, clear);
    let a = splitArcs(inf.pts, inf.cz);
    const need = 2 * W(y);
    const have = Math.min(a.fl[a.fl.length - 1], a.bl[a.bl.length - 1]);
    if (have < need) {
      const base = inf.pts;
      let f = 1;
      // For radial skirt/A-line expansion, expand smoothly in both X and Z around (cx, cz)
      // with a gentle circular blend so narrow leg hulls form a round A-line cone instead of
      // pinching in X and tenting front-to-back in Z.
      let maxRx = 1e-4, maxRz = 1e-4;
      if (expandMode === 'radial') {
        for (const p of base) {
          maxRx = Math.max(maxRx, Math.abs(p[0] - inf.cx));
          maxRz = Math.max(maxRz, Math.abs(p[1] - inf.cz));
        }
      }
      const targetR = need / Math.PI;
      for (let it = 0; it < 35 && Math.min(a.fl[a.fl.length - 1], a.bl[a.bl.length - 1]) < need; it++) {
        f *= 1 + 0.5 * (need / Math.max(1e-6, Math.min(a.fl[a.fl.length - 1], a.bl[a.bl.length - 1])) - 1);
        const pts: Pt2[] =
          expandMode === 'radial'
            ? base.map((p) => {
                const dx = p[0] - inf.cx;
                const dz = p[1] - inf.cz;
                const radX = dx * f;
                const radZ = dz * f;
                // Smoothly round toward a balanced 3D A-line oval (slightly wider in X than Z,
                // avoiding both front-back Z tenting and flat sideways paper-doll stretching).
                const ang = Math.atan2(dz / maxRz, dx / maxRx);
                const circX = Math.cos(ang) * targetR * 1.04;
                const circZ = Math.sin(ang) * targetR * 0.94;
                const blend = Math.min(0.85, Math.max(0, (f - 1) * 0.95));
                const x = radX + (circX - radX) * blend;
                const z = radZ + (circZ - radZ) * blend;
                // Never pull inside the original inflated leg/hip hull
                const ox = Math.abs(x) < Math.abs(dx) ? dx : x;
                const oz = Math.abs(z) < Math.abs(dz) ? dz : z;
                return [inf.cx + ox, inf.cz + oz] as Pt2;
              })
            : base.map((p) => [p[0], inf.cz + (p[1] - inf.cz) * f] as Pt2);
        a = splitArcs(pts, inf.cz);
      }
    }
    raw.push({ y, a, cx: inf.cx, cz: inf.cz });
  }
  for (let i = 0; i < raw.length; i++) {
    if (raw[i]) continue;
    for (let d = 1; d < raw.length; d++) {
      if (raw[i - d]) { raw[i] = raw[i - d]; break; }
      if (raw[i + d]) { raw[i] = raw[i + d]; break; }
    }
  }
  const rows = raw.filter((r): r is SectionRow => r !== null);
  return { rows, yLo, step };
}

export function placeTunic(
  mesh: PatternMesh2D,
  o: PatternOutline,
  tab: { rows: SectionRow[]; yLo: number; step: number },
  opts: {
    top: Pt2[];
    yRef: number;
    lift: number;
    field: BodyField;
    clear: number;
    ridgeZ: number;
    /** `along` is how far down the arm from the shoulder joint the sleeve begins (0 when left out). */
    sleeve: { half: number; side?: Int8Array; armholeY: number; tip: number; underY: number; arms: Record<1 | -1, ArmAxis>; along?: number } | null;
  },
): Float32Array {
  const { n, uv } = mesh;
  const P = new Float32Array(n * 3);
  const { W } = o;
  const { top, yRef, ridgeZ } = opts;
  const row = (y: number) => tab.rows[Math.max(0, Math.min(tab.rows.length - 1, Math.round((y - tab.yLo) / tab.step)))];
  const topY = (x: number): number => {
    const ax = Math.abs(x);
    if (ax <= top[0][0]) return top[0][1];
    for (let k = 1; k < top.length; k++) {
      if (ax <= top[k][0]) {
        const t = (ax - top[k - 1][0]) / (top[k][0] - top[k - 1][0] || 1e-6);
        return top[k - 1][1] + t * (top[k][1] - top[k - 1][1]);
      }
    }
    return top[top.length - 1][1];
  };

  const isSleeve = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const x = uv[i * 2], y = uv[i * 2 + 1], sd = mesh.side[i];
    const r = row(Math.min(y, yRef));
    const w = W(Math.min(y, yRef));
    const t = (x + w) / (2 * w);
    const arc = sd >= 0 ? r.a.front : r.a.back;
    const cum = sd >= 0 ? r.a.fl : r.a.bl;
    let p = alongArc(arc, cum, t);
    if (t > 1 || t < 0) {
      const end = t > 1 ? arc[arc.length - 1] : arc[0];
      p = [end[0] + (t > 1 ? 1 : -1) * Math.abs(t > 1 ? t - 1 : t) * 2 * w, end[1]];
    }
    let X = p[0], Z = p[1], Y = y;
    if (y > yRef) {
      const ty = topY(x);
      const f = Math.max(0, Math.min(1, (ty - y) / Math.max(1e-6, ty - yRef)));
      const s = f * f * (3 - 2 * f);
      X = x + (X - x) * s;
      Z = ridgeZ + (Z - ridgeZ) * s;
      Y = y + opts.lift * (1 - s);
    }

    const sv = opts.sleeve;
    const ax = sv ? sv.arms[x >= 0 ? 1 : -1] : null;
    if (sv && ax && Math.abs(x) > sv.half) {
      const sl = Math.abs(x) - sv.half;
      const uy = sv.armholeY + (sv.underY - sv.armholeY) * Math.min(1, sl / Math.max(1e-6, sv.tip - sv.half));
      const ty = topY(x);
      // The cuff is cut perpendicular to the sloped shoulder, so the
      // boundary can sit just below the interpolated underarm line.
      if (y > uy - 1e-9 || mesh.kind[i] === 'underarm' || mesh.kind[i] === 'cuff') {
        if (sv.side) sv.side[i] = x > 0 ? 1 : -1;
        const wS = Math.max(1e-6, ty - uy);
        const f = Math.max(0, Math.min(1, (ty - y) / wS));
        const ph = f * Math.PI;
        const R = (1.18 * wS) / Math.PI;
        const c = Math.cos(ph) * R;
        const z = Math.sin(ph) * R * sd;
        const frame = sampleArmAxis(ax, sl + (sv.along ?? 0));
        const Xs = frame.c[0] + frame.up[0] * c + frame.fw[0] * z;
        const Ys = frame.c[1] + frame.up[1] * c + frame.fw[1] * z;
        const Zs = frame.c[2] + frame.up[2] * c + frame.fw[2] * z;
        // Blend smoothly across the first 4 cm of the sleeve so torso->sleeve never tears
        const b = Math.min(1, sl / 0.04);
        const bs = b * b * (3 - 2 * b);
        X = X + (Xs - X) * bs;
        Y = Y + (Ys - Y) * bs;
        Z = Z + (Zs - Z) * bs;
        if (ax.a2 && sl > 0.04) isSleeve[i] = 1;
      }
    }
    P[i * 3] = X; P[i * 3 + 1] = Y; P[i * 3 + 2] = Z;
  }

  // Push front forward, back backward, shoulder seams upward cleanly out of body;
  // sleeve vertices push radially out along the body SDF gradient so bent forearms clear cleanly.
  const sm = [0, 0, 0, 0];
  const step = opts.clear * 0.25;
  const need = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (isSleeve[i]) {
      let X = P[i * 3], Y = P[i * 3 + 1], Z = P[i * 3 + 2];
      for (let k = 0; k < 60 && opts.field.sample(X, Y, Z, sm) && sm[0] < opts.clear; k++) {
        const push = Math.min(step * 2, opts.clear - sm[0] + 0.002);
        X += sm[1] * push;
        Y += sm[2] * push;
        Z += sm[3] * push;
      }
      P[i * 3] = X; P[i * 3 + 1] = Y; P[i * 3 + 2] = Z;
      continue;
    }
    const sd = mesh.side[i];
    if (sd === 0 && (mesh.kind[i] === 'side' || mesh.kind[i] === 'underarm')) continue;
    let X = P[i * 3], Y = P[i * 3 + 1], Z = P[i * 3 + 2], pushed = 0;
    for (let k = 0; k < 160 && opts.field.sample(X, Y, Z, sm) && sm[0] < opts.clear; k++) {
      const rem = opts.clear - sm[0];
      const d = Math.min(step, Math.max(0.0005, rem));
      if (sd > 0) Z += d; else if (sd < 0) Z -= d; else Y += d;
      pushed += d;
    }
    need[i] = pushed;
  }
  const nb: number[][] = Array.from({ length: n }, () => []);
  for (let t = 0; t < mesh.T.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const a = mesh.T[t + k], b = mesh.T[t + ((k + 1) % 3)];
      if (mesh.side[a] === mesh.side[b]) { nb[a].push(b); nb[b].push(a); }
    }
  }
  for (let it = 0; it < 30; it++) {
    let ch = false;
    for (let i = 0; i < n; i++) {
      for (const j of nb[i]) {
        const v = need[j] - 0.3 * opts.clear;
        if (v > need[i]) { need[i] = v; ch = true; }
      }
    }
    if (!ch) break;
  }
  for (let i = 0; i < n; i++) {
    const sd = mesh.side[i];
    if (sd > 0) P[i * 3 + 2] += need[i];
    else if (sd < 0) P[i * 3 + 2] -= need[i];
    else P[i * 3 + 1] += need[i];
  }
  for (let i = 0; i < n; i++) {
    const sd = mesh.side[i];
    if (!sd || !need[i]) continue;
    for (let k = 0; k < 120 && opts.field.sample(P[i * 3], P[i * 3 + 1], P[i * 3 + 2], sm) && sm[0] < 0; k++) {
      P[i * 3 + 2] += sd * step;
    }
  }
  return P;
}

/** Set Cloth edge & dihedral bend rest lengths from flat 2D sewing panels. */
export function applyFlatRest(cloth: Cloth, uv: Float64Array, T: Uint32Array, n: number): void {
  const { E, B } = cloth;
  const nE = cloth.L.length - cloth.nTies;
  for (let e = 0; e < nE; e++) {
    const a = E[e * 2], b = E[e * 2 + 1];
    cloth.L[e] = Math.hypot(uv[a * 2] - uv[b * 2], uv[a * 2 + 1] - uv[b * 2 + 1]);
  }
  const tri = new Map<number, number[]>();
  for (let t = 0; t < T.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const a = T[t + k], b = T[t + ((k + 1) % 3)], c = T[t + ((k + 2) % 3)];
      const key = a < b ? a * n + b : b * n + a;
      const l = tri.get(key);
      if (l) l.push(c); else tri.set(key, [c]);
    }
  }
  const cOf = new Map<number, [number, number]>();
  for (const [key, l] of tri) {
    if (l.length === 2) {
      const a = Math.floor(key / n), b = key % n;
      cOf.set(l[0] < l[1] ? l[0] * n + l[1] : l[1] * n + l[0], [a, b]);
    }
  }
  for (let k = 0; k < cloth.BL.length; k++) {
    const c = B[k * 2], d = B[k * 2 + 1];
    const ab = cOf.get(c < d ? c * n + d : d * n + c);
    if (!ab) continue;
    const [a, b] = ab;
    const ax = uv[a * 2], ay = uv[a * 2 + 1];
    const ex = uv[b * 2] - ax, ey = uv[b * 2 + 1] - ay;
    const el = Math.hypot(ex, ey) || 1;
    const ux = ex / el, uy = ey / el;
    const lc0 = (uv[c * 2] - ax) * ux + (uv[c * 2 + 1] - ay) * uy;
    const lc1 = (uv[c * 2] - ax) * -uy + (uv[c * 2 + 1] - ay) * ux;
    const ld0 = (uv[d * 2] - ax) * ux + (uv[d * 2 + 1] - ay) * uy;
    const ld1 = (uv[d * 2] - ax) * -uy + (uv[d * 2 + 1] - ay) * ux;
    const dy = Math.sign(lc1) === Math.sign(ld1) ? -ld1 : ld1;
    cloth.BL[k] = Math.hypot(lc0 - ld0, lc1 - dy);
  }
}

export function updateBeltBand(cloth: Cloth, y0: number, y1: number, eligible?: Uint8Array | null): Uint8Array {
  const n = cloth.n;
  const inBand = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (eligible && !eligible[i]) continue;
    const y = cloth.x[i * 3 + 1];
    if (y >= y0 - 0.01 && y <= y1 + 0.01 && !(cloth.noBelt && cloth.noBelt[i])) inBand[i] = 1;
  }
  const slack = cloth.slack ?? (cloth.slack = new Uint8Array(cloth.L.length));
  const slackB = cloth.slackB ?? (cloth.slackB = new Uint8Array(cloth.BL.length));
  for (let e = 0; e < cloth.L.length; e++) slack[e] = inBand[cloth.E[e * 2]] || inBand[cloth.E[e * 2 + 1]] ? 1 : 0;
  for (let b = 0; b < cloth.BL.length; b++) slackB[b] = inBand[cloth.B[b * 2]] || inBand[cloth.B[b * 2 + 1]] ? 1 : 0;
  if (cloth.IB && cloth.Ioff) {
    const IB = cloth.IB, off = cloth.Ioff;
    for (let b = 0; b < off.length; b++) {
      off[b] = inBand[IB[b * 4]] || inBand[IB[b * 4 + 1]] || inBand[IB[b * 4 + 2]] || inBand[IB[b * 4 + 3]] ? 1 : 0;
    }
  }
  return inBand;
}

export interface BeltRing {
  y0: number;
  band: [number, number];
  rows: (Pt2[] | null)[];
  cachedBy: number;
  cached: (Pt2[] | null)[];
}

export function buildBeltRing(field: BodyField, y0: number, y1: number): BeltRing {
  const rows: (Pt2[] | null)[] = [];
  for (let y = y0 - 0.01; y <= y1 + 0.01 + 1e-9; y += 0.006) {
    const sec = sectionAt(field, y, 0.008, 0.14);
    rows.push(sec ? sec.hull : null);
  }
  return { y0: y0 - 0.01, band: [y0, y1], rows, cachedBy: -1, cached: [] };
}

export function cinchBeltRing(cloth: Cloth, belt: BeltRing, by: number, fold: number, eligible?: Uint8Array | null): void {
  if (belt.cachedBy !== by) {
    belt.cachedBy = by;
    belt.cached = belt.rows.map((h) => (h ? inflateHull(h, by).pts : null));
  }
  const x = cloth.x;
  for (let i = 0; i < cloth.n; i++) {
    if (eligible && !eligible[i]) continue;
    const j = i * 3, py = x[j + 1];
    if (py < belt.band[0] || py > belt.band[1]) continue;
    if (cloth.noBelt && cloth.noBelt[i]) continue;
    const ring = belt.cached[Math.max(0, Math.min(belt.cached.length - 1, Math.round((py - belt.y0) / 0.006)))];
    if (!ring) continue;
    const px = x[j], pz = x[j + 2];
    if (inPoly(px, pz, ring)) continue;
    let best = Infinity, bx = px, bz = pz;
    for (let k = 0; k < ring.length; k++) {
      const a = ring[k], b = ring[(k + 1) % ring.length];
      const dx = b[0] - a[0], dz = b[1] - a[1], l2 = dx * dx + dz * dz;
      const t = l2 ? Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[1]) * dz) / l2)) : 0;
      const qx = a[0] + t * dx, qz = a[1] + t * dz;
      const d = (px - qx) ** 2 + (pz - qz) ** 2;
      if (d < best) { best = d; bx = qx; bz = qz; }
    }
    const ex = Math.sqrt(best);
    if (ex <= fold) continue;
    const f = fold / ex;
    x[j] = bx + (px - bx) * f;
    x[j + 2] = bz + (pz - bz) * f;
  }
}

export interface LegColumn {
  y0: number;
  step: number;
  rows: (Pt2[] | null)[];
  top: number;
}

export function buildLegColumn(field: BodyField, y0: number, y1: number, step: number, crotchY: number): LegColumn | null {
  if (y0 >= crotchY) return null;
  const ys: number[] = [];
  for (let y = y0; y <= Math.min(y1, crotchY) + 1e-9; y += step) ys.push(y);
  const secs = sectionsDown(field, ys, 0.008, 0.16, crotchY);
  return { y0, step, rows: secs.map((s) => (s ? s.hull : null)), top: crotchY };
}

export function keepOffLegs(cloth: Cloth, legs: LegColumn | null, gap: number): void {
  if (!legs) return;
  const x = cloth.x, R = legs.rows;
  for (let i = 0; i < cloth.n; i++) {
    const j = i * 3, py = x[j + 1];
    if (py >= legs.top || py < legs.y0) continue;
    const ring = R[Math.max(0, Math.min(R.length - 1, Math.round((py - legs.y0) / legs.step)))];
    if (!ring) continue;
    const px = x[j], pz = x[j + 2];
    if (!inPoly(px, pz, ring)) continue;
    let best = Infinity, bx = px, bz = pz, ex = 0, ez = 0;
    for (let k = 0; k < ring.length; k++) {
      const a = ring[k], b = ring[(k + 1) % ring.length];
      const dx = b[0] - a[0], dz = b[1] - a[1], l2 = dx * dx + dz * dz;
      const t = l2 ? Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[1]) * dz) / l2)) : 0;
      const qx = a[0] + t * dx, qz = a[1] + t * dz;
      const d = (px - qx) ** 2 + (pz - qz) ** 2;
      if (d < best) {
        best = d; bx = qx; bz = qz;
        const l = Math.sqrt(l2) || 1;
        ex = dz / l; ez = -dx / l;
      }
    }
    x[j] = bx + ex * gap; x[j + 2] = bz + ez * gap;
    cloth.prev[j] = x[j]; cloth.prev[j + 2] = x[j + 2];
  }
}

// ── Self-crossing check + crumple smoothing ──────────────────────────────────

function segTri(x: Float32Array, P: number, Q: number, A: number, B: number, C: number): boolean {
  const dx = x[Q] - x[P], dy = x[Q + 1] - x[P + 1], dz = x[Q + 2] - x[P + 2];
  const e1x = x[B] - x[A], e1y = x[B + 1] - x[A + 1], e1z = x[B + 2] - x[A + 2];
  const e2x = x[C] - x[A], e2y = x[C + 1] - x[A + 1], e2z = x[C + 2] - x[A + 2];
  const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
  const det = e1x * px + e1y * py + e1z * pz;
  if (Math.abs(det) < 1e-14) return false;
  const inv = 1 / det;
  const tx = x[P] - x[A], ty = x[P + 1] - x[A + 1], tz = x[P + 2] - x[A + 2];
  const uu = (tx * px + ty * py + tz * pz) * inv;
  if (uu <= 0 || uu >= 1) return false;
  const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
  const vv = (dx * qx + dy * qy + dz * qz) * inv;
  if (vv <= 0 || uu + vv >= 1) return false;
  const tt = (e2x * qx + e2y * qy + e2z * qz) * inv;
  return tt > 0 && tt < 1;
}

function countSelfCrossings(x: Float32Array, T: Uint32Array, outPairs?: [number, number, number, number, number][]): number {
  const nT = T.length / 3;
  let me = 0;
  for (let t = 0; t < nT; t++) {
    for (let k = 0; k < 3; k++) {
      const a = T[t * 3 + k] * 3, b = T[t * 3 + ((k + 1) % 3)] * 3;
      me += Math.hypot(x[a] - x[b], x[a + 1] - x[b + 1], x[a + 2] - x[b + 2]);
    }
  }
  const cs = Math.max(0.01, (2 * me) / Math.max(1, nT * 3));
  const grid = new Map<string, number[]>();
  const key = (i: number, j: number, k: number) => `${i},${j},${k}`;
  for (let t = 0; t < nT; t++) {
    const a = T[t * 3] * 3, b = T[t * 3 + 1] * 3, c = T[t * 3 + 2] * 3;
    const x0 = Math.floor(Math.min(x[a], x[b], x[c]) / cs), x1 = Math.floor(Math.max(x[a], x[b], x[c]) / cs);
    const y0 = Math.floor(Math.min(x[a + 1], x[b + 1], x[c + 1]) / cs), y1 = Math.floor(Math.max(x[a + 1], x[b + 1], x[c + 1]) / cs);
    const z0 = Math.floor(Math.min(x[a + 2], x[b + 2], x[c + 2]) / cs), z1 = Math.floor(Math.max(x[a + 2], x[b + 2], x[c + 2]) / cs);
    for (let i = x0; i <= x1; i++) for (let j = y0; j <= y1; j++) for (let k = z0; k <= z1; k++) {
      const kk = key(i, j, k);
      let l = grid.get(kk);
      if (!l) grid.set(kk, (l = []));
      l.push(t);
    }
  }
  const seen = new Set<string>();
  let hits = 0;
  for (let t = 0; t < nT; t++) {
    for (let e = 0; e < 3; e++) {
      const p = T[t * 3 + e], q = T[t * 3 + ((e + 1) % 3)];
      const ek = p < q ? `${p}_${q}` : `${q}_${p}`;
      if (seen.has(ek)) continue;
      seen.add(ek);
      const P = p * 3, Q = q * 3;
      const x0 = Math.floor(Math.min(x[P], x[Q]) / cs), x1 = Math.floor(Math.max(x[P], x[Q]) / cs);
      const y0 = Math.floor(Math.min(x[P + 1], x[Q + 1]) / cs), y1 = Math.floor(Math.max(x[P + 1], x[Q + 1]) / cs);
      const z0 = Math.floor(Math.min(x[P + 2], x[Q + 2]) / cs), z1 = Math.floor(Math.max(x[P + 2], x[Q + 2]) / cs);
      const done = new Set<number>();
      let hit = false;
      for (let i = x0; i <= x1 && !hit; i++) {
        for (let j = y0; j <= y1 && !hit; j++) {
          for (let k = z0; k <= z1 && !hit; k++) {
            const l = grid.get(key(i, j, k));
            if (!l) continue;
            for (const u of l) {
              if (done.has(u)) continue;
              done.add(u);
              const A = T[u * 3], B = T[u * 3 + 1], C = T[u * 3 + 2];
              if (A === p || A === q || B === p || B === q || C === p || C === q) continue;
              if (segTri(x, P, Q, A * 3, B * 3, C * 3)) {
                hits++;
                if (outPairs) outPairs.push([p, q, A, B, C]);
                hit = true;
                break;
              }
            }
          }
        }
      }
    }
  }
  return hits;
}

/**
 * Gentle Laplacian cloth surface fairing (re-projected outside `field` by `minClear` each pass)
 * to relax sharp single-vertex spikes over chest/bust apexes without losing garment drape.
 */
export function fairClothSurface(
  field: BodyField,
  x: Float32Array,
  T: Uint32Array,
  pin: Uint8Array,
  passes = 3,
  alpha = 0.35,
  minClear = 0.007,
): void {
  const n = x.length / 3;
  if (n === 0 || passes <= 0) return;
  const nb: Set<number>[] = Array.from({ length: n }, () => new Set<number>());
  for (let q = 0; q < T.length; q += 3) {
    const a = T[q], b = T[q + 1], c = T[q + 2];
    nb[a].add(b); nb[a].add(c);
    nb[b].add(a); nb[b].add(c);
    nb[c].add(a); nb[c].add(b);
  }
  // Preserve open boundary rims (collar, sleeve cuffs, bottom hem) so garment lengths don't shrink
  const edgeUse = new Map<string, number>();
  for (let q = 0; q < T.length; q += 3) {
    const tri = [T[q], T[q + 1], T[q + 2]];
    for (let k = 0; k < 3; k++) {
      const u = tri[k], v = tri[(k + 1) % 3];
      const key = u < v ? `${u}_${v}` : `${v}_${u}`;
      edgeUse.set(key, (edgeUse.get(key) ?? 0) + 1);
    }
  }
  const fixed = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (pin[i]) fixed[i] = 1;
  for (const [key, cnt] of edgeUse) {
    if (cnt === 1) {
      const [uStr, vStr] = key.split('_');
      fixed[Number(uStr)] = 1;
      fixed[Number(vStr)] = 1;
    }
  }
  const tmp = new Float32Array(x.length);
  for (let p = 0; p < passes; p++) {
    tmp.set(x);
    for (let v = 0; v < n; v++) {
      if (fixed[v] || nb[v].size === 0) continue;
      let sx = 0, sy = 0, sz = 0;
      for (const w of nb[v]) {
        sx += tmp[w * 3];
        sy += tmp[w * 3 + 1];
        sz += tmp[w * 3 + 2];
      }
      const inv = 1 / nb[v].size;
      x[v * 3] = tmp[v * 3] + alpha * (sx * inv - tmp[v * 3]);
      x[v * 3 + 1] = tmp[v * 3 + 1] + alpha * (sy * inv - tmp[v * 3 + 1]);
      x[v * 3 + 2] = tmp[v * 3 + 2] + alpha * (sz * inv - tmp[v * 3 + 2]);
    }
    field.exactOut(x, minClear);
  }
}

export function smoothCrumples(field: BodyField, x: Float32Array, T: Uint32Array, minClear: number): number {
  let pairs: [number, number, number, number, number][] = [];
  countSelfCrossings(x, T, pairs);
  if (!pairs.length) return 0;
  const n = x.length / 3;
  const nb: Set<number>[] = Array.from({ length: n }, () => new Set<number>());
  for (let q = 0; q < T.length; q += 3) {
    for (let k = 0; k < 3; k++) {
      const a = T[q + k], c = T[q + ((k + 1) % 3)];
      nb[a].add(c); nb[c].add(a);
    }
  }
  for (let round = 0; round < 3 && pairs.length; round++) {
    let S = new Set<number>();
    for (const c of pairs) for (const v of c) S.add(v);
    for (let r = 0; r < 2; r++) {
      const S2 = new Set(S);
      for (const v of S) for (const w of nb[v]) S2.add(w);
      S = S2;
    }
    const vs = [...S];
    for (let it = 0; it < 6; it++) {
      const y = new Float32Array(x);
      for (const v of vs) {
        let sx = 0, sy = 0, sz = 0, k = 0;
        for (const w of nb[v]) { sx += x[w * 3]; sy += x[w * 3 + 1]; sz += x[w * 3 + 2]; k++; }
        if (!k) continue;
        y[v * 3] = 0.5 * x[v * 3] + 0.5 * (sx / k);
        y[v * 3 + 1] = 0.5 * x[v * 3 + 1] + 0.5 * (sy / k);
        y[v * 3 + 2] = 0.5 * x[v * 3 + 2] + 0.5 * (sz / k);
      }
      x.set(y);
      field.exactOut(x, minClear);
    }
    pairs = [];
    countSelfCrossings(x, T, pairs);
  }
  return pairs.length;
}

/**
 * Take the sharp points out of each cuff by smoothing along its edge only, with the cloth just behind it
 * following. Every smoothing step is undone by a slightly larger step back, so the opening keeps its girth.
 */
function evenCuffs(x: Float32Array, T: Uint32Array, side: Int8Array): void {
  const n = side.length;
  const uses = new Map<number, number>();
  const near = new Map<number, Set<number>>();
  for (let t = 0; t < T.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const a = T[t + k], b = T[t + ((k + 1) % 3)];
      const key = Math.min(a, b) * n + Math.max(a, b);
      uses.set(key, (uses.get(key) ?? 0) + 1);
    }
  }
  const link = (to: Map<number, Set<number>>, a: number, b: number) => to.set(a, (to.get(a) ?? new Set()).add(b));
  const edge = new Map<number, Set<number>>();
  for (const [key, count] of uses) {
    const a = Math.floor(key / n), b = key % n;
    if (!side[a] || !side[b]) continue;
    link(near, a, b); link(near, b, a);
    if (count === 1) { link(edge, a, b); link(edge, b, a); }
  }
  const from = new Map<number, Set<number>>();
  for (const v of edge.keys()) for (const w of near.get(v)!) from.set(w, near.get(w)!);
  for (const [v, along] of edge) from.set(v, along);
  for (let pass = 0; pass < 10; pass++) {
    for (const step of [0.5, -0.53]) {
      const was = new Float32Array(x);
      for (const [v, around] of from) {
        for (let c = 0; c < 3; c++) {
          let sum = 0;
          for (const w of around) sum += was[w * 3 + c];
          x[v * 3 + c] = was[v * 3 + c] + step * (sum / around.size - was[v * 3 + c]);
        }
      }
    }
  }
}

// ── Clean 2D flat-panel UV packer + smooth normals ───────────────────────────

export function computeNormals(P: Float32Array, T: Uint32Array): Float32Array {
  const N = new Float32Array(P.length);
  for (let t = 0; t < T.length; t += 3) {
    const a = T[t] * 3, b = T[t + 1] * 3, c = T[t + 2] * 3;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
    const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    N[a] += nx; N[a + 1] += ny; N[a + 2] += nz;
    N[b] += nx; N[b + 1] += ny; N[b + 2] += nz;
    N[c] += nx; N[c + 1] += ny; N[c + 2] += nz;
  }
  for (let i = 0; i < N.length; i += 3) {
    const l = Math.hypot(N[i], N[i + 1], N[i + 2]) || 1;
    N[i] /= l; N[i + 1] /= l; N[i + 2] /= l;
  }
  return N;
}

export function packTwoPanels(
  x: Float32Array,
  T: Uint32Array,
  uv: Float64Array,
  side: Int8Array,
): { P: Float32Array; T: Uint32Array; U: Float32Array; panelSide: Int8Array; scale: number } {
  const n = x.length / 3, nT = T.length / 3;
  const tside = new Int8Array(nT);
  for (let f = 0; f < nT; f++) {
    const a = side[T[f * 3]], b = side[T[f * 3 + 1]], c = side[T[f * 3 + 2]];
    if (a === 1 || b === 1 || c === 1) tside[f] = 1;
    else if (a === -1 || b === -1 || c === -1) tside[f] = -1;
    else {
      const i = T[f * 3] * 3, j = T[f * 3 + 1] * 3, k = T[f * 3 + 2] * 3;
      const nz = (x[j] - x[i]) * (x[k + 1] - x[i + 1]) - (x[j + 1] - x[i + 1]) * (x[k] - x[i]);
      tside[f] = nz >= 0 ? 1 : -1;
    }
  }
  const dup = new Map<number, number>();
  const T2 = new Uint32Array(T);
  let m = n;
  for (let f = 0; f < nT; f++) {
    if (tside[f] !== -1) continue;
    for (let k = 0; k < 3; k++) {
      const v = T[f * 3 + k];
      if (side[v] === 0) {
        let d = dup.get(v);
        if (d === undefined) { d = m++; dup.set(v, d); }
        T2[f * 3 + k] = d;
      }
    }
  }
  const src = new Uint32Array(m);
  const vs = new Int8Array(m);
  for (let i = 0; i < n; i++) { src[i] = i; vs[i] = side[i] === -1 ? -1 : 1; }
  for (const [v, d] of dup) { src[d] = v; vs[d] = -1; }

  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let i = 0; i < n; i++) {
    if (uv[i * 2] < x0) x0 = uv[i * 2]; if (uv[i * 2] > x1) x1 = uv[i * 2];
    if (uv[i * 2 + 1] < y0) y0 = uv[i * 2 + 1]; if (uv[i * 2 + 1] > y1) y1 = uv[i * 2 + 1];
  }
  const S = Math.max((x1 - x0) * 2.12, (y1 - y0) * 1.06) || 1;
  const U = new Float32Array(m * 2);
  const P = new Float32Array(m * 3);
  for (let i = 0; i < m; i++) {
    const v = src[i];
    U[i * 2] = (uv[v * 2] - x0) / S + 0.015 + (vs[i] < 0 ? 0.5 : 0);
    U[i * 2 + 1] = (uv[v * 2 + 1] - y0) / S + 0.015;
    P[i * 3] = x[v * 3]; P[i * 3 + 1] = x[v * 3 + 1]; P[i * 3 + 2] = x[v * 3 + 2];
  }
  return { P, T: T2, U, panelSide: vs, scale: 1 / S };
}

/**
 * Decoupled Semantic UV Atlas v2 (`packTwoPanelsV2`).
 *
 * Separates torso panels from left/right sleeves at the armhole (`sleeveStart`) so torso UVs are
 * 100% invariant to `sleeveLength` and reclaim ~2.5–3× torso texel density:
 *
 * Sleeved garments (`hasSleeves === true`):
 *   - Front torso:       u ∈ [0.02, 0.48], v ∈ [0.02, 0.56] (shoulder/collar locked at v = 0.56)
 *   - Back torso:        u ∈ [0.52, 0.98], v ∈ [0.02, 0.56] (shoulder/collar locked at v = 0.56)
 *   - Left sleeve front: u ∈ [0.02, 0.48], v ∈ [0.790, 0.980]
 *   - Left sleeve back:  u ∈ [0.02, 0.48], v ∈ [0.585, 0.775]
 *   - Right sleeve front:u ∈ [0.52, 0.98], v ∈ [0.790, 0.980]
 *   - Right sleeve back: u ∈ [0.52, 0.98], v ∈ [0.585, 0.775]
 *   - Unified isotropic scale `S = max(S_torso, S_sleeve)` guarantees exact 1.00× texel density
 *     parity across the shoulder seam between torso and sleeves.
 *
 * Sleeveless garments (`hasSleeves === false`, e.g. jerkin, tank, skirt, tabard, waistcoat):
 *   - Front panel:       u ∈ [0.02, 0.48], v ∈ [0.02, 0.98]
 *   - Back panel:        u ∈ [0.52, 0.98], v ∈ [0.02, 0.98]
 *
 * Also emits legacy `Uv1` (`packTwoPanels` layout) on the exact same vertex buffer (`P`, `T`) so
 * Studio and `rusty-parahuman` can render legacy v1 textures with zero mesh duplication.
 */
export function packTwoPanelsV2(
  x: Float32Array,
  T: Uint32Array,
  uv: Float64Array,
  side: Int8Array,
  opts?: { sleeveStart?: number; sleeveMinY?: number; sleeveSide?: Int8Array },
): { P: Float32Array; T: Uint32Array; U: Float32Array; Uv1: Float32Array; panelSide: Int8Array; sleeveSide?: Int8Array; scale: number } {
  const n = x.length / 3;
  const nT = T.length / 3;

  const tside = new Int8Array(nT);
  for (let f = 0; f < nT; f++) {
    const a = side[T[f * 3]], b = side[T[f * 3 + 1]], c = side[T[f * 3 + 2]];
    if (a === 1 || b === 1 || c === 1) tside[f] = 1;
    else if (a === -1 || b === -1 || c === -1) tside[f] = -1;
    else {
      const i = T[f * 3] * 3, j = T[f * 3 + 1] * 3, k = T[f * 3 + 2] * 3;
      const nz = (x[j] - x[i]) * (x[k + 1] - x[i + 1]) - (x[j + 1] - x[i + 1]) * (x[k] - x[i]);
      tside[f] = nz >= 0 ? 1 : -1;
    }
  }

  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  let maxAbsX = 0;
  for (let i = 0; i < n; i++) {
    const ux = uv[i * 2];
    const uy = uv[i * 2 + 1];
    if (ux < x0) x0 = ux;
    if (ux > x1) x1 = ux;
    if (uy < y0) y0 = uy;
    if (uy > y1) y1 = uy;
    if (Math.abs(ux) > maxAbsX) maxAbsX = Math.abs(ux);
  }

  const splitX = opts?.sleeveStart ?? 0;
  const splitMinY = opts?.sleeveMinY ?? -Infinity;
  const tregion = new Int8Array(nT);
  let hasSleeveTris = false;
  if (splitX > 0 && maxAbsX > splitX + 0.015) {
    for (let f = 0; f < nT; f++) {
      const a = T[f * 3], b = T[f * 3 + 1], c = T[f * 3 + 2];
      const cx = (uv[a * 2] + uv[b * 2] + uv[c * 2]) / 3;
      const cy = (uv[a * 2 + 1] + uv[b * 2 + 1] + uv[c * 2 + 1]) / 3;
      if (cy < splitMinY) continue;
      if (cx > splitX) {
        tregion[f] = 1;
        hasSleeveTris = true;
      } else if (cx < -splitX) {
        tregion[f] = -1;
        hasSleeveTris = true;
      }
    }
  }

  // Split vertices cleanly along every UV island boundary (region × front/back side)
  const firstKey = new Int8Array(n).fill(-1);
  const vSideInit = new Int8Array(n);
  const vRegInit = new Int8Array(n);
  for (let i = 0; i < n; i++) {
    vSideInit[i] = side[i] === -1 ? -1 : 1;
    vRegInit[i] = 0;
  }
  const dup = new Map<number, number>();
  const dupSrc: number[] = [];
  const dupSide: number[] = [];
  const dupReg: number[] = [];
  const T2 = new Uint32Array(T);
  let m = n;

  for (let f = 0; f < nT; f++) {
    const r = tregion[f];
    const s = tside[f];
    const key = (r + 1) * 2 + (s > 0 ? 0 : 1);
    for (let k = 0; k < 3; k++) {
      const v = T[f * 3 + k];
      if (firstKey[v] === -1) {
        firstKey[v] = key;
        vSideInit[v] = s;
        vRegInit[v] = r;
      } else if (firstKey[v] !== key) {
        const mk = v * 8 + key;
        let d = dup.get(mk);
        if (d === undefined) {
          d = m++;
          dup.set(mk, d);
          dupSrc.push(v);
          dupSide.push(s);
          dupReg.push(r);
        }
        T2[f * 3 + k] = d;
      }
    }
  }

  const src = new Uint32Array(m);
  const vs = new Int8Array(m);
  const vreg = new Int8Array(m);
  for (let i = 0; i < n; i++) {
    src[i] = i;
    vs[i] = vSideInit[i];
    vreg[i] = vRegInit[i];
  }
  for (let j = 0; j < dupSrc.length; j++) {
    src[n + j] = dupSrc[j];
    vs[n + j] = dupSide[j];
    vreg[n + j] = dupReg[j];
  }

  const P = new Float32Array(m * 3);
  const U = new Float32Array(m * 2);
  const Uv1 = new Float32Array(m * 2);

  // Legacy v1 UVs (exact packTwoPanels formula on the same vertex buffer)
  const Sv1 = Math.max((x1 - x0) * 2.12, (y1 - y0) * 1.06) || 1;
  for (let i = 0; i < m; i++) {
    const v = src[i];
    P[i * 3] = x[v * 3];
    P[i * 3 + 1] = x[v * 3 + 1];
    P[i * 3 + 2] = x[v * 3 + 2];
    Uv1[i * 2] = (uv[v * 2] - x0) / Sv1 + 0.015 + (vs[i] < 0 ? 0.5 : 0);
    Uv1[i * 2 + 1] = (uv[v * 2 + 1] - y0) / Sv1 + 0.015;
  }

  // Torso bounds (region === 0) — strictly decoupled from sleeve wingspan
  let tx0 = Infinity, tx1 = -Infinity, ty0 = Infinity, ty1 = -Infinity;
  let sMin = Infinity, sMax = -Infinity, sy0 = Infinity, sy1 = -Infinity;
  for (let i = 0; i < m; i++) {
    const v = src[i];
    const ux = uv[v * 2];
    const uy = uv[v * 2 + 1];
    if (vreg[i] === 0) {
      if (ux < tx0) tx0 = ux;
      if (ux > tx1) tx1 = ux;
      if (uy < ty0) ty0 = uy;
      if (uy > ty1) ty1 = uy;
    } else {
      const sa = Math.abs(ux) - splitX;
      if (sa < sMin) sMin = sa;
      if (sa > sMax) sMax = sa;
      if (uy < sy0) sy0 = uy;
      if (uy > sy1) sy1 = uy;
    }
  }
  if (!Number.isFinite(tx0)) {
    tx0 = x0; tx1 = x1; ty0 = y0; ty1 = y1;
  }
  const txMid = 0.5 * (tx0 + tx1);
  const torsoTopV = hasSleeveTris ? 0.56 : 0.98;
  const torsoH = torsoTopV - 0.02;
  const torsoW = 0.46;
  const S_torsoRaw = Math.max((tx1 - tx0) / torsoW, (ty1 - ty0) / torsoH) || 1;

  const sW = Math.max(sMax - sMin, 1e-4);
  const sH = Math.max(sy1 - sy0, 1e-4);
  const syMid = 0.5 * (sy0 + sy1);
  const sleeveBoxW = 0.46;
  const sleeveBoxH = 0.19;
  const S_sleeveRaw = hasSleeveTris ? (Math.max(sW / sleeveBoxW, sH / sleeveBoxH) || 1) : S_torsoRaw;
  // Unified isotropic UV scale ensures exact 1.00× texel density parity across the shoulder seam.
  const S = Math.max(S_torsoRaw, S_sleeveRaw);

  for (let i = 0; i < m; i++) {
    const v = src[i];
    const ux = uv[v * 2];
    const uy = uv[v * 2 + 1];
    if (vreg[i] === 0) {
      const uCenter = vs[i] < 0 ? 0.75 : 0.25;
      U[i * 2] = uCenter + (ux - txMid) / S;
      U[i * 2 + 1] = torsoTopV - (ty1 - uy) / S;
    } else {
      const sa = Math.abs(ux) - splitX;
      const uBox0 = vreg[i] > 0 ? 0.02 : 0.52;
      const vBox0 = vs[i] > 0 ? 0.79 : 0.585;
      const vMid = vBox0 + sleeveBoxH * 0.5;
      U[i * 2] = uBox0 + (sa - sMin) / S;
      U[i * 2 + 1] = vMid + (uy - syMid) / S;
    }
  }

  // A UV split duplicates a sewing vertex. Both copies must have the
  // same donors even when one lands in the torso texture island.
  const sides = opts?.sleeveSide;
  const sleeveSide = sides && Int8Array.from(src, (i) => sides[i]);
  return { P, T: T2, U, Uv1, panelSide: vs, sleeveSide, scale: 1 / S };
}

export function flatStrain95(x: Float32Array, T: Uint32Array, uv: Float64Array, n: number, skip?: Uint8Array | null): number {
  const out: number[] = [];
  const seen = new Set<number>();
  for (let t = 0; t < T.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const a = T[t + k], b = T[t + ((k + 1) % 3)];
      const key = a < b ? a * n + b : b * n + a;
      if (seen.has(key)) continue;
      seen.add(key);
      if (skip && (skip[a] || skip[b])) continue;
      const L = Math.hypot(uv[a * 2] - uv[b * 2], uv[a * 2 + 1] - uv[b * 2 + 1]);
      if (L < 1e-6) continue;
      const d = Math.hypot(x[a * 3] - x[b * 3], x[a * 3 + 1] - x[b * 3 + 1], x[a * 3 + 2] - x[b * 3 + 2]);
      out.push(Math.abs(d / L - 1));
    }
  }
  if (!out.length) return 0;
  out.sort((a, b) => a - b);
  return out[Math.floor(0.95 * (out.length - 1))];
}

// ── Exact body landmarks from SDF cross-sections ─────────────────────────────

export interface DetectedLandmarks {
  ly: number;
  hy: number;
  H: number;
  crotchY: number;
  hipY: number;
  waistY: number;
  chestY: number;
  armpitY: number;
  shoulderY: number;
  neckY: number;
  neckHalf: number;
  trunkHalfArmpit: number;
  trunkMidChest: [number, number];
}

function slicePartsAt(field: BodyField, y: number, g: number): { n: number; cx: number; cz: number; lx: number; hx: number }[] {
  const lo = field.lo, s = [0, 0, 0, 0];
  const x0 = lo[0], z0 = lo[2];
  const nx = Math.max(1, Math.floor((field.nx * field.cs) / g));
  const nz = Math.max(1, Math.floor((field.nz * field.cs) / g));
  const ins = new Uint8Array(nx * nz);
  for (let i = 0; i < nx; i++) {
    for (let k = 0; k < nz; k++) {
      // Sample bare body SDF (this.D, default in field.sample) independent of stacked cloth layers (this.F)
      if (field.sample(x0 + i * g, y, z0 + k * g, s) && s[0] < 0) ins[i * nz + k] = 1;
    }
  }
  const lab = new Int32Array(nx * nz).fill(-1);
  const parts: { n: number; cx: number; cz: number; lx: number; hx: number }[] = [];
  for (let c = 0; c < nx * nz; c++) {
    if (!ins[c] || lab[c] >= 0) continue;
    const q = [c];
    lab[c] = parts.length;
    let cnt = 0, sx = 0, sz = 0, lx = Infinity, hx = -Infinity;
    while (q.length) {
      const a = q.pop()!;
      const i = (a / nz) | 0, k = a % nz;
      const x = x0 + i * g, z = z0 + k * g;
      cnt++; sx += x; sz += z;
      if (x < lx) lx = x; if (x > hx) hx = x;
      if (i + 1 < nx && ins[(i + 1) * nz + k] && lab[(i + 1) * nz + k] < 0) { lab[(i + 1) * nz + k] = parts.length; q.push((i + 1) * nz + k); }
      if (i - 1 >= 0 && ins[(i - 1) * nz + k] && lab[(i - 1) * nz + k] < 0) { lab[(i - 1) * nz + k] = parts.length; q.push((i - 1) * nz + k); }
      if (k + 1 < nz && ins[i * nz + k + 1] && lab[i * nz + k + 1] < 0) { lab[i * nz + k + 1] = parts.length; q.push(i * nz + k + 1); }
      if (k - 1 >= 0 && ins[i * nz + k - 1] && lab[i * nz + k - 1] < 0) { lab[i * nz + k - 1] = parts.length; q.push(i * nz + k - 1); }
    }
    parts.push({ n: cnt, cx: sx / cnt, cz: sz / cnt, lx, hx });
  }
  return parts.sort((a, b) => b.n - a.n);
}

export function detectBodyLandmarks(field: BodyField, morph: MorphEvaluation): DetectedLandmarks {
  const P = morph.skinPositions;
  let ly = Infinity, hy = -Infinity;
  for (let i = 1; i < P.length; i += 3) {
    if (P[i] < ly) ly = P[i];
    if (P[i] > hy) hy = P[i];
  }
  const H = hy - ly;
  const g = 0.011;
  const step = 0.012;
  const rows: { y: number; ps: { n: number; cx: number; cz: number; lx: number; hx: number }[] }[] = [];
  for (let y = ly + 0.34 * H; y <= ly + 0.90 * H; y += step) {
    rows.push({ y, ps: slicePartsAt(field, y, g) });
  }

  let crotchY = ly + 0.46 * H;
  let foundCrotch = false;
  let armpitY = morph.landmarks.shoulderL[1] - 0.065 * H;
  let armsSeen = false;
  for (const r of rows) {
    const big = r.ps[0];
    if (!big) continue;
    const legs = r.ps.filter((p) => p.n >= 0.25 * big.n).length;
    if (!foundCrotch) {
      if (legs === 1 && r.y > ly + 0.38 * H) { crotchY = r.y; foundCrotch = true; }
      continue;
    }
    const arms = r.ps.filter((p) => p !== big && p.n >= 0.03 * big.n && p.n >= 8).length;
    if (arms >= 2) armsSeen = true;
    else if (armsSeen && arms === 0 && r.y > crotchY + 0.16 * H) { armpitY = r.y; break; }
  }

  // Touching inner thighs (and stacked clothing) can form a single
  // section long before the actual leg roots. Bound the GNM scan by its
  // rig so a thigh contact cannot be mistaken for the bottom of the pelvis.
  const gnm = morph.topology.layoutId === 'gnm';
  if (gnm) {
    const hips = (morph.landmarks.hipL[1] + morph.landmarks.hipR[1]) / 2;
    crotchY = Math.max(hips - 0.085 * H, Math.min(hips - 0.035 * H, crotchY));
    const shoulder = (morph.landmarks.shoulderL[1] + morph.landmarks.shoulderR[1]) / 2;
    armpitY = Math.max(shoulder - 0.085 * H, Math.min(shoulder - 0.045 * H, armpitY));
  }
  const rowAt = (y: number) => rows[Math.max(0, Math.min(rows.length - 1, Math.round((y - rows[0].y) / step)))];
  const halfAt = (y: number) => {
    const b = rowAt(y)?.ps[0];
    return b ? (b.hx - b.lx) * 0.5 : 0.14 * H;
  };
  const midAt = (y: number): [number, number] => {
    const b = rowAt(y)?.ps[0];
    return b ? [b.cx, b.cz] : [0, 0];
  };

  const wA = halfAt(armpitY + 0.01 * H);
  let shoulderY = armpitY + 0.04 * H;
  for (const r of rows) {
    if (r.y > armpitY && halfAt(r.y) >= 0.65 * wA) shoulderY = r.y;
  }
  let neckY = shoulderY + 0.04 * H;
  let neckHalf = 0.036 * H;
  let bestNw = Infinity;
  for (const r of rows) {
    if (r.y > shoulderY && r.y < shoulderY + 0.10 * H) {
      const w = halfAt(r.y);
      if (w < bestNw) { bestNw = w; neckY = r.y; neckHalf = w; }
    }
  }

  // Waist = narrowest trunk section between hip and chest.
  // Use continuous torso skin vertices when available so waistY never jumps on voxel grid steps.
  const { regions } = morph.topology;
  const hasTorsoRegions = regions.length === P.length / 3;
  const skinTrunkHalfAt = (y: number): number => {
    let lo = Infinity, hi = -Infinity;
    for (let v = 0; v < regions.length; v++) {
      if (regions[v] !== 0) continue;
      if (Math.abs(P[v * 3 + 1] - y) <= 0.015) {
        const x = P[v * 3];
        if (x < lo) lo = x;
        if (x > hi) hi = x;
      }
    }
    return hi > lo ? (hi - lo) * 0.5 : halfAt(y);
  };
  let waistY = crotchY + (armpitY - crotchY) * 0.52;
  let minWaistW = Infinity;
  const wStep = hasTorsoRegions ? 0.004 : 0.012;
  for (let y = crotchY + 0.12 * H; y <= armpitY - 0.07 * H; y += wStep) {
    const w = hasTorsoRegions ? skinTrunkHalfAt(y) : halfAt(y);
    if (w < minWaistW) { minWaistW = w; waistY = y; }
  }

  if (gnm) {
    // On a straight or full trunk the narrowest slice can be at either
    // extreme. Favor the fitted lumbar landmark, retaining some taper.
    const lumbar = morph.landmarks.spine[1] - 0.024 * H;
    waistY = lumbar + Math.max(-0.012 * H, Math.min(0.012 * H, (waistY - lumbar) * 0.35));
  }
  const chestY = armpitY - 0.035 * H;
  const hipY = crotchY + 0.055 * H;

  // Compute trunkMidChest directly from continuous skin vertices near chestY so ridgeZ / neckCz
  // never jumps when a binary voxel cell flips across chestDepth/belly morph edits.
  let chestSx = 0, chestSz = 0, chestCnt = 0;
  for (let i = 0; i < P.length; i += 3) {
    const x = P[i], y = P[i + 1], z = P[i + 2];
    if (Math.abs(y - chestY) <= 0.035 && Math.abs(x) <= halfAt(chestY) * 0.95) {
      chestSx += x;
      chestSz += z;
      chestCnt++;
    }
  }
  const trunkMidChest: [number, number] = chestCnt >= 8
    ? [chestSx / chestCnt, chestSz / chestCnt]
    : midAt(chestY);

  return {
    ly,
    hy,
    H,
    crotchY,
    hipY,
    waistY,
    chestY,
    armpitY,
    shoulderY,
    neckY,
    neckHalf: Math.max(0.030 * H, neckHalf),
    trunkHalfArmpit: halfAt(armpitY - 0.02 * H),
    trunkMidChest,
  };
}

// ── Landmark-guided arm axes for sleeve placement ────────────────────────────

export function buildArmAxes(
  morph: MorphEvaluation,
  L: DetectedLandmarks,
  halfChestX: number,
  followForearm = false,
): Record<1 | -1, ArmAxis> {
  const lm = morph.landmarks;
  const make = (
    sh: [number, number, number],
    el: [number, number, number],
    wr: [number, number, number],
    sd: 1 | -1,
  ): ArmAxis => {
    let dx = el[0] - sh[0], dy = el[1] - sh[1], dz = el[2] - sh[2];
    const dl = Math.hypot(dx, dy, dz) || 1;
    dx /= dl; dy /= dl; dz /= dl;
    if (sd * dx < 0) { dx = -dx; dy = -dy; dz = -dz; }
    let ux = -dy * dx, uy = 1 - dy * dy, uz = -dy * dz;
    const ul = Math.hypot(ux, uy, uz) || 1;
    ux /= ul; uy /= ul; uz /= ul;
    let fx = dy * uz - dz * uy, fy = dz * ux - dx * uz, fz = dx * uy - dy * ux;
    if (fz < 0) { fx = -fx; fy = -fy; fz = -fz; }
    const ox = sd * Math.min(halfChestX, L.trunkHalfArmpit * 1.05);
    const oy = sh[1] * 0.60 + L.armpitY * 0.40;
    const oz = sh[2];

    const elbowDist = Math.max(0.12, (el[0] - ox) * dx + (el[1] - oy) * dy + (el[2] - oz) * dz);
    if (!followForearm) {
      return { o: [ox, oy, oz], a: [dx, dy, dz], up: [ux, uy, uz], fw: [fx, fy, fz], elbowDist };
    }

    // Forearm segment (elbow -> wrist) with parallel-transported frame so long sleeves follow bent A-pose forearms
    let fdx = wr[0] - el[0], fdy = wr[1] - el[1], fdz = wr[2] - el[2];
    const fl = Math.hypot(fdx, fdy, fdz) || 1;
    fdx /= fl; fdy /= fl; fdz /= fl;
    // Project upper-arm `up` perpendicular to forearm axis `a2`
    const dotU = ux * fdx + uy * fdy + uz * fdz;
    let u2x = ux - dotU * fdx, u2y = uy - dotU * fdy, u2z = uz - dotU * fdz;
    const u2l = Math.hypot(u2x, u2y, u2z) || 1;
    u2x /= u2l; u2y /= u2l; u2z /= u2l;
    let f2x = fdy * u2z - fdz * u2y, f2y = fdz * u2x - fdx * u2z, f2z = fdx * u2y - fdy * u2x;
    const f2l = Math.hypot(f2x, f2y, f2z) || 1;
    f2x /= f2l; f2y /= f2l; f2z /= f2l;
    // Keep front/back orientation continuous with upper-arm `fw`
    if (f2x * fx + f2y * fy + f2z * fz < 0) {
      f2x = -f2x; f2y = -f2y; f2z = -f2z;
    }

    return {
      o: [ox, oy, oz],
      a: [dx, dy, dz],
      up: [ux, uy, uz],
      fw: [fx, fy, fz],
      elbowDist,
      a2: [fdx, fdy, fdz],
      up2: [u2x, u2y, u2z],
      fw2: [f2x, f2y, f2z],
    };
  };
  return {
    1: make(lm.shoulderL, lm.elbowL, lm.wristL, 1),
    [-1]: make(lm.shoulderR, lm.elbowR, lm.wristR, -1),
  };
}

// ── Track 1 Garment 1: Parametric 2D Tunic / Long Robe ───────────────────────

/**
 * Draft and drape a parametric 2D sewing-pattern tunic or long robe directly
 * onto a morphed MPFB body.
 */
export function drapePatternTunic(
  morph: MorphEvaluation,
  bodyTris: Uint16Array | Uint32Array,
  opts: TunicPatternOptions,
): DrapedGarmentResult {
  const t0 = performance.now();
  const bodyP = morph.skinPositions;
  const lm = morph.landmarks;
  const fit = Math.max(0, Math.min(1, opts.fit ?? 0.45));
  const fullness = Math.max(0, Math.min(1.5, opts.fullness ?? 0.5));
  const fullDelta = fullness - 0.5;
  const hemLength = Math.max(-0.22, Math.min(0.28, opts.hemLength ?? 0));
  const sleeveLength = Math.max(0.2, Math.min(1.35, opts.sleeveLength ?? 1));
  const neckline: PatternNecklineStyle = opts.neckline ?? 'crew';
  const neckDepthDelta = Math.max(-0.035, Math.min(0.14, opts.neckDepth ?? 0));
  const neckWidthDelta = Math.max(-0.025, Math.min(0.045, opts.neckWidth ?? 0));
  const hemFlare = Math.max(-0.25, Math.min(0.65, opts.hemFlare ?? 0));
  const isRobe = opts.style === 'robe';
  const isShirt = opts.style === 'shirt';
  const isLongsleeve = opts.style === 'longsleeve';
  const isTee = opts.style === 'tee';
  const isTank = opts.style === 'tank';
  const isJerkin = opts.style === 'jerkin';
  const isSleeveless = isJerkin || isTank;
  const isHipTop = isShirt || isLongsleeve || isTee || isTank;
  const belted = opts.belted ?? (!isRobe && !isHipTop);
  const h = opts.edgeLength ?? (isRobe ? 0.028 : 0.025);

  const field = opts.field ?? new BodyField(bodyP, bodyTris, 0.018, 0.14);
  const L = detectBodyLandmarks(field, morph);
  const H = L.H;
  const { regions } = morph.topology;
  const hasRegions = regions.length === bodyP.length / 3;

  // Use exact torso upper bound when available so stout/curvy silhouettes never confuse neck/collar
  let torsoMaxY = L.neckY;
  if (hasRegions) {
    let y1 = -Infinity;
    for (let v = 0; v < regions.length; v++) {
      if (regions[v] !== 0) continue;
      const y = bodyP[v * 3 + 1];
      if (y > y1) y1 = y;
    }
    if (Number.isFinite(y1)) {
      torsoMaxY = y1;
    }
  }
  const crotchY = L.crotchY;
  const neckBaseY = Math.min(torsoMaxY, lm.neck[1] - 0.015 * H);
  const shoulderY = (lm.shoulderL[1] + lm.shoulderR[1]) * 0.5;
  const armpitY = Math.max(crotchY + 0.24 * H, Math.min(L.armpitY, shoulderY - 0.055 * H));
  const waistY = Math.max(crotchY + 0.11 * H, Math.min(armpitY - 0.09 * H, L.waistY));
  const hipY = crotchY + 0.055 * H;
  const chestY = armpitY - 0.035 * H;

  const bustY = (lm.breastL[1] + lm.breastR[1]) * 0.5;
  const beltCenterY = Math.max(crotchY + 0.08 * H, Math.min(waistY, bustY - 0.068 * H));

  const baseHemY = isRobe
    ? Math.max(L.ly + 0.095 * H, (lm.ankleL[1] + lm.ankleR[1]) * 0.5 + 0.05 * H)
    : isHipTop
      ? (opts.overSkirt ? beltCenterY - 0.045 * H : crotchY - 0.045 * H)
      : isJerkin
        ? (opts.overSkirt ? beltCenterY - 0.045 * H : crotchY - 0.072 * H)
        : Math.max(lm.kneeL[1] + 0.055 * H, crotchY - 0.10 * H);
  const hemY = opts.underWaistcoat && !isRobe && opts.style !== 'tunic'
    // Tucked in, so it ends a little above the hem of the waistcoat.
    ? Math.min(waistY - 0.05 * H, Math.max(crotchY + 0.005 * H, waistY - 0.1 * H))
    : hemLength === 0
      ? baseHemY - (opts.hemDrop ?? 0)
      : Math.max(L.ly + 0.06 * H, Math.min(waistY - 0.04 * H, baseHemY - hemLength));

  const baseNeckOpenX = Math.max(0.058 * H, L.neckHalf + (isTank ? 0.034 : isJerkin ? 0.030 : 0.025) * H);
  const styleWidthOffset =
    neckline === 'mandarin' ? -0.014 * H : neckline === 'scoop' || neckline === 'square' ? 0.012 * H : 0;
  const shHalfX = Math.max(Math.abs(lm.shoulderL[0]), Math.abs(lm.shoulderR[0]), L.trunkHalfArmpit * 1.05);
  const neckOpenX = Math.max(0.046 * H, Math.min(shHalfX * 0.78, baseNeckOpenX + styleWidthOffset + neckWidthDelta));

  const shoulderTopAt = (absX: number): number => {
    let topY = -Infinity;
    for (let v = 0; v < bodyP.length / 3; v++) {
      if (hasRegions && regions[v] !== 0 && regions[v] !== 3 && regions[v] !== 4) continue;
      const x = Math.abs(bodyP[v * 3]), y = bodyP[v * 3 + 1];
      if (Math.abs(x - absX) < 0.018 && y < neckBaseY + 0.015 * H && y > armpitY - 0.01 * H) {
        if (y > topY) topY = y;
      }
    }
    return Number.isFinite(topY) ? topY : shoulderY + 0.02 * H;
  };

  // Compute exact trunk girth at height y from torso+leg vertices, taking the max against
  // any layered under-garment (e.g. breeches/trousers) already baked into `field` so a fitted
  // tunic over breeches never sizes narrower than the breeches hips and rides up over the hip crest.
  const trunkGirthAt = (y: number, includeFieldLayer = false): number => {
    let bareG = 0;
    if (hasRegions) {
      const pts: Pt2[] = [];
      for (let v = 0; v < regions.length; v++) {
        const r = regions[v];
        if (r !== 0 && r !== 7 && r !== 8) continue;
        if (Math.abs(bodyP[v * 3 + 1] - y) <= 0.022) pts.push([bodyP[v * 3], bodyP[v * 3 + 2]]);
      }
      if (pts.length >= 10) bareG = perim(hull2(pts));
    }
    if (bareG === 0 || includeFieldLayer) {
      const sec = sectionAt(field, y, 0.011, 0.14);
      if (sec) {
        const fieldG = perim(sec.hull);
        // Clamp against any outlier arm/hand touch at waist/hip height while still clearing full breeches.
        bareG = bareG === 0 ? fieldG : Math.max(bareG, Math.min(fieldG, bareG * 1.26));
      }
    }
    return bareG > 0 ? bareG : 0.55 * H;
  };

  // Sample chest + bust peak (including breastL/R height) so heavy-bust archetypes have full front ease.
  // At waist and hip, include any under-layer (breeches/trousers) in `field` so fitted tunics clear the hips cleanly.
  const chestG = Math.max(trunkGirthAt(chestY), trunkGirthAt(bustY), trunkGirthAt(armpitY - 0.065 * H));
  const waistG = Math.max(trunkGirthAt(waistY, Boolean(opts.field)), trunkGirthAt(waistY - 0.035 * H, Boolean(opts.field)));
  const hipG = Math.max(trunkGirthAt(hipY, Boolean(opts.field)), trunkGirthAt(crotchY + 0.025 * H, Boolean(opts.field)));

  // Ease factor: 0 = generous heroic drape, 1 = tailored close fit
  const isModernFitted = isLongsleeve || isTee || isTank;
  const chestEase = isRobe
    ? 1.24 - 0.08 * fit
    : isJerkin || isModernFitted
      ? 1.16 - 0.07 * fit
      : isShirt
        ? 1.22 - 0.08 * fit
        : 1.20 - 0.08 * fit;
  const waistEase = isJerkin || isModernFitted
    ? 1.16 - 0.09 * fit
    : belted
      ? 1.28 - 0.08 * fit
      : 1.22 - 0.12 * fit;
  const hipEase = isRobe
    ? 1.36 - 0.10 * fit
    : isJerkin || isModernFitted
      ? 1.18 - 0.06 * fit
      : 1.24 - 0.08 * fit;

  // Independent garment fullness expands sleeve billow, belted blouson, and hem/skirt flare
  // without forcing the user to loosen chest fit or shrink the body underneath.
  // Compute baseline stations first so fullness multipliers never compound across waist -> hip -> hem.
  // Keep the fitted shirt close enough to fit inside another layer. Ease
  // is the fraction above actual girth, so reduce only that fraction.
  const ease = (value: number) => morph.topology.layoutId === 'gnm' && !isRobe
    ? 1 + (value - 1) * 0.58 : value;
  const baseChestHalf = Math.max((chestG * ease(chestEase)) / 4, L.trunkHalfArmpit * ease(isSleeveless ? 1.08 : 1.12));
  // Preserve classic medieval blouson for relaxed/standard tunics (fit <= 0.72) and high fullness,
  // while letting fitted jerkins/bodices taper cleanly to the waist even when a skirt/breeches raises fullness.
  const tailoredTaper = isJerkin
    ? Math.max(0, Math.min(1, (fit - 0.45) / 0.45))
    : fit > 0.72
      ? Math.min(1, (fit - 0.72) / 0.28)
      : 0;
  const blousonBlend = isJerkin
    ? Math.max(0.04, Math.min(0.50, (1 - tailoredTaper) * 0.45))
    : Math.max(0.15, Math.min(1, 1 - tailoredTaper * 0.85 + Math.max(0, fullDelta) * 0.85));
  const rawWaistHalf = (waistG * ease(waistEase)) / 4;
  const blousonWaistHalf = Math.max(rawWaistHalf, baseChestHalf * 0.96, (hipG * 1.12) / 4);
  const baseWaistHalf = belted
    ? rawWaistHalf + (blousonWaistHalf - rawWaistHalf) * blousonBlend
    : Math.max(rawWaistHalf, (1.10 * waistG) / 4);
  const baseHipHalf = Math.max((hipG * ease(hipEase)) / 4, baseWaistHalf * 1.02);
  const baseHemHalf = isRobe
    ? Math.max(baseHipHalf * (1.36 - 0.12 * fit), baseChestHalf * 1.15)
    : isHipTop || isJerkin
      ? Math.max(baseHipHalf * 1.05, baseChestHalf * 0.96)
      : Math.max(baseHipHalf * (1.14 - 0.05 * fit), baseChestHalf * 1.02);

  const chestFullMul = isJerkin ? 1 : 1 + 0.12 * Math.max(0, fullDelta);
  const waistFullMul = isJerkin
    ? Math.max(0.94, 1 + (fullDelta < 0 ? 0.10 * fullDelta : 0))
    : belted
      ? Math.max(0.92, 1 + (fullDelta > 0 ? 0.18 : 0.14) * fullDelta)
      : Math.max(0.92, 1 + (fullDelta > 0 ? 0.16 : 0.12) * fullDelta);
  const hipFullMul = Math.max(0.88, 1 + (fullDelta > 0 ? 0.36 : 0.24) * fullDelta);
  const hemFullMul = Math.max(0.86, 1 + (fullDelta > 0 ? 0.46 : 0.32) * fullDelta);
  const sleeveFullMul = Math.max(0.80, 1 + 0.34 * fullDelta);

  const chestHalf = baseChestHalf * chestFullMul;
  const waistHalf = baseWaistHalf * waistFullMul;
  // Never let negative hemFlare shrink the skirt narrower than the under-layer hip/breeches girth
  // (including parted thighs at hem height), which otherwise pulls the tight skirt downward/outward during drape.
  const hemUnderG = hemFlare < 0 && opts.field ? trunkGirthAt(Math.max(hemY, crotchY - 0.14 * H), true) : hipG;
  const hipFloorHalf = (hipG * 1.05) / 4;
  const hemFloorHalf = (Math.max(hipG, hemUnderG) * 1.08) / 4;
  const rawHipHalf = baseHipHalf * hipFullMul * Math.max(0.85, 1 + 0.35 * hemFlare);
  const rawHemHalf = baseHemHalf * hemFullMul * Math.max(0.75, 1 + hemFlare);
  const hipHalf = hemFlare < 0 ? Math.max(hipFloorHalf, rawHipHalf) : rawHipHalf;
  const hemHalf = hemFlare < 0 ? Math.max(hemFloorHalf, rawHemHalf) : rawHemHalf;

  // Measure actual upper-arm & forearm/wrist radii STRICTLY on arm.L region vertices
  const shL = lm.shoulderL, elL = lm.elbowL, wrL = lm.wristL;
  const axDx = elL[0] - shL[0], axDy = elL[1] - shL[1], axDz = elL[2] - shL[2];
  const axLen = Math.hypot(axDx, axDy, axDz) || 1;
  const ux = axDx / axLen, uy = axDy / axLen, uz = axDz / axLen;
  const faDx = wrL[0] - elL[0], faDy = wrL[1] - elL[1], faDz = wrL[2] - elL[2];
  const faLen = Math.hypot(faDx, faDy, faDz) || 1;
  const fux = faDx / faLen, fuy = faDy / faLen, fuz = faDz / faLen;

  // Determine whether sleeves reach past the elbow so extended sleeves bend smoothly along the forearm polyline
  const wantsExtendedForearm = !isSleeveless && (isLongsleeve || sleeveLength > 1.02);
  const arms = buildArmAxes(morph, L, chestHalf, wantsExtendedForearm);
  let maxArmR = 0.044 * H;
  let maxWristR = 0.028 * H;
  for (let v = 0; v < bodyP.length / 3; v++) {
    if (hasRegions && regions[v] !== 3) continue;
    const vx = bodyP[v * 3] - shL[0], vy = bodyP[v * 3 + 1] - shL[1], vz = bodyP[v * 3 + 2] - shL[2];
    const proj = vx * ux + vy * uy + vz * uz;
    if (proj >= 0.10 * axLen && proj <= 0.72 * axLen) {
      const rx = vx - proj * ux, ry = vy - proj * uy, rz = vz - proj * uz;
      const r = Math.hypot(rx, ry, rz);
      if (r < 0.095 * H && r > maxArmR) maxArmR = r;
    }
    const fvx = bodyP[v * 3] - elL[0], fvy = bodyP[v * 3 + 1] - elL[1], fvz = bodyP[v * 3 + 2] - elL[2];
    const fproj = fvx * fux + fvy * fuy + fvz * fuz;
    if (fproj >= 0.62 * faLen && fproj <= 0.96 * faLen) {
      const rx = fvx - fproj * fux, ry = fvy - fproj * fuy, rz = fvz - fproj * fuz;
      const r = Math.hypot(rx, ry, rz);
      if (r < 0.068 * H && r > maxWristR) maxWristR = r;
    }
  }
  maxArmR = Math.max(0.038 * H, Math.min(0.082 * H, maxArmR));
  maxWristR = Math.max(0.025 * H, Math.min(0.055 * H, maxWristR));
  const armHalfCirc = Math.PI * maxArmR;
  const wristHalfCirc = Math.PI * maxWristR;
  const longSleeveCap = (0.098 + 0.068 * Math.max(0, fullDelta)) * H;
  const shortSleeveCap = (0.115 + 0.070 * Math.max(0, fullDelta)) * H;
  const cuffHalfW = isLongsleeve
    ? Math.min(
        longSleeveCap,
        Math.max(0.058 * H, wristHalfCirc * (1.32 - 0.10 * fit), armHalfCirc * 0.66) * sleeveFullMul,
      )
    : Math.min(
        shortSleeveCap,
        Math.max(isRobe ? 0.064 * H : isShirt ? 0.068 * H : 0.060 * H, armHalfCirc * (isRobe ? 1.20 : isShirt ? 1.24 : 1.18)) * sleeveFullMul,
      );

  const sleeveStart = isSleeveless
    ? Math.max(neckOpenX + 0.045 * H, Math.min(shHalfX * (isTank ? 0.80 : 0.90), chestHalf * 0.98))
    : Math.max(shHalfX * 0.98, chestHalf);
  const elbowDistL = arms[1].elbowDist ?? axLen;
  const wristSleeveLen = Math.max(axLen * 1.55, elbowDistL + faLen * 0.89 - (sleeveStart - chestHalf));
  const baseSleeveLen = isSleeveless
    ? 0
    : isLongsleeve
      ? wristSleeveLen
      : isRobe
        ? axLen * 0.85
        : isShirt
          ? axLen * 1.18
          : isTee
            ? axLen * 0.36
            : axLen * 0.38;
  const sleeveLen = isSleeveless
    ? 0
    : sleeveLength === 1
      ? baseSleeveLen
      : sleeveLength < 1
        ? Math.max(axLen * 0.14, baseSleeveLen * sleeveLength)
        : isLongsleeve
          ? Math.min(wristSleeveLen * 1.06, baseSleeveLen * sleeveLength)
          : baseSleeveLen + ((sleeveLength - 1) / 0.35) * Math.max(0, wristSleeveLen - baseSleeveLen);
  const sleeveTipX = sleeveStart + sleeveLen;
  // Seen to end above the elbow, so nothing but the shoulder holds the top up. Collars are left out: they are fitted
  // to the neck landmark, ride up over the chin if the shoulder line is lifted, and gape behind if only the sleeve moves.
  const collared = neckline === 'mandarin' || neckline === 'folded';
  const shortSleeve = !isSleeveless && !opts.underCoat && !collared && sleeveLen < elbowDistL;

  // Tailored shoulder line: hugs the real clavicle/trapezius/deltoid without rising toward the chin.
  // For full-length robes/day-dresses, slope gently from trapezius to deltoid so Low-LOD shoulders read round, never boxy.
  const shoulderAllowance = (isRobe ? 0.010 : 0.016) * H;
  const shoulderOuterAllowance = (isRobe ? 0.006 : 0.016) * H;
  const shoulderInnerY = Math.min(neckBaseY + 0.010 * H, shoulderTopAt(neckOpenX) + shoulderAllowance);
  const rawOuterY = shoulderTopAt(Math.min(shHalfX, sleeveStart * 0.95)) + shoulderOuterAllowance;
  const shoulderOuterY = isRobe
    ? Math.min(shoulderInnerY - 0.012 * H, rawOuterY)
    : Math.min(shoulderInnerY, rawOuterY);

  // On some bodies the shoulder stands higher than the neck landmark suggests. A long sleeve hangs from
  // the arm and copes, but a sleeveless or short-sleeved top cut below the shoulder is torn open over it, so
  // lift the line clear.
  const clearOfShoulder = (x: number, y: number): number => {
    let top = -Infinity;
    for (let v = 0; v < bodyP.length; v += 3) {
      if (Math.abs(Math.abs(bodyP[v]) - x) < 0.012 && bodyP[v + 1] < torsoMaxY + 0.02 * H) top = Math.max(top, bodyP[v + 1]);
    }
    return top > y ? top + 0.01 * H : y;
  };

  const topPts: Pt2[] = isSleeveless
    ? ([
        [neckOpenX, shoulderInnerY],
        [neckOpenX + (sleeveStart - neckOpenX) * 0.5, shoulderInnerY * 0.55 + shoulderOuterY * 0.45],
        [sleeveStart, shoulderOuterY],
      ] as Pt2[]).map(([x, y]): Pt2 => [x, clearOfShoulder(x, y)])
    : ([
        [neckOpenX, shoulderInnerY],
        [neckOpenX + (sleeveStart - neckOpenX) * 0.5, shoulderInnerY * (isRobe ? 0.48 : 0.55) + shoulderOuterY * (isRobe ? 0.52 : 0.45)],
        [sleeveStart, shoulderOuterY],
        [sleeveStart + sleeveLen * 0.5, shoulderOuterY - (isRobe ? 0.013 : 0.008)],
        [sleeveTipX, shoulderOuterY - (isRobe ? 0.024 : 0.016)],
      ] as Pt2[]).map(([x, y], k): Pt2 => [x, shortSleeve && k < 2 ? clearOfShoulder(x, y) : y]);

  // Armhole closes cleanly below armpit and strictly above waistY;
  // for tapered or full billowing sleeves ensure upper-arm/elbow span stays generous without dipping into the belt band.
  const armholeY = isSleeveless
    ? Math.max(waistY + 0.055 * H, armpitY - 0.032 * H)
    : isLongsleeve
      ? Math.max(
          waistY + 0.048 * H,
          Math.min(armpitY - 0.038 * H, shoulderOuterY - Math.max(cuffHalfW * 1.30, armHalfCirc * 1.16 * sleeveFullMul)),
        )
      : Math.max(waistY + 0.055 * H, Math.min(armpitY - 0.035 * H, shoulderOuterY - cuffHalfW * 1.15));
  const sides: [number, number][] = [
    [armholeY, chestHalf],
    [waistY, waistHalf],
    [hipY, hipHalf],
    [hemY, hemHalf],
  ].filter((row, idx, arr) => idx === 0 || row[0] < arr[idx - 1][0] - 0.025) as [number, number][];
  if (sides[sides.length - 1][0] > hemY + 0.02) sides.push([hemY, hemHalf]);

  const baseNeckDepth = isTank ? 0.105 * H : isJerkin ? 0.098 * H : isLongsleeve || isTee ? 0.072 * H : isRobe ? 0.075 * H : 0.082 * H;
  // Quadratic Bézier midpoint drops by 0.5 * neckDepth, so scale neckDepthDelta by 2x
  // to make +1 cm of outfit.neckDepth lower the center neckline scoop by ~1 cm.
  const styleDepthDefault =
    neckline === 'v-neck' ? 0.045 * H
    : neckline === 'slit' ? 0.050 * H
    : neckline === 'scoop' ? 0.035 * H
    : neckline === 'square' ? 0.030 * H
    : 0;
  const neckDepth = (neckDepthDelta === 0 && styleDepthDefault === 0)
    ? baseNeckDepth
    : Math.max(0.032 * H, Math.min(Math.max(0.10 * H, (shoulderInnerY - waistY) * 0.85), baseNeckDepth + styleDepthDefault + 2 * neckDepthDelta));

  const spec: TunicSpec = {
    top: topPts,
    sides,
    hemY,
    armholeY,
    neckDepth,
    neckline,
    sleeve: isSleeveless ? undefined : { width: cuffHalfW },
  };

  const outline = buildTunicOutline(spec);
  // Use an asymmetric back nape curve whenever a shaped front neckline or deep front cut is active,
  // keeping the back collar cleanly seated at the nape instead of plunging down the spine.
  const useAsymBack = neckline !== 'crew' || neckDepthDelta > 0.005;
  const backOutline = useAsymBack
    ? buildTunicOutline({
        ...spec,
        neckline: neckline === 'mandarin' || neckline === 'folded' ? 'mandarin' : 'crew',
        neckDepth: neckline === 'mandarin' || neckline === 'folded' ? 0.010 * H : Math.min(0.055 * H, baseNeckDepth * 0.65),
      })
    : undefined;
  const mesh = buildTunicMesh(outline, h, backOutline);
  const yRef = Math.min(armholeY, armpitY - 0.04 * H);
  const tab = buildSectionTable(field, hemY - 0.04, yRef + 0.02, 0.011, outline.W, 0.024, crotchY);
  const sleeveInfo = spec.sleeve
    ? {
        half: chestHalf,
        side: new Int8Array(mesh.n),
        armholeY: spec.armholeY,
        tip: topPts[topPts.length - 1][0],
        underY: topPts[topPts.length - 1][1] - spec.sleeve.width,
        arms,
        // The panel runs out past the shoulder joint, so its sleeve begins that much further down the arm.
        // Begun at the joint, a short sleeve starts folded back inside the shoulder and never comes out clean.
        // Sleeves cut to reach the elbow or beyond are measured from the joint and stay there.
        along: shortSleeve ? Math.max(0, Math.min(chestHalf - Math.abs(arms[1].o[0]), elbowDistL - sleeveLen)) : 0,
      }
    : null;

  const P0 = placeTunic(mesh, outline, tab, {
    top: topPts,
    yRef,
    lift: (isRobe ? 0.012 : 0.020) * H,
    field,
    clear: 0.014,
    ridgeZ: L.trunkMidChest[1],
    sleeve: sleeveInfo,
  });

  const cloth = new Cloth(
    { P: P0, tris: mesh.T },
    {
      bend: 0.55,
      gap: 0.006,
      friction: 0.44,
      damping: 0.16,
      iters: 4,
      selfRing: 1,
      selfTri: true,
    },
  );
  applyFlatRest(cloth, mesh.uv, mesh.T, mesh.n);
  cloth.setIsoBend(mesh.uv, isRobe ? 0.012 : 0.015, 9.8);
  if (sleeveInfo) {
    cloth.noBelt = Uint8Array.from(sleeveInfo.side, Math.abs);
  }

  const s0 = new Float32Array(cloth.L.length);
  for (let e = 0; e < cloth.L.length; e++) {
    const a = cloth.E[e * 2], b = cloth.E[e * 2 + 1];
    const placedL = Math.hypot(P0[a * 3] - P0[b * 3], P0[a * 3 + 1] - P0[b * 3 + 1], P0[a * 3 + 2] - P0[b * 3 + 2]);
    s0[e] = Math.max(0.8, Math.min(1.45, placedL / (cloth.L[e] || 1e-6)));
  }

  const beltBandY: [number, number] | null = belted ? [beltCenterY - 0.020 * H, beltCenterY + 0.020 * H] : null;
  const belt = beltBandY ? buildBeltRing(field, beltBandY[0], beltBandY[1]) : null;
  // A full bust can lift a short bodice completely out of the cinch band.
  // Catch its bottom edge by pattern coordinates, before drape changes its height.
  const tuckedHem: number[] = [];
  if (belt && opts.overSkirt && (isHipTop || isJerkin)) {
    for (let i = 0; i < mesh.n; i++) {
      if (mesh.uv[i * 2 + 1] <= hemY + 1e-5 && !cloth.noBelt?.[i]) tuckedHem.push(i);
    }
  }
  // Restrict belt cinch strictly to vertices whose flat-pattern Y sits at/above the waist band
  // (never hip/thigh skirt vertices), so a short/fitted tunic hem over breeches can never be sucked
  // up over the hip crest into a peplum.
  let beltEligible: Uint8Array | null = null;
  if (beltBandY) {
    beltEligible = new Uint8Array(mesh.n);
    const uvLo = beltBandY[0] - 0.035 * H;
    for (let i = 0; i < mesh.n; i++) {
      if (mesh.uv[i * 2 + 1] >= uvLo) beltEligible[i] = 1;
    }
  }
  let inBand: Uint8Array | null = belt ? updateBeltBand(cloth, belt.band[0], belt.band[1], beltEligible) : null;
  const legs = buildLegColumn(field, hemY - 0.08, belt ? belt.band[0] : yRef - 0.1, 0.012, crotchY);

  const settleSecs = opts.settleSecs ?? (isRobe ? 1.35 : 1.15);
  const frames = Math.round(settleSecs * 60);
  const substeps = 14;

  for (let f = 0; f < frames; f++) {
    const t = f / 60;
    const k = Math.min(1, t / 0.35);
    for (let e = 0; e < cloth.L.length; e++) cloth.size[e] = s0[e] + (1 - s0[e]) * k;
    if (belt && f % 6 === 0) inBand = updateBeltBand(cloth, belt.band[0], belt.band[1], beltEligible);
    const beltClear = Math.max(0.015, 0.055 * (1 - Math.max(0, t - 0.25) / 0.55));

    for (let s = 0; s < substeps; s++) {
      if (belt && inBand && t > 0.25) {
        for (const i of tuckedHem) {
          const j = 3 * i + 1;
          const rise = cloth.x[j] - (beltCenterY - 0.008 * H);
          if (rise > 0) {
            cloth.x[j] -= rise * 0.2;
            cloth.v[j] *= 0.5;
          }
        }
        cinchBeltRing(cloth, belt, beltClear, 0.012, beltEligible);
        for (let i = 0; i < cloth.n; i++) {
          if (inBand[i]) { cloth.v[i * 3] *= 0.72; cloth.v[i * 3 + 1] *= 0.72; cloth.v[i * 3 + 2] *= 0.72; }
        }
      }
      cloth.step(1 / (60 * substeps), {
        gravity: [0, -9.8 * k, 0],
        sdf: field,
        floorY: 0.004,
        steps: 1,
        selfHit: t > 0.25 && s === substeps - 1,
      });
      keepOffLegs(cloth, legs, 0.006);
    }
    // Suppress initial placement constraint-projection impulse so garments relax smoothly
    // to static equilibrium rather than launching and buckling differently on sub-mm morph edits.
    if (f < 8) {
      for (let i = 0; i < cloth.v.length; i++) cloth.v[i] *= 0.25;
    }
  }

  // Final composite-SDF (under-layer trousers/skirt) + exact triangle-level + protrusion-tip
  // clearance, followed by gentle Laplacian fairing and a final composite pushOut so fairing
  // never pulls the hem back through stacked under-layer trouser/skirt folds.
  const tipR = Math.max(0.038, h * 1.55);
  field.pushOut(cloth.x, 0.0095);
  field.exactOut(cloth.x, 0.0085);
  for (let k = 0; k < 5 && field.tipsOut(cloth.x, 0.0095, tipR); k++) {
    field.pushOut(cloth.x, 0.0095);
    field.exactOut(cloth.x, 0.0085);
  }
  const crossings = smoothCrumples(field, cloth.x, mesh.T, 0.0085);
  if (field.tipsOut(cloth.x, 0.0095, tipR)) {
    field.exactOut(cloth.x, 0.0085);
  }
  if (sleeveInfo?.along) evenCuffs(cloth.x, mesh.T, sleeveInfo.side);
  fairClothSurface(field, cloth.x, mesh.T, cloth.pin, 3, 0.35, 0.007);
  field.pushOut(cloth.x, 0.009);
  field.exactOut(cloth.x, 0.008);

  // Clearance at the top of a skirt can push the tucked shirt hem back
  // above the buckle. Restore the overlap before NeDO pins the waistband.
  // Carry the adjustment up the original panel, excluding loose sleeves.
  if (belt && tuckedHem.length) {
    const depth = 0.065 * H;
    const fall = new Float32Array(mesh.n);
    for (const i of tuckedHem) {
      const lift = Math.min(0.04 * H, cloth.x[3 * i + 1] - (beltCenterY - 0.007 * H));
      if (lift <= 0) continue;
      for (let j = 0; j < mesh.n; j++) {
        if (cloth.noBelt?.[j] || mesh.side[i] * mesh.side[j] < 0) continue;
        const dy = (mesh.uv[2 * j + 1] - hemY) / depth;
        if (dy >= 1) continue;
        const dx = (mesh.uv[2 * i] - mesh.uv[2 * j]) / (0.035 * H);
        fall[j] = Math.max(fall[j], lift * Math.max(0, 1 - dy * dy - dx * dx));
      }
    }
    for (let i = 0; i < mesh.n; i++) cloth.x[3 * i + 1] -= fall[i];
    cinchBeltRing(cloth, belt, 0.009, 0.004, beltEligible);
  }

  // Going over the chest takes up length, more on some bodies than others, and can lift the hem off the
  // waistband. A belt holds it down. Without one, cut the top longer by what is missing and drape it again.
  if (opts.skirtTopY !== undefined && !belt && !opts.underWaistcoat && (isHipTop || isJerkin)) {
    const hem: number[] = [];
    for (let i = 0; i < mesh.n; i++) {
      if (mesh.uv[i * 2 + 1] <= hemY + 1e-5 && !sleeveInfo?.side[i]) hem.push(cloth.x[i * 3 + 1]);
    }
    // Most of the hem has to lie well over the band, and no point of it may leave skin bare.
    hem.sort((a, b) => a - b);
    const most = hem[Math.floor(hem.length * 0.8)] - opts.skirtTopY, highest = hem[hem.length - 1] - opts.skirtTopY;
    if (most > -0.005 * H || highest > 0.002) {
      const hemDrop = Math.min(0.08 * H, Math.max(most + 0.02 * H, highest + 0.01 * H));
      return drapePatternTunic(morph, bodyTris, { ...opts, skirtTopY: undefined, hemDrop });
    }
  }

  let packed = packTwoPanelsV2(cloth.x, mesh.T, mesh.uv, mesh.side, {
    sleeveStart: isSleeveless ? 0 : sleeveStart,
    sleeveMinY: armholeY - 0.015,
    sleeveSide: sleeveInfo?.side,
  });
  if (neckline === 'folded') {
    packed = appendFoldedCollarAndLapels(packed, field, [0, neckBaseY, L.trunkMidChest[1]], H, {
      neckMinY: shoulderInnerY - 0.065 * H,
      neckMaxY: neckBaseY + 0.045 * H,
      shirtPattern: mesh,
      collarStand: 0.012 * H,
      collarWidth: 0.024 * H,
      foldDownRatio: 0.80,
    });
  }
  const normals = computeNormals(packed.P, packed.T);
  const strain95 = flatStrain95(cloth.x, mesh.T, mesh.uv, mesh.n, inBand);
  const insideCount = field.insideCount(cloth.x, 0.001);

  let coverage: GarmentCoverageReport | undefined;
  if (opts.runCoverage !== false) {
    const bodyMesh: MeshLike = { P: bodyP, T: bodyTris };
    const garMesh: MeshLike = { P: packed.P, T: packed.T };
    coverage = inspectGarmentCoverage(bodyMesh, garMesh, `garment.${opts.style}`);
  }

  return {
    name: `garment.${opts.style}`,
    kind: opts.style,
    positions: packed.P,
    sleeveSide: packed.sleeveSide,
    normals,
    uvs: packed.U,
    uvsV1: packed.Uv1,
    indices: packed.T,
    panelSide: packed.panelSide,
    uvScale: packed.scale,
    beltBandY,
    stats: {
      verts: packed.P.length / 3,
      tris: packed.T.length / 3,
      drapeMs: Math.round(performance.now() - t0),
      strain95: Number(strain95.toFixed(4)),
      insideCount,
      selfCrossings: crossings,
      coverage,
    },
  };
}

// ── Track 1 Garment 2: Parametric Draped Cloak (layers cleanly over tunic!) ──

/**
 * Draft and drape a parametric 2D flat-panel cloak/cape pinned at the collar
 * shoulders, optionally layered over an existing tunic/robe via `BodyField.addLayer`.
 */
export function drapePatternCloak(
  morph: MorphEvaluation,
  bodyTris: Uint16Array | Uint32Array,
  opts: CloakPatternOptions,
): DrapedGarmentResult {
  const t0 = performance.now();
  const bodyP = morph.skinPositions;
  const lm = morph.landmarks;
  const isLong = opts.style === 'long';

  const field = opts.field ?? new BodyField(bodyP, bodyTris, 0.018, 0.14);
  if (opts.underLayer) {
    field.clearLayers();
    field.addLayer(opts.underLayer.positions, opts.underLayer.thickness ?? 0.006, 0.018);
    field.smoothLayers(0.65);
  }

  const L = detectBodyLandmarks(field, morph);
  const H = L.H;
  const shL = lm.shoulderL, shR = lm.shoulderR;
  const shSpan = Math.max(Math.abs(shL[0] - shR[0]), L.trunkHalfArmpit * 2.1);
  const shoulderAvgY = (shL[1] + shR[1]) * 0.5;
  const neckY = Math.min(L.neckY - 0.016 * H, shoulderAvgY + 0.036 * H);
  const cloakLen = isLong ? 0.68 * H : 0.34 * H;
  const edgeTarget = opts.edgeLength ?? (isLong ? 0.036 : 0.026);

  // Separate the 3D collar wrap around the back of the neck/shoulders from the
  // 2D flat sector angle so the collar spans shoulder-to-shoulder while the
  // hanging body tapers gently (~13-15 deg) instead of flaring into a 2m tent.
  const collarHalfAngle = isLong ? Math.PI * 0.42 : Math.PI * 0.38;
  const halfArc = isLong ? Math.PI * 0.095 : Math.PI * 0.115;

  // 1. Trace the exact 3D collar curve over the back of the neck and shoulder ridge (clear of arms)
  const sBuf = [0, 0, 0, 0];
  const fBuf = [0, 0, 0, 0];
  const neckCx = 0;
  const neckCz = L.trunkMidChest[1];
  const collarRx = Math.min(shSpan * 0.34, L.neckHalf + 0.044 * H);
  const collarRz = L.neckHalf + 0.024 * H;

  const sampleCollar3D = (uArc: number): [number, number, number] => {
    const theta = (uArc * 2 - 1) * collarHalfAngle;
    const sideFrac = Math.abs(theta) / collarHalfAngle;
    const maxCollarY = neckY + 0.006 * H;
    let px = neckCx + Math.sin(theta) * collarRx;
    let py = Math.min(maxCollarY, neckY - sideFrac * 0.020 * H + 0.004 * H);
    let pz = neckCz - Math.cos(theta) * collarRz;
    for (let step = 0; step < 60; step++) {
      if (!field.sample(px, py, pz, sBuf)) break;
      field.sample(px, py, pz, fBuf, field.F);
      const need = Math.max(0.010, fBuf[0] + 0.008);
      if (sBuf[0] >= need) break;
      const push = Math.max(0.0004, need - sBuf[0]);
      px += sBuf[1] * push * 0.45;
      if (py < maxCollarY) py = Math.min(maxCollarY, py + Math.max(0.0, sBuf[2]) * push * 0.35);
      pz += Math.min(-0.45, sBuf[3]) * push;
    }
    return [px, py, pz];
  };

  // Measure collar arc length on 32 dense samples so the 2D flat neckline matches 3D length (0% collar strain)
  const collarDense: [number, number, number][] = [];
  const cumDense = new Float64Array(33);
  for (let i = 0; i <= 32; i++) {
    collarDense.push(sampleCollar3D(i / 32));
    if (i > 0) {
      const a = collarDense[i - 1], b = collarDense[i];
      cumDense[i] = cumDense[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    }
  }
  const collarArcLen = cumDense[32] || 0.25 * H;
  const r0Flat = Math.max(0.06 * H, collarArcLen / (2 * halfArc));
  const r1Flat = r0Flat + cloakLen;

  const collarAtFrac = (frac: number): [number, number, number] => {
    const target = Math.max(0, Math.min(1, frac)) * collarArcLen;
    let k = 1;
    while (k < 32 && cumDense[k] < target) k++;
    const seg = cumDense[k] - cumDense[k - 1] || 1e-6;
    const t = (target - cumDense[k - 1]) / seg;
    const a = collarDense[k - 1], b = collarDense[k];
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  };

  // 2. Build a 2D circular-sector flat pattern outline and triangulate with equilateral Delaunay lattice.
  // Derive segment counts from nominal height H so small body morph edits never flip collar/hem topology.
  const nomCollarArc = (isLong ? 0.30 : 0.27) * H;
  const nomR0 = Math.max(0.06 * H, nomCollarArc / (2 * halfArc));
  const nCollarSegs = Math.max(10, Math.round(nomCollarArc / edgeTarget));
  const nSideSegs = Math.max(8, Math.round(cloakLen / edgeTarget));
  const nHemSegs = Math.max(18, Math.round((2 * halfArc * (nomR0 + cloakLen)) / edgeTarget));

  const boundary: Pt2[] = [];
  const collarVertCount = nCollarSegs + 1;
  // Inner collar arc from -halfArc to +halfArc
  for (let i = 0; i <= nCollarSegs; i++) {
    const th = ((i / nCollarSegs) * 2 - 1) * halfArc;
    boundary.push([Math.sin(th) * r0Flat, -Math.cos(th) * r0Flat]);
  }
  // Left side edge (+halfArc) from collar out to hem
  for (let i = 1; i < nSideSegs; i++) {
    const r = r0Flat + (i / nSideSegs) * cloakLen;
    boundary.push([Math.sin(halfArc) * r, -Math.cos(halfArc) * r]);
  }
  // Outer hem arc from +halfArc back to -halfArc
  for (let i = 0; i <= nHemSegs; i++) {
    const th = (1 - (i / nHemSegs) * 2) * halfArc;
    boundary.push([Math.sin(th) * r1Flat, -Math.cos(th) * r1Flat]);
  }
  // Right side edge (-halfArc) from hem back to collar
  for (let i = nSideSegs - 1; i >= 1; i--) {
    const r = r0Flat + (i / nSideSegs) * cloakLen;
    boundary.push([Math.sin(-halfArc) * r, -Math.cos(-halfArc) * r]);
  }

  const interior = lattice(boundary, edgeTarget, 31);
  const allPts = boundary.concat(interior);
  const trisArr = meshPanel(boundary, interior, boundary);
  const nv = allPts.length;

  // Ensure triangles face outward (-Z back)
  const T = new Uint32Array(trisArr.length * 3);
  for (let t = 0; t < trisArr.length; t++) {
    const [a, b, c] = trisArr[t];
    const ax = allPts[a][0], ay = allPts[a][1];
    const bx = allPts[b][0], by = allPts[b][1];
    const cx = allPts[c][0], cy = allPts[c][1];
    const cross2 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (cross2 > 0) { T[t * 3] = a; T[t * 3 + 1] = c; T[t * 3 + 2] = b; }
    else { T[t * 3] = a; T[t * 3 + 1] = b; T[t * 3 + 2] = c; }
  }

  // Measure body backmost Z envelope behind shoulders/hips so cloak starts completely clear of body & arms
  let bodyBackZ = neckCz - 0.14 * H;
  for (let i = 0; i < bodyP.length; i += 3) {
    if (bodyP[i + 1] > L.ly + 0.25 * H && bodyP[i + 1] < L.neckY && Math.abs(bodyP[i]) < shSpan * 0.55) {
      if (bodyP[i + 2] < bodyBackZ) bodyBackZ = bodyP[i + 2];
    }
  }

  // Isometric hanging drape: a narrow circular sector (2*halfArc) maps with ~0%
  // strain onto a steeply hanging back cone (sinAlpha ~ 0.16..0.24) that stays
  // close behind the back and clear of the arms in both T-pose and walk clips.
  const halfArc3D = isLong ? Math.PI * 0.44 : Math.PI * 0.46;
  const sinAlpha = Math.min(0.26, halfArc / halfArc3D);
  const cosAlpha = Math.sqrt(Math.max(0.05, 1 - sinAlpha * sinAlpha));

  const uvFlat = new Float64Array(nv * 2);
  const U = new Float32Array(nv * 2);
  const P0 = new Float32Array(nv * 3);
  const pin = new Uint8Array(nv);

  let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
  for (let i = 0; i < nv; i++) {
    const fx = allPts[i][0], fy = allPts[i][1];
    uvFlat[i * 2] = fx;
    uvFlat[i * 2 + 1] = fy;
    if (fx < uMin) uMin = fx; if (fx > uMax) uMax = fx;
    if (fy < vMin) vMin = fy; if (fy > vMax) vMax = fy;

    const r = Math.hypot(fx, fy);
    const theta = Math.atan2(fx, -fy); // -halfArc .. +halfArc
    const fracArc = (theta / halfArc + 1) * 0.5;
    const cp = collarAtFrac(fracArc);

    if (i < collarVertCount) {
      P0[i * 3] = cp[0]; P0[i * 3 + 1] = cp[1]; P0[i * 3 + 2] = cp[2];
      pin[i] = 1;
      continue;
    }

    // Exact isometric cone displacement from the pinned collar point along azimuth phi,
    // with a gentle deterministic 3-pleat radial bias so the hanging hem settles into one
    // canonical fold basin instead of pitchfork-flipping between crest/trough on sub-mm morph edits.
    const dr = r - r0Flat;
    const phi = (theta / halfArc) * halfArc3D;
    const hemFrac = Math.max(0, Math.min(1, dr / Math.max(1e-6, cloakLen)));
    const pleatBias = Math.cos(3 * phi) * (isLong ? 0.018 : 0.014) * hemFrac * hemFrac;
    const rOut = Math.max(0, dr * sinAlpha + pleatBias);
    let px = cp[0] + Math.sin(phi) * rOut;
    let py = cp[1] - dr * cosAlpha;
    let pz = cp[2] - Math.cos(phi) * rOut;

    // Gentle rearward clearance if any cone point touches the upper back/shoulders
    for (let step = 0; step < 50; step++) {
      if (!field.sample(px, py, pz, sBuf)) break;
      field.sample(px, py, pz, fBuf, field.F);
      const need = Math.max(0.014, fBuf[0] + 0.010);
      if (sBuf[0] >= need) break;
      const push = Math.max(0.0004, need - sBuf[0]);
      px += sBuf[1] * push;
      py += Math.max(0, sBuf[2]) * push * 0.4;
      pz += Math.min(-0.3, sBuf[3]) * push;
    }
    P0[i * 3] = px; P0[i * 3 + 1] = py; P0[i * 3 + 2] = pz;
  }

  const span = Math.max(uMax - uMin, vMax - vMin) || 1;
  for (let i = 0; i < nv; i++) {
    U[i * 2] = 0.02 + ((uvFlat[i * 2] - uMin) / span) * 0.96;
    U[i * 2 + 1] = 0.02 + ((uvFlat[i * 2 + 1] - vMin) / span) * 0.96;
  }

  const cloth = new Cloth(
    { P: P0, tris: T },
    {
      bend: 0.16,
      gap: 0.006,
      friction: 0.48,
      damping: 0.08,
      iters: 4,
      selfRing: 1,
      selfTri: true,
    },
  );
  cloth.pin.set(pin);
  applyFlatRest(cloth, uvFlat, T, nv);
  cloth.setIsoBend(uvFlat, 0.014, 9.8);

  const settleSecs = opts.settleSecs ?? (isLong ? 1.4 : 1.0);
  const frames = Math.round(settleSecs * 60);
  const substeps = 12;

  for (let f = 0; f < frames; f++) {
    const t = f / 60;
    const k = Math.min(1, t / 0.25);
    for (let s = 0; s < substeps; s++) {
      cloth.step(1 / (60 * substeps), {
        gravity: [0, -9.8 * k, (isLong ? -0.06 : -0.04) * k],
        sdf: field,
        floorY: 0.008,
        steps: 1,
        selfHit: t > 0.2 && s === substeps - 1,
      });
    }
    if (f < 8) {
      for (let i = 0; i < cloth.v.length; i++) cloth.v[i] *= 0.25;
    }
  }

  field.exactOut(cloth.x, 0.0075);
  for (let k = 0; k < 3 && field.tipsOut(cloth.x, 0.0085, Math.max(0.044, edgeTarget * 1.5)); k++) {
    field.exactOut(cloth.x, 0.0075);
  }
  const crossings = smoothCrumples(field, cloth.x, T, 0.0075);

  const P = new Float32Array(cloth.x);
  const normals = computeNormals(P, T);
  const strain95 = flatStrain95(P, T, uvFlat, nv, null);
  const insideCount = field.insideCount(P, 0.001);

  let coverage: GarmentCoverageReport | undefined;
  if (opts.runCoverage !== false) {
    coverage = inspectGarmentCoverage({ P: bodyP, T: bodyTris }, { P, T }, 'garment.cloak');
  }

  return {
    name: 'garment.cloak',
    kind: 'cloak',
    positions: P,
    normals,
    uvs: U,
    indices: T,
    panelSide: new Int8Array(nv),
    uvScale: 0.96 / span,
    beltBandY: null,
    stats: {
      verts: nv,
      tris: T.length / 3,
      drapeMs: Math.round(performance.now() - t0),
      strain95: Number(strain95.toFixed(4)),
      insideCount,
      selfCrossings: crossings,
      coverage,
    },
  };
}

// ── Cached multi-layer outfit draping for interactive studio & CLI ───────────

export interface OutfitDrapeRequest {
  tunicStyle: PatternTunicStyle | 'none';
  cloakStyle: PatternCloakStyle | 'none';
  fit: number;
  belted: boolean;
  runCoverage?: boolean;
}

export interface OutfitDrapeBundle {
  garments: DrapedGarmentResult[];
  totalMs: number;
}

const OUTFIT_CACHE_MAX = 16;
const outfitCache = new Map<string, OutfitDrapeBundle>();

function bodySignature(skinPositions: Float32Array): string {
  const n = skinPositions.length;
  let h = 2166136261;
  const step = Math.max(3, Math.floor(n / 64) * 3);
  for (let i = 0; i < n; i += step) {
    const qx = Math.round(skinPositions[i] * 2000);
    const qy = Math.round(skinPositions[i + 1] * 2000);
    const qz = Math.round(skinPositions[i + 2] * 2000);
    h = Math.imul(h ^ qx, 16777619);
    h = Math.imul(h ^ qy, 16777619);
    h = Math.imul(h ^ qz, 16777619);
  }
  return (h >>> 0).toString(16);
}

/**
 * Drape any combination of parametric tunic/robe and layered cloak onto a
 * morphed MPFB body, sharing one BodyField and caching results by body shape
 * and garment parameters so color/pose edits stay instantaneous.
 */
export function drapeOutfitForMorph(
  morph: MorphEvaluation,
  bodyTris: Uint16Array | Uint32Array,
  req: OutfitDrapeRequest,
): OutfitDrapeBundle {
  if (req.tunicStyle === 'none' && req.cloakStyle === 'none') {
    return { garments: [], totalMs: 0 };
  }
  const key = [
    bodySignature(morph.skinPositions),
    req.tunicStyle,
    req.cloakStyle,
    req.fit.toFixed(2),
    req.belted ? '1' : '0',
    req.runCoverage === false ? '0' : '1',
  ].join('|');

  const cached = outfitCache.get(key);
  if (cached) {
    // Refresh LRU order
    outfitCache.delete(key);
    outfitCache.set(key, cached);
    return cached;
  }

  const t0 = performance.now();
  const field = new BodyField(morph.skinPositions, bodyTris, 0.018, 0.14);
  const garments: DrapedGarmentResult[] = [];
  let tunicResult: DrapedGarmentResult | null = null;

  if (req.tunicStyle !== 'none') {
    tunicResult = drapePatternTunic(morph, bodyTris, {
      style: req.tunicStyle,
      fit: req.fit,
      belted: req.belted,
      field,
      runCoverage: req.runCoverage,
    });
    garments.push(tunicResult);
  }

  if (req.cloakStyle === 'short' || req.cloakStyle === 'long') {
    const cloakResult = drapePatternCloak(morph, bodyTris, {
      style: req.cloakStyle,
      field,
      underLayer: tunicResult ? { positions: tunicResult.positions, thickness: 0.007 } : undefined,
      runCoverage: req.runCoverage,
    });
    garments.push(cloakResult);
  }

  const bundle: OutfitDrapeBundle = {
    garments,
    totalMs: Math.round(performance.now() - t0),
  };

  outfitCache.set(key, bundle);
  if (outfitCache.size > OUTFIT_CACHE_MAX) {
    const oldest = outfitCache.keys().next().value;
    if (oldest !== undefined) outfitCache.delete(oldest);
  }
  return bundle;
}

