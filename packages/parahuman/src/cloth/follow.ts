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

/** Points on the open edges of a mesh. */
function edges(points: Points, tris: Triangles): Points {
  const id = coincident(points, 2e4), uses = new Map<string, number>(), at: number[] = [];
  const key = (a: number, b: number): string => (id[a] < id[b] ? `${id[a]}:${id[b]}` : `${id[b]}:${id[a]}`);
  const each = (f: (a: number, b: number) => void): void => { for (let t = 0; t < tris.length; t += 3) for (let k = 0; k < 3; k++) f(tris[t + k], tris[t + ((k + 1) % 3)]); };
  each((a, b) => uses.set(key(a, b), (uses.get(key(a, b)) ?? 0) + 1));
  each((a, b) => { if (uses.get(key(a, b)) === 1) for (let c = 0; c < 3; c++) at.push(0.5 * (points[a * 3 + c] + points[b * 3 + c])); });
  return Float32Array.from(at);
}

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

/** What is under a coat has to stay this far behind it when the arms swing, in metres. */
const BEHIND = 0.004;
/** And the give is spread over this much of the coat around it. */
const WIDE = 0.08;

/**
 * Let the front of a coat go further with the arms where they would come through it, or its back. `swing` are the bone
 * matrices of the pose to try, `side` is 1 for the front and -1 for the back, `inner` what is worn under the coat.
 * The coat keeps its shape in the pose it settled in.
 */
export function giveWay(over: Skinned, inner: Skinned, names: readonly string[], swing: ArrayLike<number>, side: 1 | -1, mats: ArrayLike<number> | null): Skinned {
  const n = over.points.length / 3, at = mats ? pose(over, mats) : over.points, below = mats ? pose(inner, mats) : inner.points, id = coincident(at, 2e4);
  const arm = names.map((b) => limbOf(b) === 1 || limbOf(b) === 2), normals = vertexNormals(at, over.tris), roof = new SurfaceGrid(at, over.tris, 0.03, 0.09), floor = new SurfaceGrid(below, inner.tris, 0.03, 0.09), after = pose(inner, swing);
  const square = (h: { distance: number; height: number }): boolean => Math.sqrt(Math.max(0, h.distance ** 2 - h.height ** 2)) < 0.003 + 0.3 * Math.abs(h.distance);
  const ahead = (v: number): boolean => side * normals[v * 3 + 2] > 0.3 * (Math.hypot(normals[v * 3], normals[v * 3 + 1], normals[v * 3 + 2]) || 1);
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
