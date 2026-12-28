/**
 * Tailored pieces for an open coat or waistcoat: lapels, collar, turned cuffs, pocket flaps and
 * buttons, each a thin slab of cloth with a rolled fold and pressed edges.
 *
 * They are cut on the garment's flat pattern after it has been draped or settled, and lie on the
 * surface as it hangs, so a fold in the coat carries its lapel along. Every point remembers the
 * spot of cloth under it, which gives it the same skin weights.
 */

import { boundaryVertices, PointGrid } from './geometry';
import type { ContactSurface } from './tailoring';

const PIECE = /^garment\.[a-z]+\.(pieces|facing|buttons|lining|sole|laces|stitching)$/;

/** Collars, lapels, cuffs, flaps, buttons and what is fixed to a boot: laid on a garment, never cloth that hangs by itself. */
export const isTailoredPiece = (name: string): boolean => PIECE.test(name);

export interface PieceCloth {
  positions: ArrayLike<number>;
  /** Texture layout, which is the flat sewing pattern. */
  uv: ArrayLike<number>;
  index: ArrayLike<number>;
}

export interface PieceStyle {
  lapels: 'soft' | 'none' | 'notched' | 'peak' | 'shawl';
  facing: 'self' | 'velvet' | 'accent';
  cuffs: 'plain' | 'turned';
  pockets: 'none' | 'flaps';
  buttons: 'none' | 'horn' | 'brass' | 'covered';
  breast: 'single' | 'double';
  /** The fronts are buttoned up, with one lapped over the other. */
  closed?: boolean;
  /** Thickness of the cloth (m). */
  thickness?: number;
}

export interface PieceBody {
  heightM: number;
  /** What is worn beneath, body included: triangles as nine numbers each. A collar goes round the outside of it. */
  inner?: ArrayLike<number>;
  /** The surface a front edge must stay in front of, as points with normals. */
  over?: ContactSurface;
  /** Pieces already cut for the garment beneath, for this one to pass over. */
  laid?: ContactSurface;
  /** Base of the neck, and heights of the waist and hips, in the pose the garment was cut for. */
  neck: [number, number, number];
  waistY: number;
  hipY: number;
  /** Which side the buttons are sewn on: 1 is the wearer's left. */
  buttonSide: 1 | -1;
}

/** One mesh worth of pieces. `pieces` is the garment's cloth, `facing` a different one. */
export interface PieceMesh {
  part: 'pieces' | 'facing' | 'buttons';
  positions: Float32Array;
  uv: Float32Array;
  index: Uint32Array;
  /** Garment vertices under each point, three each, and their shares. */
  under: Uint32Array;
  shares: Float32Array;
  /** 1 along the pressed outer edge, where a braid would be sewn on. */
  rim: Uint8Array;
}

type V2 = [number, number];
type V3 = [number, number, number];

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
const ease = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const mix = (a: number, b: number, t: number): number => a + (b - a) * t;
const mix2 = (a: V2, b: V2, t: number): V2 => [mix(a[0], b[0], t), mix(a[1], b[1], t)];
const unit2 = (a: V2): V2 => {
  const l = Math.hypot(a[0], a[1]) || 1;
  return [a[0] / l, a[1] / l];
};
const unit3 = (a: V3): V3 => {
  const l = Math.hypot(...a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const span = (n: number): number[] => Array.from({ length: n + 1 }, (_, i) => i / n);

/** A place on the cloth, with what is needed to stand on it. */
interface Spot {
  p: V3;
  n: V3;
  under: V3;
  shares: V3;
}

/** Edge of the garment: where it runs on the flat cloth and in space. */
interface EdgePoint {
  panel: number;
  at: V2;
  p: V3;
  /** Metres from the start of the run. */
  s: number;
}

/** The garment laid flat, in metres, with a way back onto the body. */
class FlatCloth {
  readonly metres: number;
  readonly panel: Int32Array;
  readonly weld: Uint32Array;
  readonly nrm: Float32Array;
  readonly loops: { a: number; b: number; panel: number }[][];
  private readonly cell = 0.02;
  private readonly grid = new Map<string, number[]>();

  private readonly c: PieceCloth & { positions: Float32Array };

  /** `shut`: the two fronts meet, and stay two edges even where they touch. */
  constructor(source: PieceCloth, shut = false) {
    const c = this.c = { ...source, positions: Float32Array.from(source.positions) };
    const { positions: p, uv, index: t } = c;
    const n = p.length / 3, nt = t.length / 3;
    // Panels are sewn along their free edges only. Settling can squeeze other points together, which joins nothing.
    this.weld = Uint32Array.from({ length: n }, (_, i) => i);
    const free = boundaryVertices(n, Uint32Array.from(t));
    const parent = Int32Array.from({ length: n }, (_, i) => i);
    const root = (x: number): number => {
      while (parent[x] !== x) x = parent[x] = parent[parent[x]];
      return x;
    };
    let real = 0, flat = 0;
    for (let f = 0; f < nt; f++) {
      const [i, j, k] = [t[f * 3], t[f * 3 + 1], t[f * 3 + 2]];
      parent[root(i)] = root(j);
      parent[root(j)] = root(k);
      const e = [0, 1, 2].map((d) => p[j * 3 + d] - p[i * 3 + d]), g = [0, 1, 2].map((d) => p[k * 3 + d] - p[i * 3 + d]);
      const x = [e[1] * g[2] - e[2] * g[1], e[2] * g[0] - e[0] * g[2], e[0] * g[1] - e[1] * g[0]];
      real += Math.hypot(...x);
      flat += Math.abs((uv[j * 2] - uv[i * 2]) * (uv[k * 2 + 1] - uv[i * 2 + 1]) - (uv[j * 2 + 1] - uv[i * 2 + 1]) * (uv[k * 2] - uv[i * 2]));
    }
    // Front panels fill the left half of the layout.
    const seen = new Map<string, number[]>(), front = (v: number): boolean => uv[v * 2] < 0.5;
    for (let i = 0; i < n; i++) {
      if (!free[i]) continue;
      const key = `${Math.round(p[i * 3] * 2e4)},${Math.round(p[i * 3 + 1] * 2e4)},${Math.round(p[i * 3 + 2] * 2e4)}`;
      const here = seen.get(key) ?? seen.set(key, []).get(key)!;
      const to = here.find((v) => !shut || !front(v) || !front(i) || root(v) === root(i));
      if (to === undefined) here.push(i);
      else this.weld[i] = to;
    }
    this.metres = Math.sqrt(real / (flat || 1));
    this.nrm = new Float32Array(n * 3);
    this.refresh();
    this.panel = Int32Array.from({ length: n }, (_, i) => root(i));
    for (let f = 0; f < nt; f++) {
      const q = [0, 1, 2].map((k) => this.flat(t[f * 3 + k]));
      const lo = [0, 1].map((d) => Math.floor(Math.min(q[0][d], q[1][d], q[2][d]) / this.cell)), hi = [0, 1].map((d) => Math.floor(Math.max(q[0][d], q[1][d], q[2][d]) / this.cell));
      for (let y = lo[1]; y <= hi[1]; y++) for (let x2 = lo[0]; x2 <= hi[0]; x2++) {
        const key = `${this.panel[t[f * 3]]}:${x2}:${y}`;
        (this.grid.get(key) ?? this.grid.set(key, []).get(key)!).push(f);
      }
    }
    this.loops = this.freeLoops();
  }

  /** Bring the normals up to date after the cloth has been moved. */
  refresh(): void {
    const { positions: p, index: t } = this.c, sum = new Float32Array(this.nrm.length);
    for (let f = 0; f < t.length; f += 3) {
      const [i, j, k] = [t[f], t[f + 1], t[f + 2]];
      const e = [0, 1, 2].map((d) => p[j * 3 + d] - p[i * 3 + d]), g = [0, 1, 2].map((d) => p[k * 3 + d] - p[i * 3 + d]);
      const x = [e[1] * g[2] - e[2] * g[1], e[2] * g[0] - e[0] * g[2], e[0] * g[1] - e[1] * g[0]];
      for (const v of [i, j, k]) for (let d = 0; d < 3; d++) sum[this.weld[v] * 3 + d] += x[d];
    }
    for (let i = 0; i < this.weld.length; i++) this.nrm.set(unit3([sum[this.weld[i] * 3], sum[this.weld[i] * 3 + 1], sum[this.weld[i] * 3 + 2]]), i * 3);
  }

  /** Move points by weight towards the middle of their neighbours, keeping seams closed. */
  soften(weight: Float32Array, rounds: number): void {
    const { positions: p, index: t } = this.c, n = this.weld.length;
    const much = new Float32Array(n), sum = new Float32Array(n * 3), count = new Float32Array(n);
    const gather = (add: (v: number) => void): void => {
      sum.fill(0);
      count.fill(0);
      add(0);
    };
    weight.forEach((w, v) => (much[this.weld[v]] = Math.max(much[this.weld[v]], w)));
    // Seam points that were moved apart meet halfway.
    gather(() => this.weld.forEach((w, v) => {
      for (let d = 0; d < 3; d++) sum[w * 3 + d] += p[v * 3 + d];
      count[w]++;
    }));
    const at = sum.map((x, i) => x / (count[Math.floor(i / 3)] || 1));
    for (let r = 0; r < rounds; r++) {
      gather(() => {
        for (let f = 0; f < t.length; f++) {
          const a = this.weld[t[f]], b = this.weld[t[f % 3 === 2 ? f - 2 : f + 1]];
          for (const [i, j] of [[a, b], [b, a]]) {
            for (let d = 0; d < 3; d++) sum[i * 3 + d] += at[j * 3 + d];
            count[i]++;
          }
        }
      });
      for (let v = 0; v < n; v++) if (much[v] && count[v]) for (let d = 0; d < 3; d++) at[v * 3 + d] = mix(at[v * 3 + d], sum[v * 3 + d] / count[v], 0.5 * much[v]);
    }
    this.weld.forEach((w, v) => {
      for (let d = 0; d < 3; d++) p[v * 3 + d] = at[w * 3 + d];
    });
    this.refresh();
  }

  flat(v: number): V2 {
    return [this.c.uv[v * 2] * this.metres, this.c.uv[v * 2 + 1] * this.metres];
  }

  point(v: number): V3 {
    const { positions: p } = this.c;
    return [p[v * 3], p[v * 3 + 1], p[v * 3 + 2]];
  }

  get positions(): Float32Array {
    return this.c.positions;
  }

  /** Closed runs of free edge, longest first, each edge with its own copy of the texture corners. */
  private freeLoops(): { a: number; b: number; panel: number }[][] {
    const { index: t } = this.c, { weld } = this;
    const edges = new Map<string, { a: number; b: number; uses: number }>();
    for (let f = 0; f < t.length; f += 3) for (let k = 0; k < 3; k++) {
      const a = t[f + k], b = t[f + ((k + 1) % 3)], [u, v] = [weld[a], weld[b]];
      if (u === v) continue;
      const key = u < v ? `${u}:${v}` : `${v}:${u}`, seen = edges.get(key);
      if (seen) seen.uses++;
      else edges.set(key, { a, b, uses: 1 });
    }
    const out = new Map<number, { a: number; b: number }[]>();
    for (const { a, b, uses } of edges.values()) if (uses === 1) (out.get(weld[a]) ?? out.set(weld[a], []).get(weld[a])!).push({ a, b });
    const loops: { a: number; b: number; panel: number }[][] = [];
    for (const start of out.keys()) {
      const loop: { a: number; b: number; panel: number }[] = [];
      for (let at = start; ;) {
        const e = out.get(at)?.pop();
        if (!e) break;
        loop.push({ ...e, panel: this.panel[e.a] });
        at = weld[e.b];
        if (at === start) break;
      }
      if (loop.length > 3) loops.push(loop);
    }
    return loops.sort((x, y) => y.length - x.length);
  }

  /** The cloth at a flat place. Past the edge of the panel the nearest triangle carries on. */
  spot(panel: number, at: V2): Spot {
    const { index: t } = this.c;
    const cx = Math.floor(at[0] / this.cell), cy = Math.floor(at[1] / this.cell);
    let best = -1, near = Infinity, w: V3 = [1, 0, 0];
    for (let ring = 0; ring < 12 && (best < 0 || ring < 2); ring++) {
      for (let y = cy - ring; y <= cy + ring; y++) for (let x = cx - ring; x <= cx + ring; x++) {
        if (Math.max(Math.abs(x - cx), Math.abs(y - cy)) !== ring) continue;
        for (const f of this.grid.get(`${panel}:${x}:${y}`) ?? []) {
          const [a, b, c] = [0, 1, 2].map((k) => this.flat(t[f * 3 + k]));
          const det = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
          if (Math.abs(det) < 1e-12) continue;
          const v = ((at[0] - a[0]) * (c[1] - a[1]) - (at[1] - a[1]) * (c[0] - a[0])) / det;
          const q = ((b[0] - a[0]) * (at[1] - a[1]) - (b[1] - a[1]) * (at[0] - a[0])) / det;
          const u = 1 - v - q;
          const out = Math.max(0, -Math.min(u, v, q)) * Math.sqrt(Math.abs(det));
          if (out < near) {
            near = out;
            best = f;
            w = [u, v, q];
          }
          if (out === 0) return this.stand(f, w);
        }
      }
    }
    return this.stand(Math.max(0, best), w);
  }

  private stand(f: number, w: V3): Spot {
    const under = [0, 1, 2].map((k) => this.c.index[f * 3 + k]) as V3;
    const p: V3 = [0, 0, 0], n: V3 = [0, 0, 0];
    const held = w.map((x) => clamp(x, 0, 1)) as V3, total = held[0] + held[1] + held[2];
    under.forEach((v, k) => {
      const q = this.point(v);
      for (let d = 0; d < 3; d++) {
        p[d] += w[k] * q[d];
        n[d] += (held[k] / total) * this.nrm[v * 3 + d];
      }
    });
    return { p, n: unit3(n), under, shares: held.map((x) => x / total) as V3 };
  }
}

/** Points and triangles of one piece, with its own flat layout in metres. */
class Slab {
  readonly p: V3[] = [];
  readonly flat: V2[] = [];
  readonly spots: Spot[] = [];
  readonly tri: number[] = [];
  readonly rim = new Set<number>();
  /** The lap of a buttoned front, whose rim is the garment's front edge. */
  front = false;

  add(p: V3, flat: V2, spot: Spot): number {
    this.p.push(p);
    this.flat.push(flat);
    this.spots.push(spot);
    return this.p.length - 1;
  }

  /** Join two rows of points. `turn` flips the side that faces out. */
  strip(a: number[], b: number[], turn: boolean): void {
    for (let i = 0; i + 1 < a.length; i++) {
      const q = [a[i], a[i + 1], b[i + 1], b[i]];
      if (turn) q.reverse();
      this.tri.push(q[0], q[1], q[2], q[0], q[2], q[3]);
    }
  }
}

const lifted = (s: Spot, h: number): V3 => [s.p[0] + s.n[0] * h, s.p[1] + s.n[1] * h, s.p[2] + s.n[2] * h];

/** How far the layers beneath reach round the neck, seen from the middle of the chest. */
class Beneath {
  private readonly far: Float32Array;
  private readonly from: V3;
  private static readonly AROUND = 72;
  private static readonly UP = 24;

  constructor(inner: ArrayLike<number>, neck: V3, private readonly k: number) {
    const { AROUND, UP } = Beneath;
    this.from = [neck[0], neck[1] - 0.07 * k, neck[2]];
    const reach = new Float32Array(AROUND * (UP + 1)), limit = 0.27 * k;
    for (let t = 0; t < inner.length; t += 9) {
      const c = [0, 1, 2].map((v) => [0, 1, 2].map((d) => inner[t + v * 3 + d] - this.from[d]) as V3);
      if (c.every((p) => p[1] < 0 || Math.hypot(...p) > limit)) continue;
      const size = Math.max(...[0, 1, 2].map((v) => Math.hypot(...[0, 1, 2].map((d) => c[v][d] - c[(v + 1) % 3][d]))));
      const n = clamp(Math.ceil(size / 0.005), 1, 24);
      for (let i = 0; i <= n; i++) for (let j = 0; i + j <= n; j++) {
        const p = [0, 1, 2].map((d) => c[0][d] + ((c[1][d] - c[0][d]) * i + (c[2][d] - c[0][d]) * j) / n) as V3, r = Math.hypot(...p);
        if (p[1] < 0 || r > limit) continue;
        const { a, u } = this.cell(p), at = (Math.round(u) * AROUND) + (Math.round(a) % AROUND);
        reach[at] = Math.max(reach[at], r);
      }
    }
    const each = (from: Float32Array, how: (near: number[]) => number): Float32Array => from.map((_, i) => {
      const u = Math.floor(i / AROUND), a = i % AROUND, near: number[] = [];
      for (let du = -1; du <= 1; du++) if (u + du >= 0 && u + du <= UP) for (let da = -1; da <= 1; da++) near.push(from[(u + du) * AROUND + ((a + da + AROUND) % AROUND)]);
      return how(near);
    });
    // Widen before smoothing, so that smoothing never cuts a corner off what is beneath.
    this.far = each(each(reach, (n) => Math.max(...n)), (n) => n.reduce((a, b) => a + b, 0) / n.length);
  }

  private cell(p: V3): { a: number; u: number } {
    const { AROUND, UP } = Beneath;
    return { a: ((Math.atan2(p[0], p[2]) / (2 * Math.PI) + 1) % 1) * AROUND, u: clamp(Math.atan2(p[1], Math.hypot(p[0], p[2])) / (Math.PI / 2), 0, 1) * UP };
  }

  /** How far to move a point straight out from the chest to pass over everything beneath by `gap`. */
  short(p: V3, gap: number): number {
    const { AROUND, UP } = Beneath, q = [0, 1, 2].map((d) => p[d] - this.from[d]) as V3;
    if (q[1] <= 0) return 0;
    const { a, u } = this.cell(q), a0 = Math.floor(a), u0 = Math.min(UP - 1, Math.floor(u));
    const at = (x: number, y: number): number => this.far[y * AROUND + (x % AROUND)];
    const far = mix(mix(at(a0, u0), at(a0 + 1, u0), a - a0), mix(at(a0, u0 + 1), at(a0 + 1, u0 + 1), a - a0), u - u0);
    // The top of the neck itself is out of a collar's way.
    return Math.max(0, far + gap - Math.hypot(...q)) * ease(0, 0.03 * this.k, q[1]) * (1 - ease(0.86, 0.95, u / UP));
  }

  out(p: V3, by: number): V3 {
    const q = unit3([0, 1, 2].map((d) => p[d] - this.from[d]) as V3);
    return [p[0] + q[0] * by, p[1] + q[1] * by, p[2] + q[2] * by];
  }
}

/** Even out a grid of points, as stiff cloth does, without letting it sink into what it lies on. */
function press(grid: { p: V3; spot: Spot; least: number; held?: boolean }[][], rounds: number, keep?: (i: number, p: V3) => V3 | null | undefined): void {
  const rows = grid.length, cols = grid[0].length;
  for (let r = 0; r < rounds; r++) {
    const last = grid.map((row) => row.map((c) => c.p));
    for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) {
      const c = grid[i][j];
      if (c.held) continue;
      const near: V3[] = [];
      // Along an outer edge a point only follows its neighbours on that edge, so shapes keep their size.
      const rim = j === 0 || j === cols - 1, cap = i === 0 || i === rows - 1;
      if (!cap) near.push(last[i - 1][j], last[i + 1][j]);
      if (!rim) near.push(last[i][j - 1], last[i][j + 1]);
      if (rim && cap) continue;
      const q: V3 = [0, 0, 0];
      for (const v of near) for (let d = 0; d < 3; d++) q[d] += v[d] / near.length;
      for (let d = 0; d < 3; d++) q[d] = mix(last[i][j][d], q[d], 0.5);
      // High over the edge, the slope of the cloth down there says nothing about which side is out.
      const stood = keep?.(i, q);
      if (stood) {
        c.p = stood;
        continue;
      }
      const h = (q[0] - c.spot.p[0]) * c.spot.n[0] + (q[1] - c.spot.p[1]) * c.spot.n[1] + (q[2] - c.spot.p[2]) * c.spot.n[2];
      if (h < c.least) for (let d = 0; d < 3; d++) q[d] += c.spot.n[d] * (c.least - h);
      c.p = q;
    }
  }
}

/** Walk a run of edge at even steps. */
function resample(run: EdgePoint[], from: number, to: number, steps: number): EdgePoint[] {
  if (to < from) return resample(run, to, from, steps).reverse();
  const out: EdgePoint[] = [];
  let i = 0;
  for (const f of span(steps)) {
    const s = mix(from, to, f);
    while (i + 2 < run.length && run[i + 1].s < s) i++;
    // The two copies of a seam point share a distance. Stay on the panel that goes on from here.
    while (i + 2 < run.length && run[i + 1].s <= run[i].s) i++;
    const a = run[i], b = run[i + 1], t = clamp((s - a.s) / (b.s - a.s || 1), 0, 1);
    out.push({ panel: a.panel, at: mix2(a.at, b.at, t), p: [0, 1, 2].map((d) => mix(a.p[d], b.p[d], t)) as V3, s });
  }
  return out;
}

/** Everything the pieces need to know about the open edge of a coat, one side at a time. */
interface FrontSide {
  /** From the nape over the shoulder and down the front to the hem corner. */
  run: EdgePoint[];
  /** Where the run crosses the shoulder seam, turns into the straight front, and reaches the hem. */
  seam: number;
  turn: number;
  end: number;
  front: number;
  back: number;
  /** 1 when flat x grows into the front panel. */
  into: 1 | -1;
}

function readFronts(cloth: FlatCloth, body: PieceBody): FrontSide[] | null {
  const loop = cloth.loops.find((l) => {
    const ys = l.map((e) => cloth.point(e.a)[1]);
    return Math.max(...ys) > body.neck[1] - 0.09 * body.heightM && Math.max(...ys) - Math.min(...ys) > 0.2 * body.heightM;
  });
  if (!loop) return null;
  let nape = 0, top = -Infinity;
  loop.forEach((e, i) => {
    const [x, y, z] = cloth.point(e.a), score = y - Math.abs(x) - 1.5 * z;
    if (score > top) {
      top = score;
      nape = i;
    }
  });
  const sides: FrontSide[] = [];
  for (const way of [1, -1] as const) {
    const run: EdgePoint[] = [];
    let s = 0;
    for (let k = 0; k < loop.length; k++) {
      const e = loop[(nape + (way > 0 ? k : -1 - k) + 2 * loop.length) % loop.length];
      const [a, b] = way > 0 ? [e.a, e.b] : [e.b, e.a];
      const p = cloth.point(a), q = cloth.point(b);
      run.push({ panel: e.panel, at: cloth.flat(a), p, s });
      s += Math.hypot(cloth.flat(a)[0] - cloth.flat(b)[0], cloth.flat(a)[1] - cloth.flat(b)[1]);
      run.push({ panel: e.panel, at: cloth.flat(b), p: q, s });
    }
    const back = run[0].panel, first = run.findIndex((e) => e.panel !== back);
    if (first < 0) return null;
    const front = run[first].panel;
    let last = first;
    while (last + 1 < run.length && run[last + 1].panel === front) last++;
    // The hem corner is the lowest point nearest the opening, the turn is where the V meets the straight front.
    const part = run.slice(first, last + 1);
    const low = Math.min(...part.map((e) => e.at[1]));
    const corner = part.findIndex((e) => e.at[1] < low + 0.02);
    const c = part[Math.max(1, corner)], a = part[0];
    let turn = 0, far = 0;
    part.slice(0, corner + 1).forEach((e, i) => {
      const off = Math.abs((c.at[0] - a.at[0]) * (e.at[1] - a.at[1]) - (c.at[1] - a.at[1]) * (e.at[0] - a.at[0]));
      if (off > far) {
        far = off;
        turn = i;
      }
    });
    // Into the panel is away from the way the V leans towards the middle of the chest.
    const into = part[turn].at[0] < a.at[0] ? 1 : -1;
    sides.push({ run: run.slice(0, last + 1), seam: a.s, turn: part[turn].s, end: c.s, front, back, into });
  }
  return sides;
}

/** Least-squares fit of a few smooth curves through values, read back at the same places. */
function fitted(values: number[], basis: number[][]): number[] {
  const axes: number[][] = [], out = values.map(() => 0);
  const dot = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * b[i], 0);
  for (const b of basis) {
    const a = b.slice();
    for (const q of axes) {
      const k = dot(a, q);
      a.forEach((_, i) => (a[i] -= k * q[i]));
    }
    const l = Math.sqrt(dot(a, a));
    if (l < 1e-9) continue;
    axes.push(a.map((x) => x / l));
  }
  for (const q of axes) {
    const k = dot(values, q);
    q.forEach((x, i) => (out[i] += k * x));
  }
  return out;
}

/**
 * The line a stiff collar takes round the neck: one curve, the same on both sides, through an edge
 * that may zigzag. `t` runs from -1 through the nape at 0 to 1. The two ends stay where they are.
 */
function neckLine(edge: V3[], t: number[], rise: number): V3[] {
  const even = [0, 2, 4].map((n) => t.map((x) => x ** n)), odd = [1, 3, 5].map((n) => t.map((x) => x ** n));
  const middle = edge.reduce((a, p) => a + p[0], 0) / edge.length;
  const line = [0, 1, 2].map((d) => fitted(edge.map((p) => p[d] - (d ? 0 : middle)), d ? even : odd));
  const ends = [0, edge.length - 1].map((i) => [0, 1, 2].map((d) => edge[i][d] - line[d][i] - (d ? 0 : middle)));
  return t.map((x, i) => [0, 1, 2].map((d) => {
    const pull = ends[x < 0 ? 0 : 1][d] * ease(0.55, 1, Math.abs(x));
    return line[d][i] + pull + (d === 1 ? rise * (1 - ease(0.1, 0.6, Math.abs(x))) : d ? 0 : middle);
  }) as V3);
}

/** Press the cloth along an edge onto a smoother line, so it does not crumple out from under what covers it. */
function settleUnder(cloth: FlatCloth, edge: EdgePoint[], line: V3[], reach: number, beneath: Beneath | null): (depth: number, width: number) => void {
  const { positions: p } = cloth, panels = new Set(edge.map((e) => e.panel));
  const loose = new Float32Array(cloth.panel.length), away = new Float32Array(cloth.panel.length), ends = new Float32Array(cloth.panel.length);
  for (let v = 0; v < cloth.panel.length; v++) {
    if (!panels.has(cloth.panel[v])) continue;
    const at = cloth.flat(v);
    let best = -1, near = reach;
    edge.forEach((e, i) => {
      const d = e.panel === cloth.panel[v] ? Math.hypot(at[0] - e.at[0], at[1] - e.at[1]) : Infinity;
      if (d < near) {
        near = d;
        best = i;
      }
    });
    if (best < 0) continue;
    const much = 1 - ease(0, reach, near), { p: from } = edge[best];
    for (let d = 0; d < 3; d++) p[v * 3 + d] += much * (line[best][d] - from[d]);
    loose[v] = much;
    away[v] = near;
    ends[v] = ease(0, 0.05, Math.min(Math.hypot(...[0, 1, 2].map((d) => line[best][d] - line[0][d])), Math.hypot(...[0, 1, 2].map((d) => line[best][d] - line[line.length - 1][d]))));
  }
  // The edge itself stays on the line.
  cloth.soften(loose.map((m, v) => m * ease(0.001, 0.006, away[v])), 12);
  if (beneath) {
    for (let v = 0; v < loose.length; v++) if (loose[v]) {
      const q = cloth.point(v);
      p.set(beneath.out(q, beneath.short(q, 0.004) * Math.min(1, loose[v] * 3)), v * 3);
    }
    cloth.soften(loose, 0);
  }
  // Once the collar lies on top, the cloth under it can be tucked in out of its way, though not where it ends.
  return (depth, width) => {
    const n = cloth.nrm.slice();
    for (let v = 0; v < loose.length; v++) if (loose[v]) {
      const by = depth * (1 - ease(0.55 * width, 0.95 * width, away[v])) * ends[v];
      for (let d = 0; d < 3; d++) p[v * 3 + d] -= n[v * 3 + d] * by;
    }
  };
}

/** Keep the cloth near an edge in front of what is worn beneath it. */
function clear(cloth: FlatCloth, edge: EdgePoint[], over: ContactSurface, grid: PointGrid, reach: number): void {
  const { positions: p } = cloth, near = new PointGrid(Float32Array.from(edge.flatMap((e) => cloth.spot(e.panel, e.at).p)));
  const need = new Float32Array(cloth.panel.length), panels = new Set(edge.map((e) => e.panel));
  const push = (v: number, gap: number, much: number): number => {
    const [hit] = grid.closest(p[v * 3], p[v * 3 + 1], p[v * 3 + 2], 0.04);
    if (!hit) return 0;
    let g = 0;
    for (let d = 0; d < 3; d++) g += (p[v * 3 + d] - over.points[hit.id * 3 + d]) * over.normals[hit.id * 3 + d];
    const by = Math.max(0, gap - g) * much;
    for (let d = 0; d < 3; d++) p[v * 3 + d] += over.normals[hit.id * 3 + d] * by;
    return by;
  };
  for (let v = 0; v < need.length; v++) if (panels.has(cloth.panel[v])) {
    const [hit] = near.closest(p[v * 3], p[v * 3 + 1], p[v * 3 + 2], reach);
    if (hit) need[v] = 1 - ease(0.4 * reach, reach, hit.distance);
  }
  // Even the lift out between passes, or it would follow every crease beneath.
  for (let pass = 0; pass < 3; pass++) {
    for (let v = 0; v < need.length; v++) if (need[v]) push(v, 0.007, need[v]);
    cloth.soften(need, pass < 2 ? 3 : 0);
  }
}

/** Let the cloth out over pieces already lying on what is worn beneath, which it never met while it settled. */
function passOver(cloth: FlatCloth, laid: ContactSurface, clearance: number): void {
  const { positions: p } = cloth, grid = new PointGrid(laid.points), n = cloth.panel.length, REACH = 0.03;
  for (let pass = 0; pass < 3; pass++) {
    const moved = new Float32Array(n);
    for (let v = 0; v < n; v++) {
      const hit = grid.closest(p[v * 3], p[v * 3 + 1], p[v * 3 + 2], REACH, 6).find(({ id }) => {
        let facing = 0;
        for (let d = 0; d < 3; d++) facing += laid.normals[id * 3 + d] * cloth.nrm[v * 3 + d];
        return facing > 0.3;
      });
      if (!hit) continue;
      let gap = 0;
      for (let d = 0; d < 3; d++) gap += (p[v * 3 + d] - laid.points[hit.id * 3 + d]) * laid.normals[hit.id * 3 + d];
      const by = Math.max(0, clearance - gap) * (1 - ease(0.6 * REACH, REACH, hit.distance));
      for (let d = 0; d < 3; d++) p[v * 3 + d] += laid.normals[hit.id * 3 + d] * by;
      if (by > 0) moved[v] = 0.5;
    }
    cloth.soften(moved, pass < 2 ? 2 : 0);
  }
}

/** Read where an edge now runs, after the cloth has moved. */
function reseat(cloth: FlatCloth, edge: EdgePoint[]): void {
  for (const e of edge) e.p = cloth.spot(e.panel, e.at).p;
}

/** Smooth a line of points or directions along its length. The ends stay put. */
function even(line: V3[], rounds: number): V3[] {
  for (let r = 0; r < rounds; r++) line = line.map((p, i) => (i && i < line.length - 1 ? [0, 1, 2].map((d) => 0.5 * p[d] + 0.25 * (line[i - 1][d] + line[i + 1][d])) as V3 : p));
  return line;
}

const SKIRT = 0.0004;
/** How high the lap of a buttoned front lies, and how far it reaches over. */
const LAP = 0.0034;
const lap = (style: PieceStyle): number => (style.breast === 'double' ? 0.058 : 0.017);

/**
 * A strip of cloth laid from an edge onto the panel: `rows` run along the edge, and each row is a
 * list of flat places from the edge outwards, with how high the cloth stands there.
 */
interface Row {
  panel: number;
  at: V2[];
  height: number[];
  /** Position along the strip, for its own flat layout. */
  s: number;
  /** Points before the first flat place: the fold round the edge, or a standing collar. */
  lead: { p: V3; flat: number }[];
  /** How far the cloth keeps to its lead before it lies down, 0..1 of the row. */
  fall?: number;
  /** Holds a point outside the stand that the row folds over. Nothing below the foot of the stand. */
  keep?: (p: V3) => V3 | null;
}

function layStrip(cloth: FlatCloth, rows: Row[], out: V2[][] | null, o: { rounds: number; capStart?: boolean; capEnd?: boolean }): Slab {
  const slab = new Slab();
  const lead = rows[0].lead.length;
  const under = rows.map((row) => row.at.map((at) => cloth.spot(row.panel, at)));
  // The piece bridges small creases, so stand it on an evened-out normal.
  for (let r = 0; r < 4; r++) {
    const last = under.map((row) => row.map((c) => c.n));
    under.forEach((row, i) => row.forEach((c, j) => {
      const n: V3 = [0, 0, 0];
      for (const [di, dj] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const q = last[clamp(i + di, 0, last.length - 1)][clamp(j + dj, 0, row.length - 1)];
        for (let d = 0; d < 3; d++) n[d] += q[d];
      }
      c.n = unit3(n);
    }));
  }
  const grid = rows.map((row, i) => {
    const cells: { p: V3; spot: Spot; least: number; held?: boolean }[] = [];
    const spots = under[i];
    for (const l of row.lead) cells.push({ p: l.p, spot: spots[0], least: -1, held: true });
    const from = row.lead[row.lead.length - 1]?.p;
    spots.forEach((spot, j) => {
      const f = j / (spots.length - 1), p = lifted(spot, row.height[j]);
      const down = row.fall && from ? ease(0, row.fall, f) : 1;
      cells.push({ p: from ? [0, 1, 2].map((d) => mix(from[d], p[d], down)) as V3 : p, spot, least: down >= 1 ? row.height[j] * 0.6 : 0.001 });
    });
    return cells;
  });
  press(grid, o.rounds, (i, p) => rows[i].keep?.(p));
  // Triangles face away from the cloth, whichever way round the rows were laid.
  let facing = 0;
  for (let i = 0; i + 1 < grid.length; i++) for (let j = grid[0].length - 3; j + 1 < grid[0].length; j++) {
    const [a, b, c] = [grid[i][j], grid[i][j + 1].p, grid[i + 1][j + 1].p];
    const e = [0, 1, 2].map((d) => b[d] - a.p[d]), g = [0, 1, 2].map((d) => c[d] - a.p[d]);
    facing += (e[1] * g[2] - e[2] * g[1]) * a.spot.n[0] + (e[2] * g[0] - e[0] * g[2]) * a.spot.n[1] + (e[0] * g[1] - e[1] * g[0]) * a.spot.n[2];
  }
  const turn = facing < 0;
  const flat = rows.map((row, i) => {
    let d = 0;
    return grid[i].map((c, j) => {
      if (j) d += Math.hypot(c.p[0] - grid[i][j - 1].p[0], c.p[1] - grid[i][j - 1].p[1], c.p[2] - grid[i][j - 1].p[2]);
      if (out) return j < lead ? [out[i][0][0], out[i][0][1]] as V2 : out[i][j - lead];
      return [row.s, -d] as V2;
    });
  });
  if (out) {
    // The lead of a lapel sits just outside its fold line on the flat cloth.
    flat.forEach((row, i) => {
      const a = row[lead], b = row[row.length - 1], w = unit2([a[0] - b[0], a[1] - b[1]]);
      for (let j = 0; j < lead; j++) row[j] = [a[0] + w[0] * rows[i].lead[j].flat, a[1] + w[1] * rows[i].lead[j].flat];
    });
  }
  const ids = grid.map((row, i) => row.map((c, j) => slab.add(c.p, flat[i][j], c.spot)));
  for (let i = 0; i + 1 < ids.length; i++) slab.strip(ids[i], ids[i + 1], turn);
  // Pressed edges: a short wall from the rim down to the cloth, so the piece has thickness.
  const wall = (line: number[], inner: number[], flip: boolean): void => {
    const foot = line.map((v, k) => {
      const spot = slab.spots[v], a = slab.flat[v], b = slab.flat[inner[k]], w = unit2([a[0] - b[0], a[1] - b[1]]);
      return slab.add(lifted(spot, SKIRT), [a[0] + w[0] * 0.003, a[1] + w[1] * 0.003], spot);
    });
    foot.forEach((v) => slab.rim.add(v));
    slab.strip(line, foot, flip);
  };
  const column = (j: number): number[] => ids.map((row) => row[j]);
  const last = ids[0].length - 1;
  wall(column(last), column(last - 1), !turn);
  if (o.capStart) wall(ids[0].slice(lead), ids[1].slice(lead), !turn);
  if (o.capEnd) wall(ids[ids.length - 1].slice(lead), ids[ids.length - 2].slice(lead), turn);
  return slab;
}

/** Distances across a strip with a narrow last step, which keeps the pressed edge crisp. */
const across = (steps: number, width: number): number[] => {
  const rim = Math.min(0.3, 0.003 / Math.max(width, 1e-4));
  return [...span(steps - 1).map((f) => f * (1 - rim)), 1];
};

const polyline = (points: V2[], f: number): V2 => {
  const l = points.slice(1).map((p, i) => Math.hypot(p[0] - points[i][0], p[1] - points[i][1]));
  let d = f * l.reduce((a, b) => a + b, 0);
  for (let i = 0; i < l.length; i++) {
    if (d <= l[i] || i === l.length - 1) return mix2(points[i], points[i + 1], l[i] ? d / l[i] : 0);
    d -= l[i];
  }
  return points[points.length - 1];
};

/** The fold round a free edge: a little way inside, the nose of the roll, and its crest. */
function roll(cloth: FlatCloth, e: EdgePoint, inward: V2, size: number): { p: V3; flat: number }[] {
  const at = cloth.spot(e.panel, e.at), next = cloth.spot(e.panel, [e.at[0] + inward[0] * 0.008, e.at[1] + inward[1] * 0.008]);
  const out = unit3([e.p[0] - next.p[0], e.p[1] - next.p[1], e.p[2] - next.p[2]]);
  const step = (o: number, n: number): V3 => [0, 1, 2].map((d) => e.p[d] + out[d] * o * size + at.n[d] * n * size) as V3;
  return [
    { p: step(-1.6, -0.45), flat: 0.0075 },
    { p: step(0.35, -0.25), flat: 0.005 },
    { p: step(0.75, 0.45), flat: 0.0025 },
  ];
}

/**
 * Cut and lay all the pieces a style asks for. An open front edge is needed; without one there are
 * none. `cloth` is the garment itself, pressed flat where the collar covers it.
 */
export function cutPieces(input: PieceCloth, style: PieceStyle, body: PieceBody, coat: boolean): { pieces: PieceMesh[]; cloth: Float32Array } {
  const cloth = new FlatCloth(input, style.closed);
  if (body.laid) passOver(cloth, body.laid, 0.004);
  const fronts = readFronts(cloth, body);
  if (!fronts) return { pieces: [], cloth: cloth.positions };
  const k = body.heightM / 1.75;
  const own: Slab[] = [], facing: Slab[] = [], buttons: Slab[] = [];
  const faced = style.facing === 'accent' ? facing : own;
  const collarTo = style.facing === 'self' ? own : facing;
  const wide = (coat ? 0.092 : 0.052) * k * (style.breast === 'double' ? 1.16 : 1);
  const fallWidth = (coat ? 0.056 : 0.034) * k, stand = (coat ? 0.026 : 0.012) * k;
  const cut = style.lapels === 'notched' || style.lapels === 'peak' || style.lapels === 'shawl';
  const shawl = style.lapels === 'shawl';
  // Collars, lapels, cuffs and flaps of thick cloth are thicker too.
  const bulk = 1 + 80 * (style.thickness ?? 0);

  const plan = fronts.map((f) => {
    const run = f.run, line = resample(run, f.seam + 1e-6, f.turn, 1);
    const [top, turn] = [line[0].at, line[1].at];
    const up = unit2([top[0] - turn[0], top[1] - turn[1]]);
    const w: V2 = f.into > 0 ? [up[1], -up[0]] : [-up[1], up[0]];
    if (w[0] * f.into < 0) w.forEach((x, d) => (w[d] = -x));
    // Break point, gorge, and the corners of the notch, on the flat cloth.
    const long = f.turn - f.seam, gorge = Math.min(0.095 * k, long * 0.32);
    const G: V2 = [top[0] - up[0] * gorge, top[1] - up[1] * gorge];
    const go = (a: V2, along: number, out: number): V2 => [a[0] + w[0] * out + up[0] * along, a[1] + w[1] * out + up[1] * along];
    const K = go(G, 0, wide * 0.52);
    const X = style.lapels === 'peak' ? go(K, 0.034 * k, wide * 0.56) : go(K, -0.004 * k, wide * 0.48);
    const C = style.lapels === 'peak' ? go(K, 0.03 * k, 0.013 * k) : go(K, 0.024 * k, 0.03 * k);
    return { f, top, turn, up, w, G, K, X, C, gorge, long, go };
  });

  // Which side of the body a front is on, told from the other front: settled cloth can swing past the middle.
  const middle = plan.map(({ f }) => f.run.reduce((sum, e) => sum + e.p[0], 0) / f.run.length);
  const sideOf = (f: FrontSide): 1 | -1 => (middle[plan.findIndex((p) => p.f === f)] * 2 > middle[0] + middle[1] ? 1 : -1);

  // Buttoned fronts run as far as the last button. Below that they part.
  const shut = style.closed ? plan.map(({ f }) => f.turn + 0.8 * (f.end - f.turn)) : [];
  const meet = (): void => {
    // Stations closer than the softening below reaches, so that it leaves the edge itself alone.
    const steps = 300, runs = plan.map(({ f }, i) => resample(f.run, f.turn - 0.05, shut[i] + 0.03, steps));
    const lines = runs.map((run, i) => run.map((e, j) => {
      const s = (e.s - plan[i].f.turn) / (shut[i] - plan[i].f.turn), over = 0.03 / (shut[i] - plan[i].f.turn);
      const much = ease(-1.6 * over, -0.6 * over, s) * (1 - ease(1, 1 + over, s)), other = runs[1 - i][j].p;
      const apart = [0, 1, 2].map((d) => e.p[d] - other[d]) as V3, l = Math.hypot(...apart) || 1;
      return [0, 1, 2].map((d) => mix(e.p[d], (e.p[d] + other[d]) / 2 + (apart[d] / l) * 0.0012, much)) as V3;
    }));
    runs.forEach((run, i) => settleUnder(cloth, run, even(lines[i], 4), 0.05 * k, null));
    for (const { f } of plan) reseat(cloth, f.run);
  };

  if (cut) {
    // Lapels are stiffened too, so the coat rolls open along a clean line.
    const grid = body.over && new PointGrid(body.over.points);
    for (const { f, gorge } of plan) {
      const from = f.seam + gorge * 0.4, to = style.closed ? f.turn : f.end, run = resample(f.run, from, to, Math.round((to - from) / 0.009));
      settleUnder(cloth, run, even(run.map((e) => e.p), 60), 0.035 * k, null);
      if (grid) clear(cloth, run, body.over!, grid, 0.05 * k);
      reseat(cloth, f.run);
    }
    const last = plan.map(({ f, gorge, long }) => (shawl ? f.seam + long : f.seam + gorge));
    const stations = plan.flatMap(({ f }, which) => {
      const back = Math.round(f.seam / 0.009), ahead = Math.round((last[which] - f.seam) / 0.009);
      const half = [...resample(f.run, 0, f.seam - 1e-6, back), ...resample(f.run, f.seam + 1e-6, last[which], ahead).slice(1)].map((e) => ({ e, which }));
      return which ? half : half.slice(1).reverse();
    });
    // A collar is stiff. It follows the line of the neck, not every wobble of the coat's edge.
    const way = stations.map(({ e, which }) => {
      const f = plan[which].f, half = e.panel === f.front ? 0.5 + (0.5 * (e.s - f.seam)) / (last[which] - f.seam) : (0.5 * e.s) / f.seam;
      return which ? half : -half;
    });
    const beneath = body.inner ? new Beneath(body.inner, body.neck, k) : null;
    let seat = neckLine(stations.map(({ e }) => e.p), way, 0);
    if (beneath) for (let pass = 0; pass < 3; pass++) {
      seat = neckLine(seat.map((p, i) => beneath.out(p, beneath.short(p, 0.005) * (1 - ease(0.7, 1, Math.abs(way[i]))))), way, 0);
    }
    const tuck = settleUnder(cloth, stations.map(({ e }) => e), seat, fallWidth * 1.6, beneath);
    // A shawl follows the whole front, and a line that smooth would cut across the chest.
    if (grid && shawl) plan.forEach(({ f, gorge }, i) => clear(cloth, resample(f.run, f.seam + gorge * 0.4, last[i], Math.round((last[i] - f.seam) / 0.009)), body.over!, grid, fallWidth * 1.8));
    for (const run of [stations.map(({ e }) => e), ...plan.map(({ f }) => f.run)]) reseat(cloth, run);
    if (!shawl) for (const { f, up, w, turn, G, K, X, gorge } of plan) {
      const steps = 44, edge = resample(f.run, f.turn, f.seam + gorge, steps);
      const reach = (X[0] - turn[0]) * up[0] + (X[1] - turn[1]) * up[1], width = (X[0] - turn[0]) * w[0] + (X[1] - turn[1]) * w[1];
      const rows: Row[] = [], out: V2[][] = [];
      edge.forEach((e, i) => {
        const t = i / steps;
        const outer: V2 = [turn[0] + up[0] * reach * t + w[0] * width * (1 - (1 - t) ** 1.75), turn[1] + up[1] * reach * t + w[1] * width * (1 - (1 - t) ** 1.75)];
        const here = Math.hypot(outer[0] - e.at[0], outer[1] - e.at[1]);
        const at = across(12, here).map((d) => {
          const q = mix2(e.at, outer, d), a = polyline([G, K, X], d), b = mix2(G, X, d), pull = ease(0.72, 1, t);
          return [q[0] + (a[0] - b[0]) * pull, q[1] + (a[1] - b[1]) * pull] as V2;
        });
        const size = 0.0042 * k * bulk * clamp(here / 0.02, 0.15, 1);
        rows.push({ panel: e.panel, at, s: e.s, lead: roll(cloth, e, w, size), height: across(12, here).map((d) => size * (1.25 * Math.exp(-(d * here) / 0.012) + 0.62)) });
        out.push(at);
      });
      faced.push(layStrip(cloth, rows, out, { rounds: 10, capEnd: true }));
    }

    // The collar: one strip from gorge to gorge round the back of the neck, standing up and falling over.
    const ways = stations.map(({ e, which }) => {
      const { f, w } = plan[which], infront = e.panel === f.front;
      // Down the spine at the nape, along the shoulder seam where the panels meet, square to the roll line in front.
      const t = infront ? (e.s - f.seam) / (last[which] - f.seam) : e.s / f.seam;
      const seamward: V2 = infront ? [f.into, 0] : [Math.sign(resample(f.run, 0, f.seam - 1e-6, 1)[1].at[0] - f.run[0].at[0]) || 1, 0];
      const dir = infront ? unit2(mix2(seamward, w, ease(0, shawl ? 0.25 : 0.8, t))) : unit2(mix2([0, -1], seamward, ease(0.15, 1, t)));
      return { infront, t, dir };
    });
    const leaving = even(stations.map(({ e }, i) => {
      const [a, b] = [0.004, 0.03].map((d) => cloth.spot(e.panel, [e.at[0] + ways[i].dir[0] * d, e.at[1] + ways[i].dir[1] * d]).p);
      return unit3([b[0] - a[0], b[1] - a[1], b[2] - a[2]]);
    }), 14).map(unit3);
    const rows = stations.map(({ e, which }, i): Row => {
      const { w, G, K, C, long, gorge, f } = plan[which], { infront, t, dir } = ways[i];
      let width = fallWidth;
      const lift = stand * (infront ? 0.6 * (1 - ease(0, shawl ? 0.35 : 0.95, t)) : 1.35 - 0.75 * ease(0, 1, t));
      if (shawl && infront) {
        const down = 1 - (e.s - f.seam) / long;
        width = mix(fallWidth, wide * 0.92, ease(0, 0.3, t)) * (1 - (1 - clamp(down / 0.72, 0, 1)) ** 2.1);
      }
      const steps = across(13, width);
      const at = steps.map((d): V2 => {
        const q: V2 = [e.at[0] + dir[0] * width * d, e.at[1] + dir[1] * width * d];
        if (shawl || !infront) return q;
        const a = polyline([G, K, C], d), b: V2 = [G[0] + w[0] * width * d, G[1] + w[1] * width * d], pull = ease(1 - (0.045 * k) / gorge, 1, t);
        return [q[0] + (a[0] - b[0]) * pull, q[1] + (a[1] - b[1]) * pull];
      });
      const size = 0.0042 * k * bulk * (shawl ? clamp(width / 0.02, 0.15, 1) : 1);
      const fold = roll(cloth, e, dir, size), away = leaving[i];
      if (lift > 0.002) {
        // The stand rises from the neck seam, leaning in towards the neck.
        const rise = unit3([-away[0] * 0.4, 1, -away[2] * 0.4]);
        const high = (h: number, o: number): V3 => [0, 1, 2].map((d) => seat[i][d] + rise[d] * h + away[d] * o) as V3;
        const full = [high(-0.004, 0), high(lift * 0.62, -0.001), high(lift, 0.0035)], much = ease(0.002, 0.01, lift);
        if (beneath) full.forEach((p, j) => (full[j] = beneath.out(p, beneath.short(p, 0.004 + 0.001 * j))));
        full.forEach((p, j) => (fold[j] = { p: [0, 1, 2].map((d) => mix(fold[j].p[d], p[d], much)) as V3, flat: 0 }));
      }
      return { panel: e.panel, at, s: which ? e.s : -e.s, lead: fold, fall: lift > 0.002 ? clamp((1.1 * lift) / width, 0.05, 0.62) : 0.12, height: steps.map((d) => size * (0.9 + 0.25 * d) + (infront && !shawl ? 0.0012 : 0)) };
    });
    // The fold runs smoothly round the neck too.
    rows[0].lead.forEach((_, j) => even(rows.map((r) => r.lead[j].p), 8).forEach((p, i) => (rows[i].lead[j].p = p)));
    collarTo.push(layStrip(cloth, rows, null, { rounds: 24, capStart: !shawl, capEnd: !shawl }));
    tuck(0.005 * k, fallWidth);
    if (body.laid) passOver(cloth, body.laid, 0.001);
  }

  if (style.closed) {
    meet();
    // One front laps over the other: the strip starts on its own front and lies on the one with the buttons.
    const below = plan.find(({ f }) => sideOf(f) === body.buttonSide) ?? plan[0], above = below === plan[0] ? plan[1] : plan[0];
    const start = 0.016, [length, wide] = [shut[plan.indexOf(below)] - below.f.turn + start, lap(style) * k], steps = Math.round(length / 0.009);
    const own2 = resample(above.f.run, above.f.turn - start, above.f.turn - start + length, steps);
    const rows = resample(below.f.run, below.f.turn - start, below.f.turn - start + length, steps).map((e, i): Row => {
      const s = (i / steps) * length, from = own2[i], inner = cloth.spot(from.panel, [from.at[0] + above.f.into * 0.006, from.at[1]]);
      // Its edge carries on down along the V, and rounds off at the last button.
      const slope = Math.min(0.035, wide * 2) * (1 - ease(0, 0.09, s)), width = wide * Math.sqrt(Math.max(0.02, 1 - Math.max(0, 1 - (length - s) / (0.8 * wide)) ** 2));
      const downs = across(6, width);
      return {
        panel: e.panel, s, at: downs.map((d): V2 => [e.at[0] + below.f.into * width * d, e.at[1] - slope * d]),
        lead: [{ p: lifted(inner, 0.0004), flat: 0 }, { p: lifted(cloth.spot(from.panel, from.at), 0.0016), flat: 0 }], height: downs.map(() => LAP * k * bulk),
      };
    });
    const strip = layStrip(cloth, rows, null, { rounds: 6, capStart: true, capEnd: true });
    strip.front = true;
    own.push(strip);
  }

  // Turned cuffs: a band folded back over each sleeve end.
  const sleeves = coat ? cloth.loops.filter((l) => {
    const p = l.map((e) => cloth.point(e.a)), x = p.reduce((a, q) => a + q[0], 0) / p.length;
    return !l.some((e) => e.panel === fronts[0].front || e.panel === fronts[1].front) && Math.abs(x) > 0.1 * body.heightM;
  }) : [];
  const cuffWidth = 0.078 * k;
  const cuffSeams: { e: EdgePoint; dir: V2 }[] = [];
  for (const loop of sleeves) {
    const run: EdgePoint[] = [];
    let s = 0;
    for (const { a, b, panel } of loop) {
      const [p, q] = [cloth.flat(a), cloth.flat(b)];
      run.push({ panel, at: p, p: cloth.point(a), s });
      s += Math.hypot(p[0] - q[0], p[1] - q[1]);
      run.push({ panel, at: q, p: cloth.point(b), s });
    }
    const middle = (panel: number): V2 => {
      const sum: V2 = [0, 0];
      let n = 0;
      for (let v = 0; v < cloth.panel.length; v++) if (cloth.panel[v] === panel) {
        const q = cloth.flat(v);
        sum[0] += q[0];
        sum[1] += q[1];
        n++;
      }
      return [sum[0] / n, sum[1] / n];
    };
    const ways = new Map<number, V2>();
    for (const e of run) if (!ways.has(e.panel)) ways.set(e.panel, [Math.sign(middle(e.panel)[0] - e.at[0]), 0]);
    const seams = run.filter((e, i) => i && e.panel !== run[i - 1].panel);
    const low = (seams.length ? seams : [run[0]]).reduce((a, b) => (b.p[2] - b.p[1] < a.p[2] - a.p[1] ? b : a));
    cuffSeams.push({ e: low, dir: ways.get(low.panel)! });
    if (style.cuffs !== 'turned') continue;
    const around = Math.max(24, Math.round(s / 0.009));
    const stations = resample(run, 0, s, around);
    const rows = stations.map((e): Row => {
      const dir = ways.get(e.panel)!, size = 0.0045 * k * bulk;
      const steps = across(9, cuffWidth);
      return { panel: e.panel, at: steps.map((d): V2 => [e.at[0] + dir[0] * cuffWidth * d, e.at[1]]), s: e.s, lead: roll(cloth, e, dir, size), height: steps.map((d) => size * (0.9 + 0.7 * d)) };
    });
    // Close the ring: first and last station are the same place.
    const ring = layStrip(cloth, rows, null, { rounds: 6 });
    faced.push(ring);
  }

  // Pocket flaps lie on the hips with rounded lower corners.
  if (style.pockets === 'flaps') for (const { f } of plan) {
    const place = f.run.filter((e) => e.panel === f.front && e.s >= f.turn && e.s <= f.end);
    const level = body.waistY - (coat ? 0.075 : 0.03) * k;
    const e = place.reduce((a, b) => (Math.abs(b.p[1] - level) < Math.abs(a.p[1] - level) ? b : a), place[0]);
    if (!e) continue;
    const w = (coat ? 0.15 : 0.1) * k, h = (coat ? 0.06 : 0.032) * k, round = h * 0.42, x0 = (coat ? 0.085 : 0.05) * k * (style.breast === 'double' && style.buttons !== 'none' ? 1.35 : 1);
    const cols = [0, 0.003 / w, ...span(16).slice(1, -1), 1 - 0.003 / w, 1];
    const rows = cols.map((c): Row => {
      const downs = across(8, h);
      const side = Math.min(c, 1 - c) * w;
      const cutoff = side < round ? round - Math.sqrt(Math.max(0, round ** 2 - (round - side) ** 2)) : 0;
      const at = downs.map((d): V2 => [e.at[0] + f.into * (x0 + c * w), e.at[1] - (h - cutoff) * d - 0.06 * c * w]);
      return { panel: f.front, at, s: c * w, lead: [], height: downs.map((d) => bulk * (0.0026 + 0.0022 * d + (d < 0.1 ? 0.0012 : 0))) };
    });
    const flap = layStrip(cloth, rows, rows.map((r) => r.at), { rounds: 6, capStart: true, capEnd: true });
    own.push(flap);
  }

  if (style.buttons !== 'none') {
    const r = (coat ? 0.0115 : 0.0078) * k;
    const sew = (panel: number, at: V2, rise: number, size = r): void => {
      buttons.push(button(cloth.spot(panel, at), rise, size, style.buttons === 'covered'));
    };
    for (const { f, turn } of plan) {
      const last = style.closed ? shut[plan.findIndex((p) => p.f === f)] : f.end - 0.02, straight = resample(f.run, f.turn, f.end, 60);
      const side = sideOf(f), lapped = Boolean(style.closed) && side === body.buttonSide;
      const lowest = coat ? body.hipY - 0.02 * k : -Infinity, many = coat ? 4 : style.closed ? 6 : 5;
      const first = (style.closed ? 0.03 : 0.012) * k, gap = style.closed ? (last - f.turn - first - 0.012 * k) / (many - 1) : (coat ? 0.088 : 0.055) * k;
      if (style.breast === 'single' && side !== body.buttonSide) continue;
      const inset = (style.breast === 'double' ? (coat ? 0.085 : style.closed ? 0.046 : 0.05) : coat ? 0.022 : style.closed ? 0.007 : 0.014) * k;
      for (let i = 0; i < many; i++) {
        const down = i * gap + first;
        const e = straight.reduce((a, b) => (Math.abs(b.s - f.turn - down) < Math.abs(a.s - f.turn - down) ? b : a));
        if (e.p[1] < lowest || down > last - f.turn + 1e-6) break;
        sew(f.front, [e.at[0] + f.into * inset, turn[1] - down], lapped ? LAP * k * bulk + 0.0008 : 0.0006);
      }
    }
    if (coat) {
      // The pair at the back waist, and two on each cuff.
      const { f } = plan[0], middle = f.run[0].at;
      let level = middle[1], best = Infinity;
      for (let d = 0.1; d < 0.7; d += 0.01) {
        const y = cloth.spot(f.back, [middle[0], middle[1] - d]).p[1];
        if (Math.abs(y - body.waistY) < best) {
          best = Math.abs(y - body.waistY);
          level = middle[1] - d;
        }
      }
      for (const x of [-1, 1]) sew(f.back, [middle[0] + x * 0.043 * k, level], 0.0006);
      for (const { e, dir } of cuffSeams) for (const d of [0.022, 0.05]) sew(e.panel, [e.at[0] + dir[0] * d * k, e.at[1]], style.cuffs === 'turned' ? 0.0066 * k * bulk : 0.0006, r * 0.72);
    }
  }

  return { pieces: [pack('pieces', own), pack('facing', facing), pack('buttons', buttons)].filter((m) => m.index.length), cloth: cloth.positions };
}

/**
 * Cut a shirt collar for a top with a closed neck: a stiff standing band, or a stand with a pointed
 * fall. `buttonsDown` adds small buttons down the middle of the chest.
 */
export function cutCollar(input: PieceCloth, collar: 'standing' | 'turndown', buttonsDown: boolean, body: PieceBody): { pieces: PieceMesh[]; cloth: Float32Array } {
  const cloth = new FlatCloth(input), k = body.heightM / 1.75;
  const none = { pieces: [], cloth: cloth.positions };
  // The neck is the loop nearest the base of the neck.
  let loop: FlatCloth['loops'][number] | null = null, nearest = 0.13 * k;
  for (const l of cloth.loops) {
    const m = [0, 1, 2].map((d) => l.reduce((a, e) => a + cloth.point(e.a)[d], 0) / l.length);
    const off = Math.hypot(m[0] - body.neck[0], m[1] - body.neck[1], m[2] - body.neck[2]);
    if (off < nearest) {
      nearest = off;
      loop = l;
    }
  }
  if (!loop) return none;
  const front = loop.reduce((best, e, i) => (cloth.point(e.a)[2] - 2 * Math.abs(cloth.point(e.a)[0]) > cloth.point(loop![best].a)[2] - 2 * Math.abs(cloth.point(loop![best].a)[0]) ? i : best), 0);
  const run: EdgePoint[] = [];
  let whole = 0;
  for (let i = 0; i < loop.length; i++) {
    const { a, b, panel } = loop[(front + i) % loop.length], p = cloth.point(a), q = cloth.point(b);
    run.push({ panel, at: cloth.flat(a), p, s: whole });
    whole += Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
    run.push({ panel, at: cloth.flat(b), p: q, s: whole });
  }
  if (whole < 0.2 * k || whole > 0.8 * k) return none;
  const gap = (collar === 'standing' ? 0.006 : 0.003) * k, steps = Math.round(whole / 0.0075);
  const stations = resample(run, gap, whole - gap, steps), t = stations.map((_, i) => (2 * i) / steps - 1);
  const beneath = body.inner ? new Beneath(body.inner, body.neck, k) : null;
  let seat = neckLine(stations.map((e) => e.p), t, 0);
  if (beneath) for (let pass = 0; pass < 3; pass++) seat = neckLine(seat.map((p) => beneath.out(p, beneath.short(p, 0.004))), t, 0);
  // Closer points than the softening reaches, seam corners included, or the edge slips out from under the collar between them.
  const fine = resample(run, 0, whole, Math.ceil(whole / 0.0014)), moved = seat.map((p, i) => [0, 1, 2].map((d) => p[d] - stations[i].p[d]));
  settleUnder(cloth, fine, fine.map((e) => {
    const x = clamp((e.s - gap) / (whole - 2 * gap), 0, 1) * steps, i = Math.min(steps - 1, Math.floor(x));
    return [0, 1, 2].map((d) => e.p[d] + mix(moved[i][d], moved[i + 1][d], x - i)) as V3;
  }), 0.045 * k, beneath);
  reseat(cloth, stations);
  const centre = [0, 1, 2].map((d) => seat.reduce((a, p) => a + p[d], 0) / seat.length);
  const out = seat.map((p) => unit3([p[0] - centre[0], 0, p[2] - centre[2]]));
  const own: Slab[] = [], buttons: Slab[] = [];
  const at = (i: number, up: number, away: number): V3 => {
    const p: V3 = [seat[i][0] + out[i][0] * away, seat[i][1] + up, seat[i][2] + out[i][2] * away];
    return beneath ? beneath.out(p, beneath.short(p, 0.003)) : p;
  };

  if (collar === 'standing') {
    const slab = new Slab(), high = 0.04 * k;
    const rows = stations.map((e, i) => {
      // The points stand a little open in front and the top edge dips towards them.
      const open = ease(0.72, 1, Math.abs(t[i])), top = high * (1 - 0.1 * ease(0.5, 1, Math.abs(t[i]))), lean = 0.006 * k * open;
      const spot = cloth.spot(e.panel, e.at);
      const line: V2[] = [[-0.005, 0.002], [0.25 * top, 0.0022], [0.6 * top, 0.0022 + 0.4 * lean], [top - 0.0015, 0.002 + lean], [top, 0.0008 + lean], [top - 0.0015, -0.0006 + lean], [0.5 * top, -0.0006 + 0.3 * lean], [0, -0.0004]];
      let d = 0;
      return line.map(([up, away], j) => {
        if (j) d += Math.hypot(up - line[j - 1][0], away - line[j - 1][1]);
        return slab.add(at(i, up, away), [e.s, -d], spot);
      });
    });
    rows.forEach((r) => r.slice(3, 5).forEach((v) => slab.rim.add(v)));
    // Walk the loop the way that turns the outside out: the stations may run either way round the neck.
    let round = 0;
    for (let i = 0; i + 1 < seat.length; i++) round += (seat[i][2] - centre[2]) * (seat[i + 1][0] - seat[i][0]) - (seat[i][0] - centre[0]) * (seat[i + 1][2] - seat[i][2]);
    const turn = round > 0;
    for (let i = 0; i + 1 < rows.length; i++) slab.strip(rows[i], rows[i + 1], turn);
    own.push(slab);
  } else {
    const stand = 0.027 * k, fall = 0.038 * k;
    const middle = new Map<number, number>();
    for (const p of new Set(stations.map((e) => e.panel))) middle.set(p, stations.filter((e) => e.panel === p).reduce((a, e) => a + e.at[0], 0) / stations.filter((e) => e.panel === p).length);
    const rows = stations.map((e, i): Row => {
      // Down over the panel, fanning out from the middle so that neighbours never cross.
      const wide = Math.max(...stations.filter((q) => q.panel === e.panel).map((q) => Math.abs(q.at[0] - middle.get(e.panel)!)));
      const side = (e.at[0] - middle.get(e.panel)!) / wide, near = ease(0.55, 1, Math.abs(t[i]));
      const dir = unit2([side * mix(1.25, 0.75, near), -Math.max(0.05, 1 - Math.abs(side) ** 3) * mix(1, 1.15, near)]);
      const width = fall * (1 + 0.75 * ease(0.62, 1, Math.abs(t[i])));
      const lift = stand * (1 - 0.42 * ease(0.45, 1, Math.abs(t[i])));
      const cells = across(11, width);
      const lead = [at(i, -0.004, 0), at(i, lift * 0.65, 0.0005), at(i, lift, 0.0035)].map((p) => ({ p, flat: 0 }));
      // Where the neck of the shirt is wider than the chest below it, the way down to the cloth would lead through the stand.
      const away = (p: V3): number => (p[0] - seat[i][0]) * out[i][0] + (p[2] - seat[i][2]) * out[i][2];
      const keep = (p: V3): V3 | null => {
        const [foot, middle, top] = lead.map((l) => l.p), y = p[1];
        if (y < foot[1]) return null;
        const stood = y > middle[1] ? mix(away(middle), away(top), clamp((y - middle[1]) / (top[1] - middle[1] || 1), 0, 1)) : mix(away(foot), away(middle), (y - foot[1]) / (middle[1] - foot[1] || 1));
        const short = stood + 0.0018 * k - away(p);
        return short > 0 ? [p[0] + out[i][0] * short, y, p[2] + out[i][2] * short] : p;
      };
      return { panel: e.panel, at: cells.map((d): V2 => [e.at[0] + dir[0] * width * d, e.at[1] + dir[1] * width * d]), s: e.s, lead, fall: clamp((1.05 * lift) / width, 0.05, 0.62), keep, height: cells.map((d) => 0.0022 + 0.0008 * d) };
    });
    rows[0].lead.forEach((_, j) => even(rows.map((r) => r.lead[j].p), 6).forEach((p, i) => (rows[i].lead[j].p = p)));
    own.push(layStrip(cloth, rows, null, { rounds: 14, capStart: true, capEnd: true }));
  }
  if (buttonsDown) {
    const { panel, at: top } = run[0];
    for (let i = 0; i < 5; i++) buttons.push(button(cloth.spot(panel, [top[0], top[1] - ((collar === 'standing' ? 0.018 : 0.04) + 0.062 * i) * k]), 0.0005, 0.0052 * k, false));
  }
  return { pieces: [pack('pieces', own), pack('buttons', buttons)].filter((m) => m.index.length), cloth: cloth.positions };
}

/** A round button with a rim and a dished middle, or a plain dome when it is covered in cloth. */
function button({ p, n, under, shares }: Spot, rise: number, r: number, domed: boolean): Slab {
  const slab = new Slab(), spot: Spot = { p, n, under, shares };
  const x = unit3(Math.abs(n[1]) < 0.9 ? [n[2], 0, -n[0]] : [1, 0, 0]);
  const y: V3 = [n[1] * x[2] - n[2] * x[1], n[2] * x[0] - n[0] * x[2], n[0] * x[1] - n[1] * x[0]];
  const profile: V2[] = domed ? [[0.86, 0], [1, 0.2], [0.82, 0.46], [0.45, 0.6]] : [[0.9, 0], [1, 0.22], [0.9, 0.42], [0.72, 0.4], [0.6, 0.27]];
  const around = 14;
  const rings = profile.map(([out, high]) => Array.from({ length: around + 1 }, (_, i) => {
    const a = (i / around) * 2 * Math.PI, c = Math.cos(a) * out * r, s = Math.sin(a) * out * r;
    return slab.add([0, 1, 2].map((d) => p[d] + x[d] * c + y[d] * s + n[d] * (rise + high * r)) as V3, [c * (1.6 - high), s * (1.6 - high)], spot);
  }));
  for (let i = 0; i + 1 < rings.length; i++) slab.strip(rings[i], rings[i + 1], false);
  const top = slab.add([0, 1, 2].map((d) => p[d] + n[d] * (rise + (domed ? 0.64 : 0.25) * r)) as V3, [0, 0], spot);
  const inner = rings[rings.length - 1];
  for (let i = 0; i < around; i++) slab.tri.push(inner[i], inner[i + 1], top);
  return slab;
}

/** Lay the flat pieces side by side on one square texture, all at the same scale. */
function pack(part: PieceMesh['part'], slabs: Slab[]): PieceMesh {
  const boxes = slabs.map((s) => {
    const x = s.flat.map((f) => f[0]), y = s.flat.map((f) => f[1]);
    const lo: V2 = [Math.min(...x), Math.min(...y)];
    return { s, lo, w: Math.max(...x) - lo[0], h: Math.max(...y) - lo[1] };
  }).sort((a, b) => b.h - a.h);
  const gap = part === 'buttons' ? 0.002 : 0.012;
  let size = Math.max(0.01, ...boxes.map((b) => Math.max(b.w, b.h) + 2 * gap)), at: V2[] = [];
  for (; ; size *= 1.04) {
    at = [];
    let x = gap, y = gap, row = 0;
    for (const b of boxes) {
      if (x + b.w + gap > size) {
        x = gap;
        y += row + gap;
        row = 0;
      }
      at.push([x, y]);
      x += b.w + gap;
      row = Math.max(row, b.h);
    }
    if (y + row + gap <= size) break;
  }
  const count = slabs.reduce((a, s) => a + s.p.length, 0);
  const out: PieceMesh = {
    part, positions: new Float32Array(count * 3), uv: new Float32Array(count * 2), under: new Uint32Array(count * 3), shares: new Float32Array(count * 3), rim: new Uint8Array(count),
    index: new Uint32Array(slabs.reduce((a, s) => a + s.tri.length, 0)),
  };
  let v = 0, t = 0;
  boxes.forEach(({ s, lo }, i) => {
    s.tri.forEach((q) => (out.index[t++] = v + q));
    s.p.forEach((p, j) => {
      out.positions.set(p, (v + j) * 3);
      out.uv.set([(s.flat[j][0] - lo[0] + at[i][0]) / size, (s.flat[j][1] - lo[1] + at[i][1]) / size], (v + j) * 2);
      out.under.set(s.spots[j].under, (v + j) * 3);
      out.shares.set(s.spots[j].shares, (v + j) * 3);
      if (s.rim.has(j)) out.rim[v + j] = s.front ? 2 : 1;
    });
    v += s.p.length;
  });
  return out;
}
