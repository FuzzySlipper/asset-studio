import { clearGuard } from './guards';
import { coincident, meanEdge, neighbours, SurfaceGrid, vertexNormals, type Points, type Triangles } from './geometry';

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
  const close = worn.length ? new SurfaceGrid(below.points, below.tris, 0.03) : body, wide = new SurfaceGrid(below.points, below.tris, FAR);
  const limbs = names.map(limbOf), arm = limbs.map((l) => l === 1 || l === 2);
  const armShare = (s: Skinned, v: number): number => { let w = 0; for (let j = v * PER; j < (v + 1) * PER; j++) if (arm[s.bones[j]]) w += s.weights[j]; return w; };
  const beside = cloth.sleeve && below.tris.filter((_, k) => { const t = k - (k % 3); return [0, 1, 2].every((c) => armShare(below, below.tris[t + c]) < 0.75); });
  const closeTrunk = beside && new SurfaceGrid(below.points, beside, 0.03), wideTrunk = beside && new SurfaceGrid(below.points, beside, FAR);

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
