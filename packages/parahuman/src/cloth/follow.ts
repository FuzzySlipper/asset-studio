import { even } from './gather';
import { clearGuard } from './guards';
import { coincident, meanEdge, neighbours, PointGrid, SurfaceGrid, vertexNormals, type Points, type Triangles } from './geometry';

/**
 * Settled cloth has slid from where it was cut. It has to move with the skin it lies over now, or a raised arm
 * would come out through its sleeve. Each point takes the weights of the skin below it, in the pose it settled in.
 */

/** Points that move with bones: up to `PER` of them each. */
export interface Skinned {
  points: Points;
  tris: Triangles;
  bones: Uint16Array;
  weights: Float32Array;
  /** How far each point belongs to a sleeve, 0 to 1. The rest of a garment never moves with an arm that hangs beside it. */
  sleeve?: Float32Array;
}

export const PER = 8;
/** Clothes do not move with this skin: cuffs would open with the fingers, and collars with the jaw. */
const BARE = /^(hand|thumb|index|middle|ring|pinky|foot|ball|bigtoe|littletoe|head|eye|jaw|tongue|FACIAL)/;
const ARM = /^(h_)?(upperarm|lowerarm|elbow|forearm|bicep|armtop|wrist|hand)/, LEG = /^(h_)?(thigh|calf|knee|ankle|foot|ball|glutelow)/;
/** Trunk, an arm or a leg. In a deep fold a sleeve can lie nearer to the ribs than to its own arm. */
const limbOf = (bone: string): number => (ARM.test(bone) ? 1 : LEG.test(bone) ? 3 : 0) + (/_r$/.test(bone) && (ARM.test(bone) || LEG.test(bone)) ? 1 : 0);
/** Within `NEAR` metres cloth goes wholly with the skin below it. From `FAR` on it keeps the weights it was cut with. */
const NEAR = 0.04, FAR = 0.11;
/** Over the shoulder the body of a garment goes with the arm this near to its sleeve, in metres. Under the arm it does not. */
const SEAM = 0.12;
/** Cloth evens out the movement of the skin over about this many metres. */
const EVEN = 0.012;
/** Cloth lies at least this far off the skin, in metres. */
const CLEAR = 0.002;

const ease = (a: number, b: number, x: number): number => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

/** The blended matrix of one point: three columns, then the move. */
function blend(s: Skinned, v: number, mats: ArrayLike<number>, m: Float64Array): void {
  m.fill(0);
  for (let j = v * PER; j < (v + 1) * PER; j++) {
    const w = s.weights[j], at = s.bones[j] * 16;
    if (w) for (let c = 0; c < 4; c++) for (let r = 0; r < 3; r++) m[c * 3 + r] += w * mats[at + c * 4 + r];
  }
}

function pose(s: Skinned, mats: ArrayLike<number>): Points {
  const p = s.points, out = new Float32Array(p.length), m = new Float64Array(12);
  for (let v = 0; v < p.length; v += 3) {
    blend(s, v / 3, mats, m);
    for (let r = 0; r < 3; r++) out[v + r] = m[r] * p[v] + m[3 + r] * p[v + 1] + m[6 + r] * p[v + 2] + m[9 + r];
  }
  return out;
}

/** The points that `mats` would bring to `at`. */
function unpose(s: Skinned, at: Points, mats: ArrayLike<number>): Points {
  const out = s.points.slice(), m = new Float64Array(12);
  for (let v = 0; v < at.length; v += 3) {
    blend(s, v / 3, mats, m);
    const d = [at[v] - m[9], at[v + 1] - m[10], at[v + 2] - m[11]];
    const cross = (a: number, b: number): number[] => [0, 1, 2].map((r) => m[a + ((r + 1) % 3)] * m[b + ((r + 2) % 3)] - m[a + ((r + 2) % 3)] * m[b + ((r + 1) % 3)]);
    const rows = [cross(3, 6), cross(6, 0), cross(0, 3)], det = rows[0][0] * m[0] + rows[0][1] * m[1] + rows[0][2] * m[2];
    if (Math.abs(det) > 1e-6) for (let r = 0; r < 3; r++) out[v + r] = (rows[r][0] * d[0] + rows[r][1] * d[1] + rows[r][2] * d[2]) / det;
  }
  return out;
}

function join(all: readonly Skinned[]): Skinned {
  const sum = (count: (s: Skinned) => number): number => all.reduce((n, s) => n + count(s), 0);
  const out: Skinned = { points: new Float32Array(sum((s) => s.points.length)), tris: new Uint32Array(sum((s) => s.tris.length)), bones: new Uint16Array(sum((s) => s.bones.length)), weights: new Float32Array(sum((s) => s.weights.length)) };
  let v = 0, t = 0;
  for (const s of all) {
    out.points.set(s.points, v * 3);
    out.bones.set(s.bones, v * PER);
    out.weights.set(s.weights, v * PER);
    for (const i of s.tris) out.tris[t++] = i + v;
    v += s.points.length / 3;
  }
  return out;
}

/** Lift large triangles off skin that comes up between their corners. */
function coverSkin(cloth: Points, tris: Triangles, skin: Points, faces: Triangles): void {
  const normals = vertexNormals(skin, faces), used = new Set(faces), id = coincident(cloth, 2e4);
  for (let pass = 0; pass < 3; pass++) {
    const over = new SurfaceGrid(cloth, tris, 0.02), lift = new Map<number, [number, number, number, number]>();
    for (const v of used) {
      const l = Math.hypot(normals[v * 3], normals[v * 3 + 1], normals[v * 3 + 2]) || 1;
      const hit = over.query(skin[v * 3], skin[v * 3 + 1], skin[v * 3 + 2], [normals[v * 3] / l, normals[v * 3 + 1] / l, normals[v * 3 + 2] / l]);
      const need = hit ? hit.distance + 0.5 * CLEAR : 0;
      // Skin beside an opening is not under the cloth.
      if (!hit || need <= 0 || Math.abs(hit.distance) - Math.abs(hit.height) > 0.0005 + 0.1 * Math.abs(hit.distance)) continue;
      for (const c of hit.corners) if ((lift.get(id[c])?.[0] ?? 0) < need) lift.set(id[c], [need, ...hit.normal]);
    }
    if (!lift.size) return;
    for (let v = 0; v < id.length; v++) {
      const by = lift.get(id[v]);
      if (by) for (let c = 0; c < 3; c++) cloth[v * 3 + c] += by[0] * by[c + 1];
    }
  }
}

/**
 * Give settled cloth the weights of the skin it lies over. `mats` are the bone matrices of the pose it settled in,
 * 16 numbers a bone; without them it is taken as it lies in the pose the figure is built in.
 * The cloth keeps its shape in that pose, so its points change with its weights.
 * Over other clothes it moves with those, or the layers would drift apart and show through each other.
 * `sweep` evens the movement out more. `shoulder` is the height of the shoulder joint in the build pose or the settled one.
 */
export function followSkin(cloth: Skinned, skin: Skinned, names: readonly string[], mats: ArrayLike<number> | null, worn: readonly Skinned[] = [], sweep = 1, shoulder = -Infinity): Skinned {
  const n = cloth.points.length / 3, at = mats ? pose(cloth, mats) : cloth.points.slice(), ground = mats ? pose(skin, mats) : skin.points;
  const bare = names.map((b) => BARE.test(b));
  const keeps = Float32Array.from({ length: skin.points.length / 3 }, (_, v) => { let w = 0; for (let j = v * PER; j < (v + 1) * PER; j++) if (bare[skin.bones[j]]) w += skin.weights[j]; return w; });
  const tris: number[] = [];
  for (let t = 0; t < skin.tris.length; t += 3) if ([0, 1, 2].every((k) => keeps[skin.tris[t + k]] < 0.5)) tris.push(skin.tris[t], skin.tris[t + 1], skin.tris[t + 2]);
  const faces = Uint32Array.from(tris);
  // A shoulder seam cut a hair too low would show the skin through it.
  const body = new SurfaceGrid(ground, faces, 0.03);
  clearGuard(at, cloth.tris, body, CLEAR);
  coverSkin(at, cloth.tris, ground, faces);
  const below = worn.length ? join([{ ...skin, points: ground, tris: faces }, ...worn.map((w) => ({ ...w, points: mats ? pose(w, mats) : w.points }))]) : { ...skin, points: ground, tris: faces };
  const close = worn.length ? new SurfaceGrid(below.points, below.tris, 0.03) : body, wide = new SurfaceGrid(below.points, below.tris, 0.03, FAR);
  const limbs = names.map(limbOf), arm = limbs.map((l) => l === 1 || l === 2);
  const armShare = (s: Skinned, v: number): number => { let w = 0; for (let j = v * PER; j < (v + 1) * PER; j++) if (arm[s.bones[j]]) w += s.weights[j]; return w; };
  const beside = cloth.sleeve && below.tris.filter((_, k) => { const t = k - (k % 3); return [0, 1, 2].every((c) => armShare(below, below.tris[t + c]) < 0.75); });
  const closeTrunk = beside && new SurfaceGrid(below.points, beside, 0.03), wideTrunk = beside && new SurfaceGrid(below.points, beside, 0.03, FAR);

  const id = coincident(at, 2e4), count = id.reduce((m, v) => Math.max(m, v + 1), 0), near = neighbours(count, cloth.tris.map((v) => id[v]));
  const rounds = Math.min(24, Math.max(1, Math.round((EVEN / meanEdge(at, cloth.tris)) ** 2 * 2)));
  const even = (values: Float32Array, size: number, times: number, share?: Float32Array): Float32Array => {
    let from: Float32Array = values, to: Float32Array = new Float32Array(values.length);
    for (let r = 0; r < times; r++, [from, to] = [to, from]) for (let v = 0; v < count; v++) {
      const a = near.start[v], b = near.start[v + 1], by = 0.5 * (share ? share[v] : 1);
      for (let c = 0; c < size; c++) {
        let sum = 0;
        for (let k = a; k < b; k++) sum += from[near.ids[k] * size + c];
        to[v * size + c] = b > a ? (1 - by) * from[v * size + c] + (by * sum) / (b - a) : from[v * size + c];
      }
    }
    return from;
  };
  // A fold faces every way. The cloth around it says which skin it lies over.
  const own = vertexNormals(at, cloth.tris), facing = new Float32Array(count * 3);
  // Drop shoulders lie on the arm, so cloth close to the sleeve seam may go with it.
  const apart = new Float32Array(count).fill(cloth.sleeve ? Infinity : 0);
  if (cloth.sleeve) {
    const one = new Uint32Array(count), queue: number[] = [];
    for (let v = 0; v < n; v++) {
      one[id[v]] = v;
      if (cloth.sleeve[v] < 0.25 || !apart[id[v]]) continue;
      apart[id[v]] = 0;
      queue.push(id[v]);
    }
    for (let q = 0; q < queue.length; q++) for (let k = near.start[queue[q]]; k < near.start[queue[q] + 1]; k++) {
      const a = queue[q], b = near.ids[k], d = apart[a] + Math.hypot(at[one[a] * 3] - at[one[b] * 3], at[one[a] * 3 + 1] - at[one[b] * 3 + 1], at[one[a] * 3 + 2] - at[one[b] * 3 + 2]);
      if (d >= apart[b] - 1e-4 || d > SEAM) continue;
      apart[b] = d;
      queue.push(b);
    }
  }
  for (let v = 0; v < n; v++) for (let c = 0; c < 3; c++) facing[id[v] * 3 + c] += own[v * 3 + c];
  const way = even(facing, 3, rounds);

  const old = new Float32Array(5), now = new Float32Array(5);
  const slot = new Map<number, number>();
  for (const s of [cloth, below]) for (let j = 0; j < s.weights.length; j++) if (s.weights[j] > 0 && !slot.has(s.bones[j])) slot.set(s.bones[j], slot.size);
  const B = slot.size, bones = [...slot.keys()], mix = new Float32Array(count * B), done = new Uint8Array(count), free = new Float32Array(count);
  for (let v = 0; v < n; v++) {
    const i = id[v];
    if (done[i]) continue;
    done[i] = 1;
    const l = Math.hypot(way[i * 3], way[i * 3 + 1], way[i * 3 + 2]) || 1, to = [way[i * 3] / l, way[i * 3 + 1] / l, way[i * 3 + 2] / l] as const;
    const trunk = apart[i] > 0.02 + (SEAM - 0.02) * ease(shoulder - 0.1, shoulder - 0.03, at[v * 3 + 1]), near1 = trunk ? closeTrunk! : close, near2 = trunk ? wideTrunk! : wide;
    const hit = near1.query(at[v * 3], at[v * 3 + 1], at[v * 3 + 2], to) ?? near2.query(at[v * 3], at[v * 3 + 1], at[v * 3 + 2], to);
    // What the cut tied to an arm by mistake is left for the cloth around it to fill in.
    const keeps = (j: number): boolean => cloth.weights[j] > 0 && !(trunk && arm[cloth.bones[j]]);
    free[i] = hit ? ease(0.008, 0.035, Math.abs(hit.distance)) : 1;
    let common = 0;
    if (hit) {
      old.fill(0);
      now.fill(0);
      for (let j = v * PER; j < (v + 1) * PER; j++) if (keeps(j)) old[limbs[cloth.bones[j]]] += cloth.weights[j];
      for (let c = 0; c < 3; c++) for (let j = hit.corners[c] * PER; j < (hit.corners[c] + 1) * PER; j++) now[limbs[below.bones[j]]] += hit.shares[c] * below.weights[j];
      for (let l = 0; l < 5; l++) common += Math.min(old[l], now[l]);
    }
    const lost = trunk && armShare(cloth, v) > 0.8;
    const share = hit ? (lost ? 1 : (1 - ease(NEAR, FAR, Math.abs(hit.distance))) * ease(0, 0.2, common)) : 0;
    if (hit) free[i] = Math.max(free[i], 1 - ease(0, 0.2, common));
    for (let j = v * PER; j < (v + 1) * PER; j++) if (keeps(j)) mix[i * B + slot.get(cloth.bones[j])!] += (1 - share) * cloth.weights[j];
    if (hit) for (let c = 0; c < 3; c++) for (let j = hit.corners[c] * PER; j < (hit.corners[c] + 1) * PER; j++) if (below.weights[j]) mix[i * B + slot.get(below.bones[j])!] += share * hit.shares[c] * below.weights[j];
  }
  // Cloth that hangs free crosses from one limb to the next in a wider sweep.
  const smooth = even(even(mix, B, rounds * sweep), B, rounds * 6, even(free, 1, rounds)), out: Skinned = { points: cloth.points, tris: cloth.tris, bones: new Uint16Array(n * PER), weights: new Float32Array(n * PER) };
  for (let v = 0; v < n; v++) {
    const top: [number, number][] = [];
    for (let b = 0; b < B; b++) if (smooth[id[v] * B + b] > 1e-4) top.push([bones[b], smooth[id[v] * B + b]]);
    top.sort((a, b) => b[1] - a[1]).length = Math.min(top.length, PER);
    const total = top.reduce((s, [, w]) => s + w, 0);
    if (!total) for (let j = v * PER; j < (v + 1) * PER; j++) {
      out.bones[j] = cloth.bones[j];
      out.weights[j] = cloth.weights[j];
    }
    top.forEach(([bone, w], j) => { out.bones[v * PER + j] = bone; out.weights[v * PER + j] = w / total; });
  }
  out.points = mats ? unpose(out, at, mats) : at;
  return out;
}

/** Clothes under a coat keep this share of their distance from the skin. All keep the same, so they stay in order. */
const SLACK = 0.15;
/** Within the first of these distances from an edge of the coat (m) the shirt may show, and lies as it did. From the second on it is drawn in. */
const SHOWN = [0.03, 0.08] as const;

/** How far a garment is kept off the clothes under it, in metres, and over how much cloth around it the lift is spread. */
const OFF = 0.0025, LIFT = 0.03;
/** What is further through than this is not covered at all: a sleeve that bulges out of an armhole. Close to an open edge that takes less. */
const DEEP = 0.018, BESIDE = 0.007;

/**
 * Lift a garment off the clothes under it, wherever either comes through the other. Changes `cloth`.
 * Each layer is hung by itself and only kept off the skin after that, so over a shoulder they would cross.
 */
export function coverClothes(cloth: Points, tris: Triangles, beneath: readonly Pick<Skinned, 'points' | 'tris'>[], gap = OFF): void {
  const id = coincident(cloth, 2e4), n = id.length, all = new Float32Array(n).fill(1);
  // Points spread over the clothes beneath, with the way each faces.
  const spots = beneath.flatMap(({ points, tris: t }) => {
    const normals = vertexNormals(points, t), out: number[] = [];
    for (let f = 0; f < t.length; f += 3) for (const s of SPOTS) for (const from of [points, normals]) for (let c = 0; c < 3; c++) out.push(s[0] * from[t[f] * 3 + c] + s[1] * from[t[f + 1] * 3 + c] + s[2] * from[t[f + 2] * 3 + c]);
    return [Float32Array.from(out)];
  });
  const floors = beneath.map((b) => new SurfaceGrid(b.points, b.tris, 0.03)), rim = new PointGrid(edges(cloth, tris), 0.02);
  const far = (x: number, y: number, z: number, by: number): boolean => by > DEEP || (by > BESIDE && rim.closest(x, y, z, 0.02 + by).length > 0);
  const used = new Set(tris), start = cloth.slice();
  for (let pass = 0; pass < 6; pass++) {
    const need = new Float32Array(n * 3), size = new Float32Array(n), over = new SurfaceGrid(cloth, tris, 0.02);
    const lift = (v: number, by: number, way: readonly number[]): void => {
      if (by <= size[v]) return;
      size[v] = by;
      for (let c = 0; c < 3; c++) need[v * 3 + c] = by * way[c];
    };
    for (const v of used) for (const floor of floors) {
      const hit = floor.query(cloth[v * 3], cloth[v * 3 + 1], cloth[v * 3 + 2]);
      // Beside an opening is not under the cloth.
      if (hit && hit.distance < gap && Math.abs(hit.distance) - Math.abs(hit.height) < 0.0005 + 0.1 * Math.abs(hit.distance) && !far(cloth[v * 3], cloth[v * 3 + 1], cloth[v * 3 + 2], -hit.distance)) lift(v, gap - hit.distance, hit.normal);
    }
    for (const p of spots) for (let i = 0; i < p.length; i += 6) {
      const l = Math.hypot(p[i + 3], p[i + 4], p[i + 5]) || 1, hit = over.query(p[i], p[i + 1], p[i + 2], [p[i + 3] / l, p[i + 4] / l, p[i + 5] / l]);
      if (!hit || hit.distance <= -0.5 * gap || Math.abs(hit.distance) - Math.abs(hit.height) > 0.0005 + 0.1 * Math.abs(hit.distance) || far(p[i], p[i + 1], p[i + 2], hit.distance)) continue;
      for (const v of hit.corners) lift(v, hit.distance + 0.6 * gap, hit.normal);
    }
    // Points on both sides of a seam go together.
    const most = new Map<number, number>();
    for (let v = 0; v < n; v++) if (size[v] > (size[most.get(id[v]) ?? -1] ?? 0)) most.set(id[v], v);
    if (!most.size) return;
    for (let v = 0; v < n; v++) { const from = most.get(id[v]); if (from !== undefined) { size[v] = size[from]; for (let c = 0; c < 3; c++) need[v * 3 + c] = need[from * 3 + c]; } }
    const wide = need.slice();
    even(wide, 3, id, tris, all, pass ? 0.5 * LIFT : LIFT, cloth);
    for (let v = 0; v < n; v++) for (let c = 0; c < 3; c++) cloth[v * 3 + c] += size[v] && Math.abs(need[v * 3 + c]) > Math.abs(wide[v * 3 + c]) ? need[v * 3 + c] : wide[v * 3 + c];
    // Nor further than that in all, or a fold that crosses a sleeve is pushed out again and again.
    for (let v = 0; v < n; v++) {
      const by = Math.hypot(cloth[v * 3] - start[v * 3], cloth[v * 3 + 1] - start[v * 3 + 1], cloth[v * 3 + 2] - start[v * 3 + 2]);
      if (by > DEEP + gap) for (let c = 0; c < 3; c++) cloth[v * 3 + c] = start[v * 3 + c] + ((cloth[v * 3 + c] - start[v * 3 + c]) * (DEEP + gap)) / by;
    }
  }
}
/** Where on each triangle to look: its corners, and three places between. */
const SPOTS = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [0.5, 0.5, 0], [0, 0.5, 0.5], [0.5, 0, 0.5], [1 / 3, 1 / 3, 1 / 3]] as const;

/** The same for clothes that move with bones, in the pose they settled in. */
export function keepOver(cloth: Skinned, beneath: readonly Skinned[], mats: ArrayLike<number> | null): Skinned {
  const at = mats ? pose(cloth, mats) : cloth.points.slice();
  coverClothes(at, cloth.tris, beneath.map((b) => ({ tris: b.tris, points: mats ? pose(b, mats) : b.points })));
  return { ...cloth, points: mats ? unpose(cloth, at, mats) : at };
}

/** How far what a garment hides is kept under it, in metres, and how close to its open edges that starts. `MORE` is the most a point moves for a further pose. */
const MORE = 0.006, UNDER = 0.004, OPEN = [0.008, 0.02] as const;

/**
 * Tuck a garment under the one that hides it, in each pose with these bone matrices. The two do not move quite alike, so
 * what is covered with the arms down can come through once they are raised. It never sinks into `skin`, which would
 * show where the garment over it lies too low itself.
 * After the first pose it only moves a little further, for under an arm that turns a small step can be a large one.
 * `above` is a height in the pose the figure is built in, under the arms. Returns the points of `cloth`.
 */
export function tuckUnder(cloth: Skinned, over: Skinned, poses: readonly (ArrayLike<number> | null)[], above = -Infinity, skin?: { grid: SurfaceGrid; tris: Triangles }): Points {
  let now = cloth;
  const id = coincident(cloth.points, 2e4), n = id.length, open = openEdges(over.points, over.tris);
  // Arms change nothing further down.
  const upper = [between(cloth.points, cloth.tris, above), between(over.points, over.tris, above - 0.05)] as const;
  for (const mats of poses) {
    const [tris, lid] = mats ? upper : [cloth.tris, over.tris], mine = new Set(tris), its = [...new Set(lid)];
    const at = mats ? pose(now, mats) : now.points.slice(), roofAt = mats ? pose(over, mats) : over.points, normals = vertexNormals(roofAt, lid);
    const roof = new SurfaceGrid(roofAt, lid, 0.03), rim = new PointGrid(edges(roofAt, over.tris, open), 0.02);
    const hidden = (x: number, y: number, z: number): number => { const [open] = rim.closest(x, y, z, OPEN[1]); return open ? ease(OPEN[0], OPEN[1], open.distance) : 1; };
    const square = (h: { distance: number; height: number }): boolean => Math.abs(h.distance) - Math.abs(h.height) < 0.0005 + 0.1 * Math.abs(h.distance);
    let moved = false;
    for (let pass = 0; pass < 5; pass++) {
      const move = new Float32Array(n), way = new Float32Array(n * 3), free = new Float32Array(n), inner = new SurfaceGrid(at, tris, 0.02);
      const facing = vertexNormals(at, tris);
      const sink = (v: number, by: number, along: readonly number[]): void => {
        if (by <= move[v]) return;
        move[v] = by;
        for (let c = 0; c < 3; c++) way[v * 3 + c] = -by * along[c];
      };
      for (const v of mine) {
        const [x, y, z] = [at[v * 3], at[v * 3 + 1], at[v * 3 + 2]], hit = roof.query(x, y, z);
        if (!hit || !square(hit) || hit.distance > DEEP) continue;
        free[v] = hidden(x, y, z);
        if (hit.distance > -UNDER) sink(v, (hit.distance + UNDER) * free[v], hit.normal);
      }
      // A corner of the outer garment can dip through the middle of a face.
      for (const v of its) {
        const o = v * 3, l = Math.hypot(normals[o], normals[o + 1], normals[o + 2]) || 1, hit = inner.query(roofAt[o], roofAt[o + 1], roofAt[o + 2], [normals[o] / l, normals[o + 1] / l, normals[o + 2] / l]);
        if (!hit || !square(hit) || hit.distance >= 0.5 * UNDER || hit.distance < -DEEP) continue;
        for (const c of hit.corners) if (free[c]) sink(c, (0.6 * UNDER - hit.distance) * free[c], hit.normal);
      }
      // So can a face of either between them.
      for (let t = 0; t < tris.length; t += 3) for (const s of SPOTS.slice(3)) {
        const c = [tris[t], tris[t + 1], tris[t + 2]], [x, y, z] = [0, 1, 2].map((k) => s[0] * at[c[0] * 3 + k] + s[1] * at[c[1] * 3 + k] + s[2] * at[c[2] * 3 + k]);
        if (!c.some((v) => free[v])) continue;
        const f = [0, 1, 2].map((k) => facing[c[0] * 3 + k] + facing[c[1] * 3 + k] + facing[c[2] * 3 + k]), l = Math.hypot(...f) || 1, hit = roof.query(x, y, z, [f[0] / l, f[1] / l, f[2] / l]);
        if (!hit || !square(hit) || hit.distance <= -0.5 * UNDER || hit.distance > DEEP) continue;
        c.forEach((v, k) => { if (s[k] && free[v]) sink(v, (hit.distance + 0.6 * UNDER) * free[v], hit.normal); });
      }
      const most = new Map<number, number>();
      for (let v = 0; v < n; v++) if (move[v] > (move[most.get(id[v]) ?? -1] ?? 0)) most.set(id[v], v);
      if (!most.size) break;
      moved = true;
      for (let v = 0; v < n; v++) { const from = most.get(id[v]); if (from !== undefined) { move[v] = move[from]; for (let c = 0; c < 3; c++) way[v * 3 + c] = way[from * 3 + c]; } }
      const wide = way.slice();
      even(wide, 3, id, tris, free, 0.5 * LIFT, at);
      for (let v = 0; v < n; v++) for (let c = 0; c < 3; c++) at[v * 3 + c] += move[v] && Math.abs(way[v * 3 + c]) > Math.abs(wide[v * 3 + c]) ? way[v * 3 + c] : wide[v * 3 + c];
    }
    if (!moved) continue;
    const to = mats ? unpose(now, at, mats) : at;
    if (now !== cloth || mats) for (let v = 0; v < n; v++) {
      const step = Math.hypot(to[v * 3] - now.points[v * 3], to[v * 3 + 1] - now.points[v * 3 + 1], to[v * 3 + 2] - now.points[v * 3 + 2]);
      if (step > MORE) for (let c = 0; c < 3; c++) to[v * 3 + c] = now.points[v * 3 + c] + (MORE / step) * (to[v * 3 + c] - now.points[v * 3 + c]);
    }
    now = { ...now, points: to };
  }
  const to = now.points;
  if (skin && now !== cloth) {
    // Each point may come back out about as far as it, or one beside it, was tucked. A collar round the neck stays as it was cut.
    const far = (v: number, from: Points): number => Math.hypot(to[v * 3] - from[v * 3], to[v * 3 + 1] - from[v * 3 + 1], to[v * 3 + 2] - from[v * 3 + 2]);
    const was = to.slice(), room = new Float32Array(n);
    for (let t = 0; t < cloth.tris.length; t += 3) {
      const f = cloth.tris.slice(t, t + 3), most = Math.max(...Array.from(f, (v) => far(v, cloth.points)));
      if (most > 0.0005) for (const v of f) room[id[v]] = Math.max(room[id[v]], most + 0.5 * UNDER);
    }
    for (let v = 0; v < n; v++) {
      const hit = far(v, cloth.points) > 0.0005 ? skin.grid.query(to[v * 3], to[v * 3 + 1], to[v * 3 + 2]) : null;
      if (hit && hit.distance < 0.5 * CLEAR) for (let c = 0; c < 3; c++) to[v * 3 + c] += (0.5 * CLEAR - hit.distance) * hit.normal[c];
    }
    coverSkin(to, cloth.tris, skin.grid.points, skin.tris);
    for (let v = 0; v < n; v++) {
      const by = far(v, was), most = room[id[v]];
      if (by > most) for (let c = 0; c < 3; c++) to[v * 3 + c] = was[v * 3 + c] + (most / by) * (to[v * 3 + c] - was[v * 3 + c]);
    }
  }
  return to;
}

/** The most a coat is let out over the shoulders for raised arms, in metres, and where that starts, up from `above`. */
const ROOM = 0.012, RISE = 0.04;

/**
 * Let a garment out over the shoulders, where they come through it in one of these poses. A raised arm draws the shoulder
 * together, and the large faces of a coat would cut across it. `above` is a height in the pose the figure is built in.
 */
export function roomToRaise(cloth: Skinned, beneath: readonly Skinned[], poses: readonly ArrayLike<number>[], above: number): Skinned {
  const near = beneath.map((b) => ({ ...b, tris: between(b.points, b.tris, above, above + 0.17) })).filter((b) => b.tris.length), upper = between(cloth.points, cloth.tris, above - 0.06);
  const first = cloth.points;
  let now = cloth;
  for (const mats of poses) {
    const to = keepOver({ ...now, tris: upper }, near, mats).points, points = now.points.slice();
    for (let v = 0; v < points.length; v += 3) {
      const share = ease(above, above + RISE, first[v + 1]), d = [0, 1, 2].map((c) => points[v + c] + share * (to[v + c] - points[v + c]) - first[v + c]), by = Math.min(1, ROOM / (Math.hypot(...d) || 1));
      if (share) for (let c = 0; c < 3; c++) points[v + c] = first[v + c] + by * d[c];
    }
    now = { ...now, points };
  }
  return now;
}

/** The open edges of a mesh, as pairs of points. */
function openEdges(points: Points, tris: Triangles): number[] {
  const id = coincident(points, 2e4), uses = new Map<number, number>(), out: number[] = [];
  const key = (a: number, b: number): number => Math.min(id[a], id[b]) * 0x4000000 + Math.max(id[a], id[b]);
  const each = (f: (a: number, b: number) => void): void => { for (let t = 0; t < tris.length; t += 3) for (let k = 0; k < 3; k++) f(tris[t + k], tris[t + ((k + 1) % 3)]); };
  each((a, b) => uses.set(key(a, b), (uses.get(key(a, b)) ?? 0) + 1));
  each((a, b) => { if (uses.get(key(a, b)) === 1) out.push(a, b); });
  return out;
}

/** The middles of those edges. */
function edges(points: Points, tris: Triangles, open = openEdges(points, tris)): Points {
  const out = new Float32Array((open.length / 2) * 3);
  for (let k = 0; k < out.length; k++) { const e = (k - (k % 3)) / 3, c = k % 3; out[k] = 0.5 * (points[open[e * 2] * 3 + c] + points[open[e * 2 + 1] * 3 + c]); }
  return out;
}

/** The faces with every corner in a range of heights. */
export const between = (points: Points, tris: Triangles, low: number, high = Infinity): Triangles => tris.filter((_, k) => { const t = k - (k % 3); return [0, 1, 2].every((c) => { const y = points[tris[t + c] * 3 + 1]; return y > low && y < high; }); });

/**
 * Draw a garment in towards the skin where another one hides it. A loose shirt sleeve would swing through the front of
 * the coat over it when the arm comes forward, because the chest of the coat stays behind with the body.
 * Both are bound to the skin already. `lid` is how far off the skin it may come, in metres, or off the clothes in `beneath`
 * where those lie between. Returns the points of `cloth`.
 */
export function drawIn(cloth: Skinned, over: Skinned, skin: Skinned, names: readonly string[], mats: ArrayLike<number> | null, lid: number, beneath: readonly Skinned[] = []): Points {
  const place = (s: Skinned): Points => (mats ? pose(s, mats) : s.points.slice()), at = place(cloth), n = at.length / 3, outer = place(over), ground = place(skin);
  const arm = names.map((b) => limbOf(b) === 1 || limbOf(b) === 2), bare = names.map((b) => BARE.test(b));
  const share = (s: Skinned, v: number, on: readonly boolean[]): number => { let w = 0; for (let j = v * PER; j < (v + 1) * PER; j++) if (on[s.bones[j]]) w += s.weights[j]; return w; };
  const onArm: number[] = [], onBody: number[] = [];
  for (let t = 0; t < skin.tris.length; t += 3) {
    const c = [skin.tris[t], skin.tris[t + 1], skin.tris[t + 2]];
    if (c.some((v) => share(skin, v, bare) >= 0.5)) continue;
    const w = c.reduce((s, v) => s + share(skin, v, arm) / 3, 0);
    if (w > 0.35) onArm.push(...c);
    if (w < 0.65) onBody.push(...c);
  }
  const roof = new SurfaceGrid(outer, over.tris, 0.03, 0.09), rim = new PointGrid(edges(outer, over.tris), SHOWN[1]), arms = new SurfaceGrid(ground, Uint32Array.from(onArm), 0.03, FAR);
  const body = [new SurfaceGrid(ground, Uint32Array.from(onBody), 0.03, FAR), ...beneath.map((s) => new SurfaceGrid(place(s), s.tris, 0.03, FAR))];
  const move = new Float32Array(n * 3), by = new Float32Array(n);
  for (let v = 0; v < n; v++) {
    const [x, y, z] = [at[v * 3], at[v * 3 + 1], at[v * 3 + 2]], cover = roof.query(x, y, z);
    // Deep in the fold under the arm the nearest coat may be its other side, so the side does not count. Beside an open front
    // the nearest coat is its edge, off to one side.
    if (!cover || Math.sqrt(Math.max(0, cover.distance ** 2 - cover.height ** 2)) > 0.005 + 0.3 * Math.abs(cover.distance)) continue;
    const [open] = rim.closest(x, y, z, SHOWN[1]) ?? [];
    by[v] = open ? ease(SHOWN[0], SHOWN[1], open.distance) : 1;
    if (!by[v]) continue;
    const grids = share(cloth, v, arm) > 0.5 ? [arms] : body, hits = grids.map((g) => g.query(x, y, z)), near = hits.reduce((a, h, i) => (h && (a < 0 || h.distance < hits[a]!.distance) ? i : a), -1), hit = hits[near];
    if (!hit || hit.distance <= lid) continue;
    const to = lid + SLACK * (hit.distance - lid);
    for (let c = 0; c < 3; c++) {
      const foot = hit.corners.reduce((s, i, k) => s + hit.shares[k] * grids[near].points[i * 3 + c], 0);
      move[v * 3 + c] = by[v] * (to / hit.distance - 1) * (at[v * 3 + c] - foot);
    }
  }
  if (!by.some((b) => b > 0)) return cloth.points;
  even(move, 3, coincident(at, 2e4), cloth.tris, by, 0.02, at);
  const before = at.slice();
  for (let k = 0; k < at.length; k++) at[k] += move[k];
  clearGuard(at, cloth.tris, new SurfaceGrid(ground, Uint32Array.from([...onBody, ...onArm]), 0.03), CLEAR);
  // Where the coat does not hide it, nothing changes.
  for (let v = 0; v < n; v++) if (!by[v]) for (let c = 0; c < 3; c++) at[v * 3 + c] = before[v * 3 + c];
  return mats ? unpose(cloth, at, mats) : at;
}

/** The arms swung forward by `degrees` from the pose the figure is built in, turned about the shoulder joints. */
export function swingArms(names: readonly string[], joints: readonly (readonly [number, number, number] | null)[], degrees: number): Float32Array {
  const out = new Float32Array(names.length * 16), a = (-degrees * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  names.forEach((name, b) => {
    const limb = limbOf(name), at = limb === 1 || limb === 2 ? joints[limb - 1] : null;
    out.set(at ? [1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, at[1] - c * at[1] + s * at[2], at[2] - s * at[1] - c * at[2], 1] : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], b * 16);
  });
  return out;
}

/** The arms raised to the sides by `degrees`, of which the collar bones take their part. `collars` are the joints those turn about. */
export function raiseArms(names: readonly string[], joints: readonly (readonly [number, number, number] | null)[], collars: readonly (readonly [number, number, number] | null)[], degrees: number): Float32Array {
  const out = new Float32Array(names.length * 16);
  names.forEach((name, b) => {
    const limb = limbOf(name), side = limb === 1 || limb === 2 ? limb - 1 : /^clavicle_l/.test(name) ? 0 : /^clavicle_r/.test(name) ? 1 : -1, arm = joints[side], collar = collars[side];
    // In the plane of the shoulders: a turn, then a move.
    let [c, s, x, y] = [1, 0, 0, 0];
    const turn = (at: readonly [number, number, number], by: number): void => {
      const a = ((side ? -1 : 1) * by * Math.PI) / 180, u = Math.cos(a), v = Math.sin(a), dx = x - at[0], dy = y - at[1];
      [c, s, x, y] = [u * c - v * s, v * c + u * s, at[0] + u * dx - v * dy, at[1] + v * dx + u * dy];
    };
    if (limb && arm) turn(arm, collar ? 0.77 * degrees : degrees);
    if (collar) turn(collar, 0.23 * degrees);
    out.set([c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, x, y, 0, 1], b * 16);
  });
  return out;
}

/** What is under a coat has to stay this far behind it when the arms swing, in metres. */
const BEHIND = 0.004;
/** And the give is spread over this much of the coat around it. */
const WIDE = 0.08;

/**
 * Let the front of a coat go further with the arms where they would come through it, or its back. `swing` are the bone
 * matrices of the pose to try, `side` says which cloth may give: 1 for what faces forward, -1 for what faces back, or all of it
 * from a height up. `inner` is what is worn under the coat.
 * The coat keeps its shape in the pose it settled in.
 */
export function giveWay(over: Skinned, inner: Skinned, names: readonly string[], swing: ArrayLike<number>, side: 1 | -1 | { above: number }, mats: ArrayLike<number> | null): Skinned {
  const n = over.points.length / 3, at = mats ? pose(over, mats) : over.points, below = mats ? pose(inner, mats) : inner.points, id = coincident(at, 2e4);
  const arm = names.map((b) => limbOf(b) === 1 || limbOf(b) === 2), normals = vertexNormals(at, over.tris), roof = new SurfaceGrid(at, over.tris, 0.03, 0.09), floor = new SurfaceGrid(below, inner.tris, 0.03, 0.09), after = pose(inner, swing);
  const square = (h: { distance: number; height: number }): boolean => Math.sqrt(Math.max(0, h.distance ** 2 - h.height ** 2)) < 0.003 + 0.3 * Math.abs(h.distance);
  const ahead = (v: number): boolean => typeof side === 'object' ? at[v * 3 + 1] > side.above : side * normals[v * 3 + 2] > 0.3 * (Math.hypot(normals[v * 3], normals[v * 3 + 1], normals[v * 3 + 2]) || 1);
  const hidden: number[] = [];
  for (let v = 0; v < below.length / 3; v++) {
    let w = 0;
    for (let j = v * PER; j < (v + 1) * PER; j++) if (arm[inner.bones[j]]) w += inner.weights[j];
    const hit = w > 0.2 ? roof.query(below[v * 3], below[v * 3 + 1], below[v * 3 + 2]) : null;
    if (hit && square(hit) && (hit.distance < 0 || w > 0.6)) hidden.push(v);
  }
  const reaches = (cloth: Points): { corners: readonly number[]; by: number }[] => {
    const sheet = new SurfaceGrid(cloth, over.tris, 0.015, 0.04), out: { corners: readonly number[]; by: number }[] = [];
    for (const v of hidden) {
      const hit = sheet.query(after[v * 3], after[v * 3 + 1], after[v * 3 + 2]);
      if (hit && hit.distance > -BEHIND && square(hit) && hit.corners.every(ahead)) out.push({ corners: hit.corners, by: ease(-2 * BEHIND, 3 * BEHIND, hit.distance) });
    }
    return out;
  };
  let through = reaches(pose(over, swing));
  if (!through.length) return over;

  // How the coat would move if it went with what is under it, evened out.
  const slot = new Map<number, number>();
  for (const s of [over, inner]) for (let j = 0; j < s.weights.length; j++) if (s.weights[j] > 0 && !slot.has(s.bones[j])) slot.set(s.bones[j], slot.size);
  const B = slot.size, bones = [...slot.keys()], own = new Float32Array(n * B), goal = new Float32Array(n * B), near = new Float32Array(n), spots = new PointGrid(Float32Array.from([...new Set(through.map(({ corners }) => corners[0]))].flatMap((v) => [0, 1, 2].map((c) => at[v * 3 + c]))), 0.05);
  for (let v = 0; v < n; v++) {
    for (let j = v * PER; j < (v + 1) * PER; j++) if (over.weights[j] > 0) own[v * B + slot.get(over.bones[j])!] += over.weights[j];
    const spot = spots.closest(at[v * 3], at[v * 3 + 1], at[v * 3 + 2], 2 * WIDE)[0], hit = spot ? floor.query(at[v * 3], at[v * 3 + 1], at[v * 3 + 2]) : null;
    if (spot) near[v] = 1 - ease(WIDE, 2 * WIDE, spot.distance);
    if (hit) hit.corners.forEach((c, k) => { for (let j = c * PER; j < (c + 1) * PER; j++) if (inner.weights[j] > 0) goal[v * B + slot.get(inner.bones[j])!] += hit.shares[k] * inner.weights[j]; });
    else goal.set(own.subarray(v * B, (v + 1) * B), v * B);
  }
  even(goal, B, id, over.tris, near, 0.03, at);
  const give = new Float32Array(n);
  let now = over;
  for (let pass = 0; pass < 6 && through.length; pass++) {
    const more = new Float32Array(n);
    for (const { corners, by } of through) for (const c of corners) more[c] = Math.max(more[c], by);
    even(more, 1, id, over.tris, near, 0.5 * WIDE, at);
    now = { ...over, bones: new Uint16Array(n * PER), weights: new Float32Array(n * PER) };
    for (let v = 0; v < n; v++) {
      give[v] = Math.min(1, give[v] + more[v]);
      if (!give[v]) {
        now.bones.set(over.bones.subarray(v * PER, (v + 1) * PER), v * PER);
        now.weights.set(over.weights.subarray(v * PER, (v + 1) * PER), v * PER);
        continue;
      }
      const top: [number, number][] = [];
      for (let b = 0; b < B; b++) { const w = own[v * B + b] + give[v] * (goal[v * B + b] - own[v * B + b]); if (w > 1e-4) top.push([bones[b], w]); }
      top.sort((a, b) => b[1] - a[1]).length = Math.min(top.length, PER);
      const total = top.reduce((s, [, w]) => s + w, 0) || 1;
      top.forEach(([bone, w], j) => { now.bones[v * PER + j] = bone; now.weights[v * PER + j] = w / total; });
    }
    now.points = mats ? unpose(now, at, mats) : at;
    through = reaches(pose(now, swing));
  }
  return now;
}
