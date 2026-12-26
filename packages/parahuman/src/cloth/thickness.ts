/**
 * Thick cloth. The settle works on a single sheet. This turns the sheet into the outside of a solid
 * piece of cloth: near its open edges it lies one thickness above whatever is under it, a rounded wall
 * closes the edge, and a band on the inside runs from the wall back up to the sheet, which seals it.
 */
import { coincident, meanEdge, neighbours, PointGrid, SurfaceGrid, vertexNormals, weldSurface, type Points, type Triangles } from './geometry';

export interface ThickCloth {
  positions: Points;
  uv: Float32Array;
  index: Triangles;
}

/** Edge walls and inner band of a garment. Every point belongs to one garment vertex and moves with it. */
export interface Lining {
  positions: Points;
  uv: Float32Array;
  index: Triangles;
  under: Uint32Array;
}

/** How far the inner band runs in from the edge, and where it starts to thin out (m). */
const BAND = 0.05, FULL = 0.028;
/** The edge is drawn in over this distance (m). */
const DRAWN = 0.1;
/** Cloth farther than this from what is under it hangs free (m). */
const FREE = 0.03;
/** Air left between the inside and the layer below (m). */
const AIR = 0.0008;
/** Steps round the edge. */
const ROUND = 4;

const clamp = (x: number, lo = 0, hi = 1): number => Math.min(hi, Math.max(lo, x));
const ease = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

type V3 = [number, number, number];

/** Everything a garment is worn over, layer by layer. The nearest layer is not enough: a coat can lie on a shirt and still be inside a waistcoat. */
export class LayersBeneath {
  private readonly layers: SurfaceGrid[];

  constructor(layers: { points: Points; tris: Triangles }[]) {
    this.layers = layers.map(({ points, tris }) => {
      const sewn = weldSurface(points, tris);
      return new SurfaceGrid(sewn.points, sewn.tris);
    });
  }

  /** The least room over any layer that faces the same way as the sheet at point `v`, and the way out from it. */
  room(points: Points, normals: Float32Array, v: number): { distance: number; normal: V3 } | null {
    let least: { distance: number; normal: V3 } | null = null;
    for (const layer of this.layers) {
      const hit = layer.query(points[v * 3], points[v * 3 + 1], points[v * 3 + 2]);
      if (!hit || (least && hit.distance >= least.distance)) continue;
      // Turned away from the layer, as inside a fold: leave it.
      if (hit.normal[0] * normals[v * 3] + hit.normal[1] * normals[v * 3 + 1] + hit.normal[2] * normals[v * 3 + 2] < 0.2) continue;
      // Beside the edge of a layer is not inside it.
      if (hit.distance < 0 && hit.distance ** 2 - hit.height ** 2 > (0.001 - 0.5 * hit.height) ** 2) continue;
      least = hit;
    }
    return least;
  }
}

/** The sheet with its seams sewn, and its open edges. */
interface Sheet {
  id: Uint32Array;
  count: number;
  points: Points;
  tris: Triangles;
  /** Open edges as pairs of garment vertices with the third corner of their triangle, in winding order. */
  open: [number, number, number][];
  /** Distance to the nearest open edge along the cloth, up to `DRAWN`. */
  away: Float32Array;
  /** The edge point that distance is from. */
  edge: Uint32Array;
}

/** Carry distances out from `front` along the cloth, as far as the values already in `away`. Returns the point each distance is from. */
function spread(points: Points, { start, ids }: ReturnType<typeof neighbours>, front: Set<number>, away: Float32Array): Uint32Array {
  const from = Uint32Array.from(away, (_, v) => v);
  while (front.size) {
    const next = new Set<number>();
    for (const v of front) for (let e = start[v]; e < start[v + 1]; e++) {
      const w = ids[e], d = away[v] + Math.hypot(...[0, 1, 2].map((c) => points[v * 3 + c] - points[w * 3 + c]));
      if (d < away[w] - 1e-6) {
        away[w] = d;
        from[w] = from[v];
        next.add(w);
      }
    }
    front = next;
  }
  return from;
}

function sew({ positions, index }: ThickCloth, closure: readonly [number, number][]): Sheet {
  const id = coincident(positions, 2e4), n = positions.length / 3;
  // Buttoned fronts meet edge to edge and have nothing to close.
  const join = new Map<number, number>();
  for (const [a, b] of closure) {
    if (Math.hypot(...[0, 1, 2].map((c) => positions[a * 3 + c] - positions[b * 3 + c])) < 0.01) join.set(id[b], id[a]);
  }
  for (let v = 0; v < n; v++) id[v] = join.get(id[v]) ?? id[v];
  const count = id.reduce((m, v) => Math.max(m, v + 1), 0), points = new Float32Array(count * 3);
  for (let v = n - 1; v >= 0; v--) points.set(positions.subarray(v * 3, v * 3 + 3), id[v] * 3);
  const tris: number[] = [], edges = new Map<number, [number, number, number] | null>();
  for (let t = 0; t < index.length; t += 3) {
    const v = [index[t], index[t + 1], index[t + 2]], w = v.map((i) => id[i]);
    if (w[0] === w[1] || w[1] === w[2] || w[2] === w[0]) continue;
    tris.push(...w);
    for (let k = 0; k < 3; k++) {
      const a = w[k], b = w[(k + 1) % 3], key = Math.min(a, b) * count + Math.max(a, b);
      edges.set(key, edges.has(key) ? null : [v[k], v[(k + 1) % 3], v[(k + 2) % 3]]);
    }
  }
  const open = [...edges.values()].filter((e): e is [number, number, number] => e !== null);
  const faces = Uint32Array.from(tris), away = new Float32Array(count).fill(DRAWN), front = new Set(open.flatMap(([a, b]) => [id[a], id[b]]));
  for (const v of front) away[v] = 0;
  const edge = spread(points, neighbours(count, faces), front, away);
  return { id, count, points, tris: faces, open, away, edge };
}

/** Even out a value over the cloth. */
function soften(values: Float32Array, size: number, near: ReturnType<typeof neighbours>, rounds: number): void {
  const n = values.length / size;
  for (let r = 0; r < rounds; r++) {
    const last = values.slice();
    for (let v = 0; v < n; v++) {
      const from = near.start[v], to = near.start[v + 1];
      if (from === to) continue;
      for (let c = 0; c < size; c++) {
        let sum = 0;
        for (let e = from; e < to; e++) sum += last[near.ids[e] * size + c];
        values[v * size + c] = 0.5 * last[v * size + c] + (0.5 * sum) / (to - from);
      }
    }
  }
}

/** How far each point is from being wrapped: 0 along an edge that a lapel or collar folds over, rising to 1 away from it.
 * Turned-back cuffs lie outside the sleeve and leave its edge open. */
function unwrapped(sheet: Sheet, laid: PointGrid | undefined): Float32Array {
  const { count, points, tris, open, id } = sheet, out = new Float32Array(count).fill(1);
  if (!laid) return out;
  const next = new Map<number, number[]>();
  for (const [a, b] of open) for (const [v, w] of [[id[a], id[b]], [id[b], id[a]]]) (next.get(v) ?? next.set(v, []).get(v)!).push(w);
  const seen = new Set<number>(), bare = new Float32Array(count).fill(0.05);
  const front = new Set<number>();
  for (const first of next.keys()) {
    if (seen.has(first)) continue;
    const run = [first];
    seen.add(first);
    for (let i = 0; i < run.length; i++) for (const w of next.get(run[i])!) if (!seen.has(w)) {
      seen.add(w);
      run.push(w);
    }
    if (Math.abs(run.reduce((sum, v) => sum + points[v * 3], 0) / run.length) > 0.12) continue;
    for (const v of run) if (laid.closest(points[v * 3], points[v * 3 + 1], points[v * 3 + 2], 0.008).length) {
      bare[v] = 0;
      front.add(v);
    }
  }
  spread(points, neighbours(count, tris), front, bare);
  return out.map((_, v) => ease(0.01, 0.05, bare[v]));
}

/** Smooth out the small steps of an open edge. Corners stay. */
function trimEdge({ count, points, open, id }: Sheet, free: Float32Array): void {
  const next = new Int32Array(count).fill(-1), last = new Int32Array(count).fill(-1);
  for (const [a, b] of open) {
    next[id[a]] = id[b];
    last[id[b]] = id[a];
  }
  const step = (v: number, way: Int32Array, n: number): number => {
    for (let i = 0; i < n && v >= 0; i++) v = way[v];
    return v;
  };
  const from = points.slice(), soft: number[] = [];
  for (const [a] of open) {
    const v = id[a], p = step(v, last, 3), n = step(v, next, 3);
    if (p < 0 || n < 0) continue;
    const u = [0, 1, 2].map((c) => from[v * 3 + c] - from[p * 3 + c]), w = [0, 1, 2].map((c) => from[n * 3 + c] - from[v * 3 + c]);
    if (u[0] * w[0] + u[1] * w[1] + u[2] * w[2] > 0.8 * Math.hypot(...u) * Math.hypot(...w)) soft.push(v);
  }
  for (let r = 0; r < 12; r++) {
    // Every other round pushes back out, so that a curve does not shrink.
    const now = points.slice(), by = r % 2 ? -0.52 : 0.5;
    for (const v of soft) for (let c = 0; c < 3; c++) {
      const o = v * 3 + c, to = now[o] + by * ((now[last[v] * 3 + c] + now[next[v] * 3 + c]) / 2 - now[o]);
      points[o] = clamp(to, from[o] - 0.004 * free[v], from[o] + 0.004 * free[v]);
    }
  }
}

/**
 * Seat the sheet so that cloth this thick fits between it and what is under it. Where there is too little
 * room the sheet is lifted. Near an open edge it is also drawn in, so that no gap shows behind the edge.
 */
export function seatThick(cloth: ThickCloth, thickness: number, beneath: LayersBeneath, closure: readonly [number, number][] = [], laid?: PointGrid): void {
  const sheet = sew(cloth, closure), { points, tris, count, away, edge, id } = sheet, near = neighbours(count, tris), before = points.slice();
  // Smooth over the same distance whatever the size of the triangles.
  const smooth = clamp((0.015 / (meanEdge(points, tris) || 0.015)) ** 2, 0.1, 2);
  const goal = thickness + AIR, free = unwrapped(sheet, laid);
  trimEdge(sheet, free);
  for (let pass = 0; pass < 3; pass++) {
    const normals = vertexNormals(points, tris), move = new Float32Array(count * 3), short = new Float32Array(count), way = new Float32Array(count * 3);
    const room = new Float32Array(count).fill(FREE), draw = new Float32Array(count);
    for (let v = 0; v < count; v++) {
      const hit = beneath.room(points, normals, v);
      if (!hit) continue;
      way.set(hit.normal, v * 3);
      short[v] = Math.max(0, goal - hit.distance);
      room[v] = Math.max(0, hit.distance - goal);
      if (away[v] === 0) draw[v] = room[v] * (1 - ease(Math.min(goal, 0.3 * FREE), FREE, hit.distance)) * free[v];
    }
    for (let v = 0; v < count; v++) {
      // The cloth behind an edge comes in with it, less and less.
      const e = edge[v], by = away[v] < DRAWN ? Math.min(room[v], draw[e] * (1 - ease(0, DRAWN, away[v])) * free[v]) : 0;
      for (let c = 0; c < 3; c++) move[v * 3 + c] = short[v] * way[v * 3 + c] - by * way[e * 3 + c];
    }
    soften(move, 3, near, Math.round(smooth * (8 >> pass)));
    for (let v = 0; v < count; v++) {
      // Softening may not take back the room the cloth needs.
      const o = v * 3, along = move[o] * way[o] + move[o + 1] * way[o + 1] + move[o + 2] * way[o + 2], more = Math.max(0, short[v] - along);
      for (let c = 0; c < 3; c++) points[o + c] += move[o + c] + (short[v] > 0 ? more * way[o + c] : 0);
    }
  }
  // Buttoned fronts moved as one and keep the little space between them.
  for (let v = 0; v < id.length; v++) for (let c = 0; c < 3; c++) cloth.positions[v * 3 + c] += points[id[v] * 3 + c] - before[id[v] * 3 + c];
}

/** Cutting a collar presses the cloth round it. Let it out again over what is beneath, except where a piece lies on it. */
export function clearCloth(cloth: ThickCloth, beneath: LayersBeneath, closure: readonly [number, number][] = [], laid?: PointGrid): void {
  const { id, count, points, tris } = sew(cloth, closure), near = neighbours(count, tris), before = points.slice(), LEAST = 0.0025;
  const open = Float32Array.from({ length: count }, (_, v) => {
    const [hit] = laid?.closest(points[v * 3], points[v * 3 + 1], points[v * 3 + 2], 0.012) ?? [];
    return hit ? ease(0.004, 0.012, hit.distance) : 1;
  });
  for (let pass = 0; pass < 3; pass++) {
    const normals = vertexNormals(points, tris), move = new Float32Array(count * 3), least = new Float32Array(count * 3);
    for (let v = 0; v < count; v++) {
      const o = v * 3, hit = open[v] ? beneath.room(points, normals, v) : null;
      if (!hit || hit.distance >= LEAST) continue;
      for (let c = 0; c < 3; c++) least[o + c] = (LEAST - hit.distance) * open[v] * hit.normal[c];
    }
    if (!least.some((x) => x !== 0)) break;
    move.set(least);
    soften(move, 3, near, 3 - pass);
    for (let i = 0; i < move.length; i++) points[i] += Math.abs(least[i]) > Math.abs(move[i]) ? least[i] : move[i] * open[Math.floor(i / 3)];
  }
  for (let v = 0; v < id.length; v++) for (let c = 0; c < 3; c++) cloth.positions[v * 3 + c] += points[id[v] * 3 + c] - before[id[v] * 3 + c];
}

/** Close the open edges of a sheet and line them. `laid` holds the points of lapels and cuffs, which wrap some edges already. */
export function lineCloth(cloth: ThickCloth, thickness: number, beneath: Pick<LayersBeneath, 'room'>, closure: readonly [number, number][] = [], laid?: PointGrid): Lining | null {
  const sheet = sew(cloth, closure), { id, count, points, tris, open, away } = sheet, free = unwrapped(sheet, laid), near = neighbours(count, tris), { positions, uv, index } = cloth;
  if (!open.length) return null;
  const normals = vertexNormals(points, tris), deep = new Float32Array(count).fill(thickness);
  soften(normals, 3, near, 1);
  for (let v = 0; v < count; v++) {
    const o = v * 3, l = Math.hypot(normals[o], normals[o + 1], normals[o + 2]) || 1;
    for (let c = 0; c < 3; c++) normals[o + c] /= l;
    if (away[v] >= BAND) continue;
    // Fill the space down to the layer below where it is close. Elsewhere the cloth has its own thickness.
    const hit = beneath.room(points, normals, v), room = hit ? hit.distance - AIR : Infinity;
    if (room < 1.5 * thickness + 0.002) deep[v] = Math.max(0.0006, room);
  }
  soften(deep, 1, near, 2);
  for (let v = 0; v < count; v++) deep[v] = Math.min(deep[v], 0.0006 + deep[v] * free[v]) * (1 - ease(FULL, BAND, away[v]));

  const out = { positions: [] as number[], uv: [] as number[], index: [] as number[], under: [] as number[] };
  const add = (p: ArrayLike<number>, u: number, w: number, v: number): number => {
    out.positions.push(p[0], p[1], p[2]);
    out.uv.push(u, w);
    out.under.push(v);
    return out.under.length - 1;
  };
  const inside = new Map<number, number>();
  const inner = (v: number): number => {
    let i = inside.get(v);
    if (i === undefined) {
      const o = id[v] * 3;
      inside.set(v, (i = add([0, 1, 2].map((c) => positions[v * 3 + c] - normals[o + c] * deep[id[v]]), uv[v * 2], uv[v * 2 + 1], v)));
    }
    return i;
  };
  for (let t = 0; t < index.length; t += 3) {
    const v = [index[t], index[t + 1], index[t + 2]];
    if (id[v[0]] === id[v[1]] || id[v[1]] === id[v[2]] || id[v[2]] === id[v[0]] || !v.some((i) => away[id[i]] < BAND)) continue;
    out.index.push(inner(v[0]), inner(v[2]), inner(v[1]));
  }

  // Which way the edge faces at each of its points, and which way the texture runs inwards from it.
  const face = new Map<number, number[]>(), inward = new Map<number, number[]>();
  for (const [a, b, c] of open) {
    const [p, q, r] = [a, b, c].map((v) => positions.subarray(v * 3, v * 3 + 3));
    const along = [0, 1, 2].map((d) => q[d] - p[d]), l2 = along.reduce((s, x) => s + x * x, 0) || 1e-12;
    const f = [0, 1, 2].reduce((s, d) => s + (r[d] - p[d]) * along[d], 0) / l2;
    const apart = [0, 1, 2].map((d) => p[d] + f * along[d] - r[d]), h = Math.hypot(...apart) || 1e-6;
    const slope = [0, 1].map((d) => (uv[c * 2 + d] - uv[a * 2 + d] - f * (uv[b * 2 + d] - uv[a * 2 + d])) / h);
    for (const v of [a, b]) {
      const e = face.get(id[v]) ?? [0, 0, 0], u = inward.get(v) ?? [0, 0, 0];
      for (let d = 0; d < 3; d++) e[d] += (apart[d] / h) * Math.sqrt(l2);
      face.set(id[v], e);
      inward.set(v, [u[0] + slope[0], u[1] + slope[1], u[2] + 1]);
    }
  }
  const rings = new Map<number, number[]>();
  const ring = (v: number): number[] => {
    let r = rings.get(v);
    if (r) return r;
    const o = id[v] * 3, n = normals.subarray(o, o + 3), w = deep[id[v]], e = face.get(id[v])!, p = positions.subarray(v * 3, v * 3 + 3), u = inward.get(v)!;
    const lean = e[0] * n[0] + e[1] * n[1] + e[2] * n[2], flat = [0, 1, 2].map((d) => e[d] - lean * n[d]), l = Math.hypot(...flat) || 1, nose = 0.4 * Math.min(w, thickness) * free[id[v]];
    r = [];
    for (let k = 0; k < ROUND; k++) {
      const turn = (k / ROUND) * Math.PI, down = (w * (1 - Math.cos(turn))) / 2, forth = nose * Math.sin(turn);
      const t = (w * Math.min(k, ROUND - k)) / ROUND;
      r.push(add([0, 1, 2].map((d) => p[d] - n[d] * down + (flat[d] / l) * forth), uv[v * 2] + (u[0] / u[2]) * t, uv[v * 2 + 1] + (u[1] / u[2]) * t, v));
    }
    r.push(inner(v));
    rings.set(v, r);
    return r;
  };
  for (const [a, b] of open) {
    const [p, q] = [ring(a), ring(b)];
    for (let k = 0; k < ROUND; k++) out.index.push(q[k], p[k], p[k + 1], q[k], p[k + 1], q[k + 1]);
  }
  return { positions: Float32Array.from(out.positions), uv: Float32Array.from(out.uv), index: Uint32Array.from(out.index), under: Uint32Array.from(out.under) };
}
