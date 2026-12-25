/**
 * Stencils. Every texel of a garment gets an ink: bare cloth, a stripe, a sprig, a band along the
 * hem. Strokes stay inside the ink they were loaded with, so the paint can be as loose as the
 * style likes while the shape keeps its edge.
 *
 * Shapes are cut on the flat cloth. A garment's texture layout is its sewing pattern, so a stripe
 * drawn there follows the grain, runs down the sleeve and breaks at the seams.
 */
import { hexToSrgb, labToSrgb, srgbToLab } from './color';
import { traceEdges, type EdgeKind, type EdgeRun } from './edges';
import { PRINTS, TRIMS, type InkSpec, type PrintDef, type TrimDef } from './motifs';
import type { Relief } from './relief';
import { panelsOf, type TexelMap } from './texels';
import type { PaintFrame, PaintSurface, Vec3 } from './types';

export type TrimEdge = EdgeKind | 'all';

export interface Print {
  motif: string;
  /** Repeat in millimetres. */
  size?: number;
  color?: string;
  second?: string;
}

export interface Trim {
  motif: string;
  /** Which free edges it follows. */
  edges: TrimEdge[];
  /** Millimetres. */
  width?: number;
  inset?: number;
  color?: string;
  second?: string;
}

/** Patterns and trims of one piece of clothing. Later trims lie over earlier ones. */
export interface GarmentPaint {
  print?: Print;
  trims?: Trim[];
}

/** The garment as flat cloth: which panel each triangle belongs to, its size, and which way the grain runs. */
export interface Sheet {
  panel: Int32Array;
  panels: { metres: number; u: number; v: number; gu: number; gv: number }[];
  /** How the surface moves in space per unit of u and of v, per triangle. */
  du: Float32Array;
  dv: Float32Array;
  runs: EdgeRun[];
  /** Metres per unit of texture, by area. */
  metres: number;
}

export interface Ink {
  lab: Vec3;
  /** Stroke length and width in metres, cut to fit the shape. */
  brush: readonly [number, number];
  run: InkSpec['run'];
  lift: number;
}

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

/** Lay the garment out flat. `runs` is the way cloth hangs at each welded vertex. */
export function readSheet(s: PaintSurface, r: Relief, frame: PaintFrame, hang: Float32Array): Sheet {
  const { index: tri, uv } = s, { weld, pos } = r;
  const nt = tri.length / 3;
  const pieces = panelsOf(tri, uv.length / 2);
  const ids = new Map<number, number>();
  const panel = new Int32Array(nt), du = new Float32Array(nt * 3), dv = new Float32Array(nt * 3);
  const sums: { flat: number; real: number; gu: number; gv: number; lo: [number, number]; hi: [number, number] }[] = [];
  let flatAll = 0, realAll = 0;
  for (let t = 0; t < nt; t++) {
    const [i, j, k] = [tri[t * 3], tri[t * 3 + 1], tri[t * 3 + 2]];
    const key = pieces[t];
    const id = ids.get(key) ?? ids.set(key, ids.size).get(key)!;
    panel[t] = id;
    const m = (sums[id] ??= { flat: 0, real: 0, gu: 0, gv: 0, lo: [Infinity, Infinity], hi: [-Infinity, -Infinity] });
    const u1 = uv[j * 2] - uv[i * 2], v1 = uv[j * 2 + 1] - uv[i * 2 + 1], u2 = uv[k * 2] - uv[i * 2], v2 = uv[k * 2 + 1] - uv[i * 2 + 1];
    const det = u1 * v2 - v1 * u2;
    const [a, b, c] = [weld[i] * 3, weld[j] * 3, weld[k] * 3];
    const e1 = [pos[b] - pos[a], pos[b + 1] - pos[a + 1], pos[b + 2] - pos[a + 2]], e2 = [pos[c] - pos[a], pos[c + 1] - pos[a + 1], pos[c + 2] - pos[a + 2]];
    const area = 0.5 * Math.hypot(e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]);
    if (Math.abs(det) < 1e-12) continue;
    let gu = 0, gv = 0;
    for (let d = 0; d < 3; d++) {
      du[t * 3 + d] = (e1[d] * v2 - e2[d] * v1) / det;
      dv[t * 3 + d] = (e2[d] * u1 - e1[d] * u2) / det;
      gu += du[t * 3 + d] * hang[a + d];
      gv += dv[t * 3 + d] * hang[a + d];
    }
    const l = Math.hypot(gu, gv) || 1, flat = Math.abs(det) / 2;
    m.flat += flat;
    m.real += area;
    m.gu += (area * gu) / l;
    m.gv += (area * gv) / l;
    flatAll += flat;
    realAll += area;
    for (const x of [i, j, k]) for (let d = 0; d < 2; d++) {
      m.lo[d] = Math.min(m.lo[d], uv[x * 2 + d]);
      m.hi[d] = Math.max(m.hi[d], uv[x * 2 + d]);
    }
  }
  const metres = Math.sqrt(realAll / (flatAll || 1));
  return {
    panel, du, dv, metres,
    panels: sums.map((m) => {
      let l = Math.hypot(m.gu, m.gv), gu = l > 1e-6 ? m.gu / l : 0, gv = l > 1e-6 ? m.gv / l : -1;
      // Cloth is cut on the grain. Straighten a panel that hangs nearly true.
      if (Math.abs(gu) < 0.2) [gu, gv] = [0, Math.sign(gv)];
      else if (Math.abs(gv) < 0.35) [gu, gv] = [Math.sign(gu), 0];
      l = Math.sqrt(m.real / (m.flat || 1)) || metres;
      return { metres: l, u: (m.lo[0] + m.hi[0]) / 2, v: (m.lo[1] + m.hi[1]) / 2, gu, gv };
    }),
    runs: traceEdges(s, r, frame),
  };
}

/** Turn a picked colour, or a step in lightness from the cloth itself, into an ink. */
function mixInk(pick: string | undefined, usual: string | number, cloth: Vec3): Vec3 {
  if (!pick && typeof usual === 'number') {
    // A step that would run off the end of the scale turns round.
    const L = cloth[0] + usual;
    return [clamp(L > 0.93 || L < 0.12 ? cloth[0] - usual : L, 0.05, 0.97), cloth[1] * 1.05, cloth[2] * 1.05];
  }
  return srgbToLab(hexToSrgb(pick ?? String(usual)));
}

/** Both inks of a print: what was picked, or its usual colours on this cloth. */
function printInks(def: PrintDef, { color, second }: Pick<Print, 'color' | 'second'>, cloth: Vec3): [Vec3, Vec3] {
  return [mixInk(color, def.color, cloth), mixInk(second ?? (typeof def.second === 'number' ? color : undefined), def.second, cloth)];
}

function trimInks({ color, second }: Pick<Trim, 'color' | 'second'>, cloth: Vec3): [Vec3, Vec3] {
  const a = mixInk(color, 0.14, cloth);
  return [a, mixInk(second, 0.3, a)];
}

/** The two colours a print or trim is painted in on cloth of a given colour, as hex. */
export function usualInks(def: PrintDef | TrimDef, picked: Pick<Print, 'color' | 'second'>, cloth: string): [string, string] {
  const lab = srgbToLab(hexToSrgb(cloth));
  const hex = (c: Vec3): string => `#${labToSrgb(...c).map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join('')}`;
  const [a, b] = 'color' in def ? printInks(def, picked, lab) : trimInks(picked, lab);
  return [hex(a), hex(b)];
}

interface LaidTrim {
  def: TrimDef;
  first: number;
  width: number;
  inset: number;
  /** Repeats per metre of each run, fitted so the motif meets itself. */
  rate: number[];
  /** Segments by grid square, as numbers into the arrays below. */
  grid: Map<number, number[]>;
}

const STRIDE = 7;

export class Stencil {
  readonly inks: Ink[] = [];
  /** Ink of each texel: 0 bare cloth, or a number into `inks` plus one. */
  readonly region: Uint8Array;
  /** Light pressed into the cloth and shadow beside a raised trim: added to the value of the ground. */
  private readonly trims: LaidTrim[] = [];
  private readonly print?: { def: PrintDef; first: number; size: number };
  /** Per segment: u and v of both ends, panel, and where it starts and ends along its run. */
  private readonly segments: Float32Array;
  private readonly cell: number;
  /** What the last call of `probe` found besides the ink. */
  private side = 0;
  private along: [number, number] = [0, 0];

  constructor(
    private readonly s: PaintSurface,
    private readonly map: TexelMap,
    readonly sheet: Sheet,
    paint: GarmentPaint,
    cloth: Vec3,
    /** The style's brushes for the forms, in metres. */
    brush: readonly [number, number],
  ) {
    const add = (specs: readonly InkSpec[], metres: number, a: Vec3, b: Vec3): number => {
      const first = this.inks.length + 1;
      for (const { from, run, size, lift } of specs) {
        const lab: Vec3 = from === 'color' ? a : from === 'second' ? b
          : from === 'pale' ? [clamp(a[0] + 0.3, 0, 0.93), a[1] * 0.3, a[2] * 0.3 + 0.05]
          : [(a[0] + cloth[0]) / 2, (a[1] + cloth[1]) / 2, (a[2] + cloth[2]) / 2];
        const width = clamp(size * metres * 0.5, 0.0011, brush[1]);
        this.inks.push({ lab, brush: [clamp(width * 5, 0.005, brush[0]), width], run, lift: lift ?? 0 });
      }
      return first;
    };
    const print = paint.print && PRINTS.find((p) => p.id === paint.print!.motif);
    if (print) {
      const size = (paint.print!.size ?? print.mm) / 1000;
      this.print = { def: print, size, first: add(print.inks, size, ...printInks(print, paint.print!, cloth)) };
    }

    const { runs, panels, panel } = sheet, { uv } = s;
    const home = new Int32Array(uv.length / 2);
    for (let t = 0; t < panel.length; t++) for (let k = 0; k < 3; k++) home[s.index[t * 3 + k]] = panel[t];
    const data: number[] = [], runOf: number[] = [];
    runs.forEach((run, q) => run.a.forEach((a, i) => {
      const b = run.b[i];
      data.push(uv[a * 2], uv[a * 2 + 1], uv[b * 2], uv[b * 2 + 1], home[a], run.from[i], run.to[i]);
      runOf.push(q);
    }));
    this.segments = Float32Array.from(data);
    const laid = (paint.trims ?? []).flatMap((t) => {
      const def = TRIMS.find((d) => d.id === t.motif);
      return def ? [{ t, def, width: (t.width ?? def.mm) / 1000, inset: (t.inset ?? 0) / 1000 }] : [];
    });
    const finest = Math.min(...panels.map((p) => p.metres));
    const reach = Math.max(0, ...laid.map((l) => l.width + l.inset)) + 0.006;
    this.cell = Math.max(1 / 512, reach / finest);
    for (const { t, def, width, inset } of laid) {
      const [a, b] = trimInks(t, cloth);
      const grid = new Map<number, number[]>();
      for (let i = 0; i < runOf.length; i++) {
        if (!t.edges.includes('all') && !t.edges.includes(runs[runOf[i]].kind)) continue;
        if (t.edges.includes('all') && runs[runOf[i]].kind === 'waist') continue;
        const [u0, v0, u1, v1] = this.segments.subarray(i * STRIDE);
        const lo = (x: number, y: number): number => Math.floor((Math.min(x, y) - this.cell) / this.cell), hi = (x: number, y: number): number => Math.floor((Math.max(x, y) + this.cell) / this.cell);
        for (let y = lo(v0, v1); y <= hi(v0, v1); y++) for (let x = lo(u0, u1); x <= hi(u0, u1); x++) {
          const key = y * 4096 + x;
          (grid.get(key) ?? grid.set(key, []).get(key)!).push(i);
        }
      }
      const rate = runs.map((run) => Math.max(1, Math.round(run.length / (def.repeat * width))) / run.length);
      this.trims.push({ def, width, inset, grid, rate: runOf.map((q) => rate[q]), first: add(def.inks, width, a, b) });
    }

    const { count, at, tri, size } = map;
    this.region = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
      const x = at[i] % size;
      this.region[i] = this.probe(panel[tri[i]], (x + 0.5) / size, ((at[i] - x) / size + 0.5) / size);
    }
  }

  /** The ink at a place on the flat cloth. */
  private probe(panel: number, u: number, v: number): number {
    const p = this.sheet.panels[panel];
    this.side = 0;
    for (let k = this.trims.length - 1; k >= 0; k--) {
      const t = this.trims[k];
      const i = this.nearest(t, panel, u, v);
      if (i < 0) continue;
      const d = this.distance * p.metres - t.inset;
      if (d >= 0 && d < t.width) {
        const ink = t.def.at(this.place * t.rate[i], d / t.width);
        if (ink) return t.first + ink - 1;
      } else {
        const beside = d < 0 ? -d : d - t.width;
        if (beside < 0.0045 && t.def.inks[0].lift) this.side = Math.min(this.side, -0.2 * (1 - beside / 0.0045));
      }
    }
    if (!this.print) return 0;
    const { def, first, size } = this.print;
    const x = ((u - p.u) * p.gv - (v - p.v) * p.gu) * p.metres / size, y = ((u - p.u) * p.gu + (v - p.v) * p.gv) * p.metres / size;
    if (def.press) this.side += 0.16 * def.press(x, y);
    const ink = def.at(x, y);
    return ink ? first + ink - 1 : 0;
  }

  private distance = 0;
  private place = 0;
  /** The closest edge a trim follows, on the same panel. Sets `distance` (in texture units), `place` and `along`. */
  private nearest(t: LaidTrim, panel: number, u: number, v: number): number {
    const list = t.grid.get(Math.floor(v / this.cell) * 4096 + Math.floor(u / this.cell));
    if (!list) return -1;
    let best = -1, near = Infinity;
    const d = this.segments;
    for (const i of list) {
      const o = i * STRIDE;
      if (d[o + 4] !== panel) continue;
      const x = d[o + 2] - d[o], y = d[o + 3] - d[o + 1];
      const l2 = x * x + y * y || 1e-12;
      const f = clamp(((u - d[o]) * x + (v - d[o + 1]) * y) / l2, 0, 1);
      const q = (u - d[o] - f * x) ** 2 + (v - d[o + 1] - f * y) ** 2;
      if (q >= near) continue;
      near = q;
      best = i;
      this.place = d[o + 5] + f * (d[o + 6] - d[o + 5]);
      this.along = [x, y];
    }
    this.distance = Math.sqrt(near);
    return best;
  }

  private where(i: number): [number, number, number] {
    const { at, size, tri } = this.map, x = at[i] % size;
    return [this.sheet.panel[tri[i]], (x + 0.5) / size, ((at[i] - x) / size + 0.5) / size];
  }

  /** Light and shadow the stencil itself puts on the cloth at a texel. */
  press(i: number): number {
    this.probe(...this.where(i));
    return this.side;
  }

  /** Which way a stroke of this ink lies at a texel, in space. */
  direction(i: number, out: Vec3): Vec3 {
    const [panel, u, v] = this.where(i);
    const { run } = this.inks[this.region[i] - 1], p = this.sheet.panels[panel];
    let x = p.gu, y = p.gv;
    if (run === 'across') [x, y] = [p.gv, -p.gu];
    else if (run !== 'grain') {
      const t = this.trims.find((q, k) => this.region[i] >= q.first && this.region[i] < (this.trims[k + 1]?.first ?? 256));
      if (t && this.nearest(t, panel, u, v) >= 0) [x, y] = run === 'edge' ? this.along : [this.along[1], -this.along[0]];
    }
    const { du, dv } = this.sheet, t = this.map.tri[i] * 3;
    for (let d = 0; d < 3; d++) out[d] = x * du[t + d] + y * dv[t + d];
    return out;
  }

  /**
   * Soften the steps where two inks meet. Texels on a border are measured at four points, and
   * take on the colour of the neighbouring ink by the share it covers.
   */
  blendBorders(rgb: Float32Array, texelAt: Int32Array): void {
    const { at, count, size, tri } = this.map, { region } = this, { panel } = this.sheet;
    const changes: number[] = [];
    for (let i = 0; i < count; i++) {
      const here = at[i], x = here % size, y = (here - x) / size;
      let other = -1;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        if (x + dx < 0 || y + dy < 0 || x + dx >= size || y + dy >= size) continue;
        const j = texelAt[here + dx + dy * size];
        if (j >= 0 && region[j] !== region[i]) other = j;
      }
      if (other < 0) continue;
      let share = 0;
      for (const [dx, dy] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) if (this.probe(panel[tri[i]], (x + dx) / size, (y + dy) / size) !== region[i]) share += 0.25;
      if (share) changes.push(i, share, rgb[other * 3], rgb[other * 3 + 1], rgb[other * 3 + 2]);
    }
    for (let c = 0; c < changes.length; c += 5) for (let d = 0; d < 3; d++) rgb[changes[c] * 3 + d] += (changes[c + 2 + d] - rgb[changes[c] * 3 + d]) * changes[c + 1];
  }
}

/** Accept saved patterns from anywhere: unknown motifs, edges and colours are dropped, sizes held to a sane range. */
export function readGarmentPaint(value: unknown): GarmentPaint | null {
  if (!value || typeof value !== 'object') return null;
  const { print, trims } = value as { print?: Record<string, unknown>; trims?: unknown };
  const hex = (x: unknown): string | undefined => (typeof x === 'string' && /^#[0-9a-f]{6}$/i.test(x) ? x : undefined);
  const number = (x: unknown, lo: number, hi: number): number | undefined => (typeof x === 'number' && Number.isFinite(x) ? clamp(x, lo, hi) : undefined);
  const tidy = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
  const out: GarmentPaint = {};
  if (print && PRINTS.some((p) => p.id === print.motif)) {
    out.print = tidy({ motif: String(print.motif), size: number(print.size, 8, 400), color: hex(print.color), second: hex(print.second) });
  }
  const kinds: readonly unknown[] = ['all', 'neck', 'front', 'cuff', 'hem', 'waist', 'lapel', 'pocket'];
  const kept = (Array.isArray(trims) ? trims : []).slice(0, 8).flatMap((t: Record<string, unknown> | null) => {
    if (!t || !TRIMS.some((d) => d.id === t.motif)) return [];
    const edges = (Array.isArray(t.edges) ? t.edges : []).filter((e) => kinds.includes(e)) as TrimEdge[];
    if (!edges.length) return [];
    return [tidy({ motif: String(t.motif), edges, width: number(t.width, 3, 200), inset: number(t.inset, 0, 200), color: hex(t.color), second: hex(t.second) })];
  });
  if (kept.length) out.trims = kept;
  return out.print || out.trims ? out : null;
}
