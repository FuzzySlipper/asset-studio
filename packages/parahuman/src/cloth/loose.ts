/** Spare cloth. A drape can only fold where the cloth is larger than the space it hangs in, so a
 * loose fit cuts each triangle's rest shape longer along the limb and wider around it. */
import { boundaryLoops, neighbours, type Points, type Triangles } from './geometry';

const clamp = (v: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));

export interface Spare {
  /** Rest triangle edges as (along, around) pairs: a.along, a.around, b.along, b.around. */
  edges: Float32Array;
  along: Float32Array;
  around: Float32Array;
}

interface Openings {
  /** Where the garment hangs from. */
  top: number[];
  hems: number[];
  cuffs: number[];
}

/** Read necklines, waistbands, hems and cuffs from the open edges. */
export function findOpenings(points: Points, tris: Triangles, garment: string): Openings {
  const loops = boundaryLoops(points.length / 3, tris).filter((l) => l.length >= 8);
  const y = (v: number) => points[v * 3 + 1];
  let lo = Infinity, hi = -Infinity;
  for (const v of tris) {
    lo = Math.min(lo, y(v));
    hi = Math.max(hi, y(v));
  }
  const box = loops.map((ids) => {
    let a = Infinity, b = -Infinity, x = 0;
    for (const v of ids) {
      a = Math.min(a, y(v));
      b = Math.max(b, y(v));
      x += points[v * 3] / ids.length;
    }
    return { ids, lo: a, hi: b, x, y: (a + b) / 2 };
  });
  const out: Openings = { top: [], hems: [], cuffs: [] };
  const neck = box.reduce<(typeof box)[0] | undefined>((a, b) => (!a || b.hi > a.hi ? b : a), undefined);
  for (const loop of box) {
    if (loop === neck) {
      // An open front joins the neckline to the hem. Only its two ends count.
      const open = loop.hi - loop.lo > 0.45 * (hi - lo);
      for (const v of loop.ids) {
        if (!open || y(v) > loop.hi - 0.05) out.top.push(v);
        else if (y(v) < loop.lo + 0.04) out.hems.push(v);
      }
    } else if (garment !== 'bottom' && Math.abs(loop.x) > 0.12) {
      // An armhole sits next to the shoulder and hangs nothing. A sleeve end is farther out.
      if (Math.hypot(loop.x, hi - loop.y) > 0.27) out.cuffs.push(...loop.ids);
    } else if (loop.y < hi - 0.12) out.hems.push(...loop.ids);
  }
  return out;
}

/** Smoothest field over the cloth that takes the given values where they are fixed. */
export function harmonic(points: Points, tris: Triangles, fixed: Map<number, number>, passes = 600): Float32Array {
  const n = points.length / 3;
  const { start, ids } = neighbours(n, tris);
  const x = new Float64Array(n);
  let mean = 0;
  for (const v of fixed.values()) mean += v / fixed.size;
  x.fill(mean);
  const held = new Uint8Array(n);
  for (const [i, v] of fixed) {
    x[i] = v;
    held[i] = 1;
  }
  // Conjugate gradients, scaled by vertex degree. Fixed vertices stay out of the search.
  const apply = (v: Float64Array, out: Float64Array) => {
    for (let i = 0; i < n; i++) {
      if (held[i]) {
        out[i] = 0;
        continue;
      }
      let s = (start[i + 1] - start[i]) * v[i];
      for (let k = start[i]; k < start[i + 1]; k++) s -= v[ids[k]];
      out[i] = s;
    }
  };
  const r = new Float64Array(n), q = new Float64Array(n), p = new Float64Array(n), z = new Float64Array(n);
  apply(x, r);
  let rz = 0;
  const precondition = () => {
    let s = 0;
    for (let i = 0; i < n; i++) {
      z[i] = held[i] ? 0 : r[i] / Math.max(1, start[i + 1] - start[i]);
      s += r[i] * z[i];
    }
    return s;
  };
  for (let i = 0; i < n; i++) r[i] = -r[i];
  rz = precondition();
  p.set(z);
  const goal = rz * 1e-10;
  for (let k = 0; k < passes && rz > goal && rz > 1e-18; k++) {
    apply(p, q);
    let pq = 0;
    for (let i = 0; i < n; i++) pq += p[i] * q[i];
    if (pq <= 0) break;
    const a = rz / pq;
    for (let i = 0; i < n; i++) {
      x[i] += a * p[i];
      r[i] -= a * q[i];
    }
    const next = precondition();
    const b = next / rz;
    rz = next;
    for (let i = 0; i < n; i++) p[i] = z[i] + b * p[i];
  }
  return Float32Array.from(x);
}

/** 1 on the sleeves, 0 on the body of the garment. */
export function sleeveWeights(points: Points, tris: Triangles, open: Openings): Float32Array {
  if (!open.cuffs.length) return new Float32Array(points.length / 3);
  const fixed = new Map<number, number>();
  for (const v of open.top) fixed.set(v, 0);
  for (const v of open.hems) fixed.set(v, 0);
  for (const v of open.cuffs) fixed.set(v, 1);
  return harmonic(points, tris, fixed).map((v) => {
    const t = clamp((v - 0.12) / 0.12);
    return t * t * (3 - 2 * t);
  });
}

export interface Cut {
  garment: string;
  /** Mesh name, which tells a skirt from trousers. */
  name: string;
  /** Lowest and highest point of the belt. */
  belt: [number, number] | null;
  sleeves: Float32Array;
  /** Worn under a coat, whose sleeves leave no room for more folds. */
  covered: boolean;
  /** Vertices held under armour, which keep their own size. */
  held?: Uint8Array;
}

/** Extra cloth along and around the limb at one point of a garment. */
function allowance({ garment, name, belt, covered }: Cut, y: number, sleeve: number, top: number, bottom: number, fork: number): [number, number] {
  const mix = (a: number, b: number) => a + (b - a) * sleeve;
  // Leave the yoke smooth: cloth cannot gather above the line it hangs from.
  const yoke = clamp((top - 0.1 - y) / 0.08);
  if (garment === 'top') {
    const [length, width] = covered ? [0.04, 0] : [0.22, 0.12];
    return [mix(0.03 * yoke, length), mix(0.12 * yoke, width)];
  }
  if (garment === 'bottom') {
    if (!/skirt|kilt|loincloth/.test(name)) {
      // Trousers are loose in the leg. Spare cloth in the seat has nowhere to go and bunches between the legs.
      const leg = clamp((fork - 0.02 - y) / 0.12);
      return [0.05 * leg, 0.1 * leg];
    }
    return [0, 0.2 * clamp((top - y) / 0.12)];
  }
  if (garment === 'cloak' || garment === 'poncho') return [0, 0.1 * clamp((top - y) / 0.06)];
  // Coats and waistcoats keep their cut to the waist. Tails and sleeves hang free.
  const waist = belt ? belt[1] : top - 0.42;
  const tail = clamp((waist - y) / 0.1) * clamp((waist - bottom - 0.12) / 0.1);
  if (garment === 'coat') return [mix(0, 0.12), mix(0.14 * tail, 0.07)];
  if (garment === 'waistcoat') return [0, 0];
  return [0, 0.1 * tail];
}

/** Measure one garment and decide how much larger to cut each of its triangles. */
export function cutSpare(points: Points, tris: Triangles, cut: Cut, amount: number): Spare {
  const count = points.length / 3, faces = tris.length / 3;
  const open = findOpenings(points, tris, cut.garment);
  const { sleeves } = cut;
  let flow: Float32Array | null = null;
  if (open.top.length && open.hems.length + open.cuffs.length) {
    const fixed = new Map<number, number>();
    for (const v of [...open.hems, ...open.cuffs]) fixed.set(v, 0);
    for (const v of open.top) fixed.set(v, 1);
    flow = harmonic(points, tris, fixed);
  }
  let top = -Infinity, bottom = Infinity;
  for (const v of tris) {
    top = Math.max(top, points[v * 3 + 1]);
    bottom = Math.min(bottom, points[v * 3 + 1]);
  }
  // Trouser legs part at the lowest point of the center seam.
  let fork = top;
  if (cut.garment === 'bottom') for (const v of tris) if (Math.abs(points[v * 3]) < 0.01) fork = Math.min(fork, points[v * 3 + 1]);
  const edges = new Float32Array(faces * 4);
  let along: Float32Array = new Float32Array(faces), around: Float32Array = new Float32Array(faces);
  for (let f = 0; f < faces; f++) {
    const i = tris[f * 3], j = tris[f * 3 + 1], k = tris[f * 3 + 2];
    const a = [0, 1, 2].map((c) => points[j * 3 + c] - points[i * 3 + c]);
    const b = [0, 1, 2].map((c) => points[k * 3 + c] - points[i * 3 + c]);
    const n = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const nl = Math.hypot(n[0], n[1], n[2]) || 1;
    for (let c = 0; c < 3; c++) n[c] /= nl;
    // In-plane slope of the flow field, or straight down when the openings are unclear.
    let t = [0, 0, 0];
    if (flow) {
      const da = flow[j] - flow[i], db = flow[k] - flow[i];
      for (let c = 0; c < 3; c++) {
        const e = (c + 1) % 3, g = (c + 2) % 3;
        t[c] = da * (b[e] * n[g] - b[g] * n[e]) + db * (n[e] * a[g] - n[g] * a[e]);
      }
    }
    if (Math.hypot(t[0], t[1], t[2]) < 1e-9 * nl) t = [-n[1] * n[0], 1 - n[1] * n[1], -n[1] * n[2]];
    if (Math.hypot(t[0], t[1], t[2]) < 1e-9) t = a.slice();
    const tl = Math.hypot(t[0], t[1], t[2]) || 1;
    for (let c = 0; c < 3; c++) t[c] /= tl;
    const s = [n[1] * t[2] - n[2] * t[1], n[2] * t[0] - n[0] * t[2], n[0] * t[1] - n[1] * t[0]];
    const dot = (u: number[], v: number[]) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
    edges.set([dot(t, a), dot(s, a), dot(t, b), dot(s, b)], f * 4);
    const y = (points[i * 3 + 1] + points[j * 3 + 1] + points[k * 3 + 1]) / 3;
    const [u, v] = allowance(cut, y, (sleeves[i] + sleeves[j] + sleeves[k]) / 3, top, bottom, fork);
    const free = cut.held ? 1 - (cut.held[i] + cut.held[j] + cut.held[k]) / 3 : 1;
    along[f] = 1 + amount * u * free;
    around[f] = 1 + amount * v * free;
  }
  // Feather the extra cloth so no edge jumps in size.
  for (let pass = 0; pass < 14; pass++) {
    along = blend(along, tris, count);
    around = blend(around, tris, count);
  }
  return { edges, along, around };
}

function blend(values: Float32Array, tris: Triangles, count: number): Float32Array {
  const sum = new Float32Array(count), n = new Float32Array(count);
  for (let t = 0; t < tris.length; t++) {
    sum[tris[t]] += values[(t / 3) | 0];
    n[tris[t]]++;
  }
  return values.map((_, f) => {
    let s = 0;
    for (let k = 0; k < 3; k++) s += sum[tris[f * 3 + k]] / n[tris[f * 3 + k]] / 3;
    return s;
  });
}

/** A symmetric tube squashes instead of folding. A smooth nudge of a millimetre or two breaks the tie. */
export function nudge(points: Points, normals: Float32Array, pinned: Uint8Array, size = 0.0022): Float32Array {
  let seed = 3;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const gauss = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const waves = Array.from({ length: 6 }, () => [38 * gauss(), 38 * gauss(), 38 * gauss(), 6.28 * random()]);
  const out = Float32Array.from(points);
  for (let i = 0; i < pinned.length; i++) {
    if (pinned[i]) continue;
    let h = 0;
    for (const w of waves) h += Math.sin(points[i * 3] * w[0] + points[i * 3 + 1] * w[1] + points[i * 3 + 2] * w[2] + w[3]) / 6;
    for (let c = 0; c < 3; c++) out[i * 3 + c] += size * h * normals[i * 3 + c];
  }
  return out;
}
