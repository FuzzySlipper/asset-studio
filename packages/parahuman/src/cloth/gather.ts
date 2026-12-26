import { coincident, meanEdge, neighbours, type Points, type Triangles } from './geometry';

/**
 * A sleeve much wider than the arm cannot be pressed flat under a bracer: it would fold onto itself and hang out
 * below. It is gathered instead. The flat pattern tells where each point goes around the arm, so the spare cloth
 * is spread evenly, held tight under the bracer and let out in soft pleats beside it.
 */

type V3 = [number, number, number];

/** The arm: its elbow, the way to the wrist and to the shoulder, two directions across the forearm, and the part of it a bracer covers (m from the elbow). */
export interface ArmAxis {
  from: V3;
  along: V3;
  up: V3;
  out: V3;
  front: V3;
  start: number;
  end: number;
}

export interface Sleeve {
  uv: ArrayLike<number>;
  tris: Triangles;
  /** 1 on sleeves, 0 on the body of the garment. */
  marks: ArrayLike<number>;
  side: 'l' | 'r';
  /** Another sleeve goes over this one. */
  under: boolean;
}

/** Sleeves up to `SNUG` times as wide as the arm are only pressed down. From `WIDE` on they are gathered. */
const SNUG = 1.2, WIDE = 1.45;
/** Above the bracer the sleeve goes back to how it hung over this length (m). Folds pinched in the elbow are evened out a little further. */
const PUFF = 0.2, ELBOW = 0.25;
const STEP = 0.01, TURNS = 24, PLEATS = 8;

const clamp = (x: number, lo = 0, hi = 1): number => Math.min(hi, Math.max(lo, x));
const ease = (a: number, b: number, x: number): number => { const t = clamp((x - a) / (b - a)); return t * t * (3 - 2 * t); };
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Even out values over about `reach` metres of cloth, as far as `much` allows at each point. Seams stay closed. */
export function even(values: Float32Array, size: number, id: Uint32Array, tris: Triangles, much: Float32Array, reach: number, points: Points = values): void {
  const count = id.reduce((m, v) => Math.max(m, v + 1), 0), near = neighbours(count, tris.map((v) => id[v])), share = new Float32Array(count);
  id.forEach((i, v) => { share[i] = Math.max(share[i], much[v]); });
  const on = [...share.keys()].filter((i) => share[i] > 0), rounds = clamp(Math.round(2 * (reach / meanEdge(points, tris)) ** 2), 4, 200);
  let now = new Float32Array(count * size);
  id.forEach((i, v) => { for (let k = 0; k < size; k++) now[i * size + k] = values[v * size + k]; });
  for (let r = 0; r < rounds; r++) {
    const next = now.slice();
    for (const i of on) {
      const a = near.start[i], b = near.start[i + 1];
      for (let k = 0; k < size && b > a; k++) {
        let sum = 0;
        for (let e = a; e < b; e++) sum += now[near.ids[e] * size + k];
        next[i * size + k] += 0.5 * share[i] * (sum / (b - a) - now[i * size + k]);
      }
    }
    now = next;
  }
  id.forEach((i, v) => { if (share[i]) for (let k = 0; k < size; k++) values[v * size + k] = now[i * size + k]; });
}

/** The middle of the arm `t` metres from the elbow, and two directions across it. The turn at the elbow is spread over 8 cm. */
function across(arm: ArmAxis, t: number): { middle: V3; out: V3; front: V3 } {
  const s = ease(-0.04, 0.04, t), way = [0, 1, 2].map((k) => s * arm.along[k] - (1 - s) * arm.up[k]), l = Math.hypot(...way) || 1, w = way.map((x) => x / l) as V3;
  const flat = (d: V3): V3 => { const by = dot(d, w), f = d.map((x, k) => x - by * w[k]), m = Math.hypot(...f) || 1; return f.map((x) => x / m) as V3; };
  return { middle: arm.from.map((x, k) => x + (t > 0 ? t * arm.along[k] : -t * arm.up[k])) as V3, out: flat(arm.out), front: flat(arm.front) };
}

/** Where a point is: metres from the elbow, and its place across the arm there. */
function locate(arm: ArmAxis, points: Points, v: number): [number, number, number] {
  const d: V3 = [points[v * 3] - arm.from[0], points[v * 3 + 1] - arm.from[1], points[v * 3 + 2] - arm.from[2]], down = dot(d, arm.along), up = dot(d, arm.up);
  const t = down > 0 && down > up ? down : up > 0 ? -up : 0, { middle, out, front } = across(arm, t), e = [0, 1, 2].map((k) => points[v * 3 + k] - middle[k]) as V3;
  return [t, dot(e, out), dot(e, front)];
}

/** Metres in the flat layout for one unit of uv, and the panel each point is on. */
function layout(cloth: Points, { uv, tris }: Sleeve): { metres: number; panel: (v: number) => number } {
  const parent = Int32Array.from({ length: cloth.length / 3 }, (_, i) => i);
  const root = (v: number): number => {
    while (parent[v] !== v) v = parent[v] = parent[parent[v]];
    return v;
  };
  let real = 0, flat = 0;
  for (let t = 0; t < tris.length; t += 3) {
    const [i, j, k] = [tris[t], tris[t + 1], tris[t + 2]];
    parent[root(i)] = root(j);
    parent[root(j)] = root(k);
    const e = [0, 1, 2].map((c) => cloth[j * 3 + c] - cloth[i * 3 + c]), g = [0, 1, 2].map((c) => cloth[k * 3 + c] - cloth[i * 3 + c]);
    real += Math.hypot(e[1] * g[2] - e[2] * g[1], e[2] * g[0] - e[0] * g[2], e[0] * g[1] - e[1] * g[0]);
    flat += Math.abs((uv[j * 2] - uv[i * 2]) * (uv[k * 2 + 1] - uv[i * 2 + 1]) - (uv[j * 2 + 1] - uv[i * 2 + 1]) * (uv[k * 2] - uv[i * 2]));
  }
  return { metres: Math.sqrt(real / (flat || 1)), panel: root };
}

/** Values in even steps, read in between. */
const read = (values: ArrayLike<number>, at: number): number => {
  const x = clamp(at, 0, values.length - 1), i = Math.min(values.length - 2, Math.floor(x));
  return values.length < 2 ? values[0] : values[i] + (values[i + 1] - values[i]) * (x - i);
};

/** How far the arm reaches from its axis, by place along it and angle. */
function girth(arm: ArmAxis, skin: Points, reach: number): (t: number, angle: number) => number {
  const from = arm.start - PUFF, rows = Math.ceil((reach - from) / STEP) + 1, far = new Float32Array(rows * TURNS);
  for (let v = 0; v < skin.length; v += 3) {
    const [t, x, y] = locate(arm, skin, v / 3), row = Math.round((t - from) / STEP);
    if (row < 0 || row >= rows) continue;
    const k = row * TURNS + ((Math.round((Math.atan2(y, x) / (2 * Math.PI)) * TURNS) + TURNS) % TURNS);
    far[k] = Math.max(far[k], Math.min(0.09, Math.hypot(x, y)));
  }
  // Coarse skin leaves cells empty, and a thumb fills a single one.
  let now = far;
  for (let r = 0; r < 6; r++) {
    const next = new Float32Array(now.length);
    for (let i = 0; i < rows; i++) for (let j = 0; j < TURNS; j++) {
      let sum = 0, n = 0;
      for (const [a, b] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const x = i + a < 0 || i + a >= rows ? 0 : now[(i + a) * TURNS + ((j + b + TURNS) % TURNS)];
        if (x) {
          sum += x;
          n++;
        }
      }
      const k = i * TURNS + j;
      next[k] = Math.max(far[k], n ? sum / n : 0);
    }
    now = next;
  }
  return (t, angle) => {
    const a = (((angle / (2 * Math.PI)) * TURNS) % TURNS + TURNS) % TURNS, j = Math.floor(a), row = clamp((t - from) / STEP, 0, rows - 1.001), i = Math.floor(row);
    const cell = (y: number, x: number): number => now[y * TURNS + (x % TURNS)] || 0.04;
    return (cell(i, j) * (1 - a + j) + cell(i, j + 1) * (a - j)) * (1 - row + i) + (cell(i + 1, j) * (1 - a + j) + cell(i + 1, j + 1) * (a - j)) * (row - i);
  };
}

/**
 * Gather a sleeve in under a bracer. `skin` is the skin of the arm and hand, `lid` how high the sleeve lies on it.
 * Moves `cloth` and tells how much each point was gathered, and which points above the bracer have to bend as one with
 * those around them. Returns null for a sleeve that fits closely.
 */
export function gatherSleeve(cloth: Points, sleeve: Sleeve, arm: ArmAxis, skin: Points, lid: number): { held: Float32Array; puff: Float32Array; id: Uint32Array } | null {
  const n = cloth.length / 3, way = sleeve.side === 'l' ? 1 : -1, { metres, panel } = layout(cloth, sleeve);
  const panels = new Map<number, number[]>();
  for (let v = 0; v < n; v++) if (sleeve.marks[v] > 0.5 && cloth[v * 3] * way > 0) (panels.get(panel(v)) ?? panels.set(panel(v), []).get(panel(v))!).push(v);
  const place = (v: number): [number, number, number] => locate(arm, cloth, v);
  // A front and a back. Slivers of the body beside the armhole do not come down to the forearm.
  const halves = [...panels.values()].filter((p) => p.length > 20 && p.some((v) => place(v)[0] > arm.start));
  if (halves.length !== 2) return null;

  // Each half laid out as distance from the cuff and place across, 0 to 1.
  const sheets = halves.map((points) => {
    const x = points.map((v) => sleeve.uv[v * 2] * metres), y = points.map((v) => sleeve.uv[v * 2 + 1] * metres), t = points.map((v) => place(v)[0]);
    const mean = (a: number[]): number => a.reduce((s, q) => s + q, 0) / a.length, mx = mean(x), mt = mean(t);
    const down = Math.sign(x.reduce((s, q, i) => s + (q - mx) * (t[i] - mt), 0)) || 1, cuff = x.reduce((m, q) => Math.max(m, q * down), -Infinity);
    const c = x.map((q) => cuff - q * down), rows = Math.ceil(Math.max(...c) / STEP) + 1, lo = new Float32Array(rows).fill(Infinity), hi = new Float32Array(rows).fill(-Infinity);
    c.forEach((q, i) => {
      for (let r = Math.max(0, Math.round(q / STEP) - 1); r <= Math.min(rows - 1, Math.round(q / STEP) + 1); r++) {
        lo[r] = Math.min(lo[r], y[i]);
        hi[r] = Math.max(hi[r], y[i]);
      }
    });
    for (let r = 1; r < rows; r++) if (lo[r] > hi[r]) [lo[r], hi[r]] = [lo[r - 1], hi[r - 1]];
    return { points, c, t, across: y.map((q, i) => { const a = read(lo, c[i] / STEP), b = read(hi, c[i] / STEP); return clamp((q - a) / (b - a || 1)); }), width: (at: number) => read(hi, at / STEP) - read(lo, at / STEP) };
  });
  const [a, b] = sheets;

  // Where along the arm each ring of the sleeve sits: its middle, and never back on itself.
  const rows = Math.min(...sheets.map((s) => Math.ceil(Math.max(...s.c) / STEP))) + 1, sum = new Float64Array(rows), count = new Float64Array(rows);
  for (const s of sheets) s.c.forEach((c, i) => {
    const r = Math.round(c / STEP);
    if (r >= rows) return;
    sum[r] += s.t[i];
    count[r]++;
  });
  const mid = Array.from(sum, (s, r) => (count[r] ? s / count[r] : NaN)).map((t, r, all) => (Number.isNaN(t) ? all[r - 1] ?? all[r + 1] : t));
  const ring = mid.map((_, r) => { const near = mid.slice(Math.max(0, r - 2), r + 3).filter((t) => !Number.isNaN(t)); return near.reduce((s, t) => s + t, 0) / Math.max(1, near.length); });
  for (let r = 1; r < rows; r++) ring[r] = Math.min(ring[r], ring[r - 1] - 0.05 * STEP);
  const at = (c: number): number => read(ring, c / STEP);

  const radius = girth(arm, skin, Math.max(arm.end + 0.02, ring[0] + 0.02)), inside = ring.map((t, r) => [t, r]).filter(([t]) => t > arm.start && t < arm.end);
  if (inside.length < 3) return null;
  const about = (t: number): number => { let s = 0; for (let k = 0; k < 8; k++) s += radius(t, (k * Math.PI) / 4) / 8; return s; };
  const wide = inside.reduce((s, [t, r]) => s + (a.width(r * STEP) + b.width(r * STEP)) / (2 * Math.PI * (about(t) + lid)), 0) / inside.length, much = ease(SNUG, WIDE, wide);
  if (!(much > 0)) return null;

  // The two halves meet at two seams. Find which ends meet, which way round they go, and how the sleeve is turned.
  const edge = (s: typeof a, end: number): V3 => {
    const pick = s.points.filter((_, i) => Math.abs(s.across[i] - end) < 0.12 && s.t[i] > arm.start), m: V3 = [0, 0, 0];
    for (const v of pick) for (let c = 0; c < 3; c++) m[c] += cloth[v * 3 + c] / pick.length;
    return m;
  };
  const [a0, b0, b1] = [edge(a, 0), edge(b, 0), edge(b, 1)], gap = (p: V3, q: V3): number => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]), turned = gap(a0, b1) < gap(a0, b0);
  const angles = [a.across.map((f) => Math.PI * f), b.across.map((f) => -Math.PI * (turned ? 1 - f : f))];
  let best = -1, round = 1, twist = 0;
  for (const sign of [1, -1]) {
    let x = 0, y = 0;
    sheets.forEach((s, h) => s.points.forEach((v, i) => {
      const [t, p, q] = place(v);
      if (t < arm.start || t > arm.end) return;
      const d = Math.atan2(q, p) - sign * angles[h][i];
      x += Math.cos(d);
      y += Math.sin(d);
    }));
    if (Math.hypot(x, y) > best) [best, round, twist] = [Math.hypot(x, y), sign, Math.atan2(y, x)];
  }

  const gathered = new Float32Array(n), puff = new Float32Array(n), id = coincident(cloth, 2e4), low = Math.atan2(-arm.front[1], -arm.out[1]);
  sheets.forEach((s, h) => s.points.forEach((v, i) => {
    const c = s.c[i], t = at(c), above = Math.max(0, arm.start - t), below = Math.max(0, t - arm.end), by = much * (1 - ease(0.015, PUFF, above));
    if (c > rows * STEP) return;
    puff[v] = much * ease(0, 0.02, above) * (1 - ease(PUFF, ELBOW, above));
    if (!(by > 0)) return;
    const angle = round * angles[h][i] + twist, r = radius(t, angle) + lid, full = (a.width(c) + b.width(c)) / (2 * Math.PI);
    // Cloth can only open as wide as it was cut, and a shirt hardly at all under a coat. Its weight draws it down.
    const open = Math.min(Math.max(0, full - r), sleeve.under ? 0.08 * above + 0.17 * below : 0.85 * above + 0.5 * below) * (1 + 0.3 * Math.cos(angle - low));
    const spare = Math.sqrt(Math.max(0, full / (r + open) - 1)), pleat = Math.min(0.45 * open, ((2 * (r + open)) / PLEATS) * spare);
    const far = r + open + pleat * Math.cos(PLEATS * angle + 0.7 * Math.sin(2 * angle + 1) + 0.5 * Math.sin(3 * angle)) * (0.8 + 0.2 * Math.cos(3 * angle + 2));
    const x = far * Math.cos(angle), y = far * Math.sin(angle), { middle, out, front } = across(arm, t);
    for (let k = 0; k < 3; k++) cloth[v * 3 + k] += by * (middle[k] + out[k] * x + front[k] * y - cloth[v * 3 + k]);
    gathered[v] = by;
  }));
  // The halves stay sewn together, and the sleeve to its armhole.
  const bends = new Map<number, number>();
  puff.forEach((p, v) => { if (p > (bends.get(id[v]) ?? 0)) bends.set(id[v], p); });
  id.forEach((i, v) => { puff[v] = bends.get(i) ?? 0; });
  const sewn = new Map<number, [number, number, number, number, number]>();
  for (let v = 0; v < n; v++) {
    const s = sewn.get(id[v]) ?? sewn.set(id[v], [0, 0, 0, 0, 0]).get(id[v])!;
    for (let k = 0; k < 3; k++) s[k] += cloth[v * 3 + k];
    s[3] = Math.max(s[3], gathered[v]);
    s[4]++;
  }
  for (let v = 0; v < n; v++) {
    const s = sewn.get(id[v])!;
    if (!s[3] || s[4] < 2) continue;
    for (let k = 0; k < 3; k++) cloth[v * 3 + k] = s[k] / s[4];
    gathered[v] = s[3];
  }
  even(cloth, 3, id, sleeve.tris, puff, 0.03);
  // The elbow comes out at the edge of the bracer when the arm bends. Leave it room, and a sleeve beneath as well.
  const room = sleeve.under ? 0.003 : 0.014;
  for (let v = 0; v < n; v++) if (puff[v] > 0) {
    const [t, x, y] = place(v), above = arm.start - t, off = Math.hypot(x, y), least = off > 1e-4 ? radius(t, Math.atan2(y, x)) + lid + room * ease(0, 0.03, above) : 0;
    if (above <= 0 || off >= least) continue;
    const by = puff[v] * (1 - ease(PUFF - 0.02, PUFF, above)) * (least / off - 1), { out, front } = across(arm, t);
    for (let k = 0; k < 3; k++) cloth[v * 3 + k] += by * (out[k] * x + front[k] * y);
  }
  return { held: gathered, puff, id };
}
