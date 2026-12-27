import { MeshoptSimplifier } from 'meshoptimizer/simplifier';
import { Vector3 } from 'three';
import { faceNormals, regions, type Figure, type Part } from './figure';
import { holdFace, type FaceShape } from './face';
import { Near, weld } from './near';

/** A set of triangles that is thinned on its own. Its cost is in triangles, its error in metres. */
interface Piece {
  name: string;
  part: Part;
  tri: Uint32Array;
  attributes: Float32Array;
  weights: number[];
  lock: Uint8Array;
  flags: ('Regularize' | 'Permissive')[];
  /** Share of the figure, or undefined to be cut to the same loss of shape as the other clothes. */
  share?: number;
  /** How much of the clothes' common loss a piece of this size may take. */
  ease: number;
  /** The greatest loss it can take at all, in metres. */
  most?: number;
  head?: boolean;
}

export interface Thinned {
  part: Part;
  tri: Uint32Array;
  /** This is the part of the skin that moves with the face. */
  head: boolean;
}

export interface PieceReport {
  name: string;
  before: number;
  after: number;
  /** Greatest loss of shape the reducer admits to, in millimetres. */
  lossMm: number;
}

/** What the clothes and the skin below the neck get together. The rest is shared by the features people look at. */
const CLOTHES = 0.55;

/**
 * Creases split a point in two, and a split tears open when thinned. Join them, and remember the
 * shading of each side for afterwards.
 */
function joinCreases(p: Part): { part: Part; shades: number[][]; nor: Float32Array } {
  const { group, first } = weld(p.pos, p.uv), n = first.length, shades = first.map((): number[] => []);
  group.forEach((g, i) => shades[g].push(i));
  const take = <T extends Float32Array | Uint16Array>(a: T, w: number): T => {
    const out = new (a.constructor as new (n: number) => T)(n * w);
    first.forEach((v, i) => out.set(a.subarray(v * w, v * w + w), i * w));
    return out;
  };
  const nor = new Float32Array(3 * n), v = new Vector3();
  shades.forEach((ids, g) => {
    v.set(0, 0, 0);
    for (const i of ids) v.add(new Vector3().fromArray(p.nor, 3 * i));
    v.normalize().toArray(nor, 3 * g);
  });
  const joinedTri = (from: Uint32Array) => {
    const tri: number[] = [];
    for (let t = 0; t < from.length; t += 3) {
      const [a, b, c] = [group[from[t]], group[from[t + 1]], group[from[t + 2]]];
      if (a !== b && b !== c && a !== c) tri.push(a, b, c);
    }
    return Uint32Array.from(tri);
  };
  return {
    part: { ...p, pos: take(p.pos, 3), uv: take(p.uv, 2), nor, col: p.col && take(p.col, 4), tan: undefined, joints: take(p.joints, 4), weights: take(p.weights, 4),
      morphs: new Map([...p.morphs].map(([k, d]) => [k, take(d, 3)])), tri: joinedTri(p.tri), whole: p.whole && joinedTri(p.whole) },
    shades, nor: p.nor,
  };
}

/** Joined creases go back to being creases: each corner takes the original shading that best fits its triangle. */
function splitCreases(original: Part, joined: Part, shades: number[][], tri: Uint32Array): { part: Part; tri: Uint32Array } {
  const { normal } = faceNormals(joined.pos, tri);
  const out = Uint32Array.from(tri, (v, i) => {
    const t = 3 * Math.floor(i / 3);
    let best = shades[v][0], fit = -2;
    for (const s of shades[v]) {
      const d = original.nor[3 * s] * normal[t] + original.nor[3 * s + 1] * normal[t + 1] + original.nor[3 * s + 2] * normal[t + 2];
      if (d > fit + 1e-6) [best, fit] = [s, d];
    }
    return best;
  });
  return { part: original, tri: out };
}

/**
 * Sorts the loose shells of a garment by size. A loss that a coat can bear flattens a button, so the
 * small ones are cut on their own terms.
 */
function bySize(part: Part, scale: number, throat: number): { tri: Uint32Array; ease: number; most?: number; lock?: Uint8Array }[] {
  const whole = part.whole ?? part.tri, { group } = weld(part.pos), up = Uint32Array.from({ length: part.pos.length / 3 }, (_, i) => i), { area } = faceNormals(part.pos, whole);
  const root = (v: number) => {
    while (up[v] !== v) v = up[v] = up[up[v]];
    return v;
  };
  for (let t = 0; t < whole.length; t += 3) for (const k of [1, 2]) up[root(group[whole[t + k]])] = root(group[whole[t]]);
  const sizes = new Map<number, number>(), heights = new Map<number, number>();
  area.forEach((a, t) => {
    const r = root(group[whole[3 * t]]);
    sizes.set(r, (sizes.get(r) ?? 0) + a);
    heights.set(r, (heights.get(r) ?? 0) + (a * (part.pos[3 * whole[3 * t] + 1] + part.pos[3 * whole[3 * t + 1] + 1] + part.pos[3 * whole[3 * t + 2] + 1])) / 3);
  });
  // A patch lying on leather tears through it once it moves further than it stands off. Find such layers,
  // and how far off they are.
  const members = new Map<number, number[]>();
  for (const v of new Set(whole)) {
    const k = root(group[v]), list = members.get(k);
    if (list) list.push(v);
    else members.set(k, [v]);
  }
  const all = new Near(part.pos, 0.006 * scale, new Set(whole)), layers = new Map<number, number>();
  for (const [k, ids] of members) {
    const off: number[] = [];
    for (const i of ids) {
      let near = Infinity, stand = 0;
      all.each(part.pos[3 * i], part.pos[3 * i + 1], part.pos[3 * i + 2], (j) => {
        if (root(group[j]) === k || sizes.get(root(group[j]))! < sizes.get(k)!) return;
        const d = [0, 1, 2].map((c) => part.pos[3 * i + c] - part.pos[3 * j + c]), l = Math.hypot(...d);
        if (l < near) [near, stand] = [l, Math.abs(d[0] * part.nor[3 * j] + d[1] * part.nor[3 * j + 1] + d[2] * part.nor[3 * j + 2])];
      });
      if (near < Infinity) off.push(stand);
    }
    if (off.length > 0.7 * ids.length) layers.set(k, Math.max(0.0003 * scale, 0.5 * off.sort((a, b) => a - b)[off.length >> 1]));
  }
  // The ground under a layer has to hold as still as the layer does.
  const ground = new Float32Array(group.length).fill(Infinity);
  for (const [k, most] of layers) for (const v of members.get(k)!) all.each(part.pos[3 * v], part.pos[3 * v + 1], part.pos[3 * v + 2], (j) => {
    if (!layers.has(root(group[j]))) ground[group[j]] = Math.min(ground[group[j]], most);
  });
  // So do two panels that meet edge to edge: thinned apart, their edges part and light shows between them.
  const edges = new Map<number, number>();
  for (let t = 0; t < whole.length; t += 3) for (const k of [0, 1, 2]) {
    const a = group[whole[t + k]], b = group[whole[t + ((k + 1) % 3)]], key = Math.min(a, b) * group.length + Math.max(a, b);
    edges.set(key, (edges.get(key) ?? 0) + 1);
  }
  const rim = new Set<number>(), seam = 0.0012 * scale;
  for (const [key, n] of edges) if (n === 1) rim.add(Math.floor(key / group.length)).add(key % group.length);
  for (const v of rim) {
    const near: number[] = [], k = root(v);
    let meets = false;
    all.each(part.pos[3 * v], part.pos[3 * v + 1], part.pos[3 * v + 2], (j, d) => {
      if (d > 0.0035 * scale) return;
      near.push(group[j]);
      if (root(group[j]) !== k) meets = true;
    });
    if (!meets) continue;
    for (const g of near) ground[g] = Math.min(ground[g], seam);
    // A small panel, such as the back of a heel, is nearly all seam.
    if (sizes.get(k)! < 0.015 * scale * scale && !layers.has(k)) layers.set(k, seam);
  }
  const below: number[] = [], sides = new Uint8Array(group.length);
  let tightest: number[] = [];
  const sets = new Map<number, number[]>(), flat: { tri: number[]; most: number }[] = [], flatOf = new Map<number, number[]>();
  for (let t = 0; t < part.tri.length; t += 3) {
    // Collars, scarves and hats sit beside the face, where people look: hold them a step and a half tighter.
    const r = root(group[part.tri[t]]), layer = layers.get(r);
    if (layer !== undefined) {
      let tri = flatOf.get(r);
      if (!tri) {
        flatOf.set(r, (tri = []));
        flat.push({ tri, most: layer });
      }
      tri.push(part.tri[t], part.tri[t + 1], part.tri[t + 2]);
      continue;
    }
    const corners = [part.tri[t], part.tri[t + 1], part.tri[t + 2]], under = Math.min(...corners.map((v) => ground[group[v]]));
    for (const v of corners) sides[group[v]] |= under < Infinity ? 1 : 2;
    if (under < Infinity) {
      below.push(...corners);
      tightest.push(under);
      continue;
    }
    const size = sizes.get(r)!, raised = heights.get(r)! / size > throat - 0.08 * scale ? 1.5 : 0;
    const step = Math.min(0, Math.round(Math.log2(Math.sqrt(size) / scale / 0.5))) - raised, set = sets.get(step) ?? [];
    set.push(part.tri[t], part.tri[t + 1], part.tri[t + 2]);
    sets.set(step, set);
  }
  tightest = tightest.sort((a, b) => a - b);
  const lock = Uint8Array.from(group, (g) => (sides[g] === 3 ? 1 : 0));
  return [...(below.length ? [{ tri: Uint32Array.from(below), ease: 0.15, most: tightest[tightest.length >> 1], lock }] : []), ...flat.map(({ tri, most }) => ({ tri: Uint32Array.from(tri), ease: 0.15, most })), ...[...sets].sort((a, b) => b[0] - a[0]).map(([step, tri]) => ({ tri: Uint32Array.from(tri), ease: Math.max(0.28, 2 ** (0.7 * step)), most: (step % 1 ? Math.min(0.0028, 0.045 * 2 ** step) : 0.045 * 2 ** step) * scale, lock }))];
}

function describe(part: Part, figure: Figure, options: { boost?: (i: number) => number; plainUv?: boolean; blinks?: string[] }): { attributes: Float32Array; weights: number[] } {
  // The reducer takes 32 numbers a point. A face with many shapes leaves no room for vertex colour, which skin has none of.
  const colour = part.morphs.size < 8, shapes = [...part.morphs].slice(0, 8);
  const weights = [0.45, 0.45, 0.06, 0.06, 0.06, ...(colour ? [0.25, 0.25, 0.25] : []), 0.52, 0.52, 0.52, ...shapes.flatMap(([n]) => new Array<number>(3).fill(options.blinks?.includes(n) ? 8 : 3))];
  const w = weights.length, n = part.pos.length / 3, attributes = new Float32Array(n * w);
  const bones = figure.inverseBind.map((m) => new Vector3().setFromMatrixPosition(m.clone().invert()));
  for (let i = 0; i < n; i++) {
    let at = i * w;
    if (!options.plainUv) attributes.set(part.uv.subarray(2 * i, 2 * i + 2), at);
    at += 2;
    const f = options.boost?.(i) ?? 1;
    for (let c = 0; c < 3; c++) attributes[at++] = part.nor[3 * i + c] * f;
    if (colour) for (let c = 0; c < 3; c++) attributes[at++] = part.col ? part.col[4 * i + c] : 0;
    // Where the bones that pull a point sit: two points that bend alike agree here.
    for (let k = 0; k < 4; k++) {
      const pull = part.weights[4 * i + k], b = bones[part.joints[4 * i + k]];
      attributes[at] += pull * b.x;
      attributes[at + 1] += pull * b.y;
      attributes[at + 2] += pull * b.z;
    }
    at += 3;
    for (const [, d] of shapes) for (let c = 0; c < 3; c++) attributes[at++] = d[3 * i + c];
  }
  return { attributes, weights };
}

const clamp = (v: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));

/** The features of a face keep their edges: round the eyes, the nose and the mouth. */
function features(part: Part, face: FaceShape, scale: number): (i: number) => number {
  const { eyes, mouth } = face, p = part.pos;
  if (!eyes.length || !mouth) return () => 1;
  const mid = eyes.reduce<number[]>((s, e) => s.map((v, c) => v + e[c] / eyes.length), [0, 0, 0]);
  return (i) => {
    const x = p[3 * i], y = p[3 * i + 1], z = p[3 * i + 2], front = z > mid[2] - 0.01 * scale ? 1 : 0;
    const eye = Math.min(...eyes.map((e) => Math.hypot(x - e[0], y - e[1], z - e[2]))), lip = Math.hypot(x - mouth[0], y - mouth[1]), drop = y - mid[1];
    const nose = Math.abs(x - mid[0]) < 0.024 * scale && drop < 0.01 * scale && drop > -0.05 * scale;
    return 1 + 6 * clamp(1 - (eye / scale - 0.012) / 0.02) + 4 * front * clamp(1 - (lip / scale - 0.02) / 0.02) + (nose ? 3 * front : 0);
  };
}

export async function thin(figure: Figure, parts: Part[], face: FaceShape | undefined, budget: number): Promise<{ pieces: Thinned[]; report: PieceReport[] }> {
  await MeshoptSimplifier.ready;
  const zone = regions(figure), joined = new Map<Part, { original: Part; shades: number[][] }>(), jobs: Piece[] = [], free: Thinned[] = [];
  const hairTotal = parts.filter((p) => p.role === 'hair' && p.material.alphaMode !== 'BLEND').reduce((s, p) => s + p.tri.length / 3, 0);
  const eyeTotal = parts.filter((p) => p.role === 'eye').reduce((s, p) => s + p.tri.length / 3, 0), teethTotal = parts.filter((p) => p.role === 'teeth').reduce((s, p) => s + p.tri.length / 3, 0);
  for (const source of parts) {
    if (!source.tri.length) continue;
    const count = source.tri.length / 3;
    if (source.role === 'body') {
      const owner = (v: number) => {
        let k = 0;
        for (let j = 1; j < 4; j++) if (source.weights[4 * v + j] > source.weights[4 * v + k]) k = j;
        const joint = source.joints[4 * v + k];
        return zone.head.has(joint) ? 0 : zone.hands.has(joint) ? 1 : 2;
      };
      const cut: number[][] = [[], [], []], { group } = weld(source.pos), touched = new Uint8Array(group.length);
      for (let t = 0; t < source.tri.length; t += 3) {
        const v = [source.tri[t], source.tri[t + 1], source.tri[t + 2]];
        let z = Math.min(...v.map(owner));
        const mean = (c: number) => (source.pos[3 * v[0] + c] + source.pos[3 * v[1] + c] + source.pos[3 * v[2] + c]) / 3;
        if (z === 2 && mean(1) > zone.throat && Math.abs(mean(0)) < 0.14 * figure.scale) z = 0;   // the throat goes with the head
        cut[z].push(...v);
        for (const i of v) touched[group[i]] |= 1 << z;
      }
      const headShare = 0.33, held = face ? holdFace(source, face, figure.scale, Math.sqrt(Math.max(1, 4900 / (headShare * budget * 0.74)))) : new Set<number>();
      const heldSpots = new Set([...held].map((i) => group[i]));
      const lock = Uint8Array.from(group, (g) => (touched[g] & (touched[g] - 1) || heldSpots.has(g) ? 1 : 0));
      ['head', 'hands', 'skin'].forEach((name, z) => {
        if (!cut[z].length) return;
        const d = describe(source, figure, { boost: z === 0 && face ? features(source, face, figure.scale) : undefined, blinks: face?.blinks });
        jobs.push({ name, part: source, tri: Uint32Array.from(cut[z]), ...d, lock, flags: ['Regularize'], share: [headShare, 0.085, undefined][z], ease: 0.7, head: z === 0 });
      });
      continue;
    }
    let part = source;
    if (source.role === 'cloth') {
      const j = joinCreases(source);
      part = j.part;
      joined.set(part, { original: source, shades: j.shades });
    }
    const [l, r] = zone.thighs, both = (i: number) => {
      let a = 0, b = 0;
      for (let k = 0; k < 4; k++) {
        if (l.has(part.joints[4 * i + k])) a += part.weights[4 * i + k];
        if (r.has(part.joints[4 * i + k])) b += part.weights[4 * i + k];
      }
      return 1 + 9 * clamp(Math.min(a, b) / 0.2);   // the fold where the legs meet shows every missing point
    };
    const share = source.role === 'hair' ? (source.material.alphaMode === 'BLEND' ? 0.012 : 0.36 * clamp(hairTotal / 6900, 0.1, 1.4) * (count / hairTotal))
      : source.role === 'brow' ? 0.012 : source.role === 'eye' ? (0.016 * count) / eyeTotal : source.role === 'teeth' ? (0.03 * count) / teethTotal : undefined;
    const textured = Boolean(source.material.pbrMetallicRoughness?.baseColorTexture);
    const plan = describe(part, figure, { boost: source.role === 'cloth' ? both : undefined, plainUv: !textured || source.role === 'hair' }), unlocked = new Uint8Array(part.pos.length / 3);
    for (const { tri, ease, most, lock } of source.role === 'cloth' ? bySize(part, figure.scale, zone.throat) : [{ tri: part.tri, ease: 1, most: undefined, lock: undefined }]) jobs.push({
      name: source.name, part, tri, ease, most, ...plan, lock: lock ?? unlocked, flags: textured || source.role === 'hair' ? ['Regularize'] : ['Regularize', 'Permissive'], share,
    });
  }

  const cut = (j: Piece, target: number, error = 1): [Uint32Array, number] => (target * 3 >= j.tri.length ? [j.tri, 0]
    : MeshoptSimplifier.simplifyWithAttributes(j.tri, j.part.pos, 3, j.attributes, j.weights.length, j.weights, j.lock, Math.max(0, Math.floor(target)) * 3, error, j.flags));

  // Hand out the budget by share. What a part has no use for goes back to the others.
  const cloth = jobs.filter((j) => j.share === undefined), clothMax = cloth.reduce((s, j) => s + j.tri.length / 3, 0);
  const claims = [...jobs.filter((j) => j.share !== undefined).map((j) => ({ j: j as Piece | undefined, share: j.share!, most: j.tri.length / 3, get: 0 })), { j: undefined as Piece | undefined, share: cloth.length ? CLOTHES : 0, most: clothMax, get: 0 }];
  let open = claims.filter((c) => c.share > 0), left = budget;
  while (open.length) {
    const sum = open.reduce((s, c) => s + c.share, 0), full = open.filter((c) => c.most <= (left * c.share) / sum);
    for (const c of full.length ? full : open) c.get = full.length ? c.most : Math.floor((left * c.share) / sum);
    if (!full.length) break;
    left -= full.reduce((s, c) => s + c.get, 0);
    open = open.filter((c) => !full.includes(c));
  }

  const done = new Map<Piece, [Uint32Array, number]>();
  for (const c of claims) if (c.j) done.set(c.j, cut(c.j, c.get));
  if (cloth.length) {
    // Clothes: find the one loss of shape, in metres, at which they all fit together.
    const room = claims[claims.length - 1].get, scales = cloth.map((j) => MeshoptSimplifier.getScale(j.part.pos, 3));
    let lo = Math.log(1e-5), hi = Math.log(0.2), best: [Uint32Array, number][] | undefined;
    for (let i = 0; i < 12 && room < clothMax; i++) {
      const mid = (lo + hi) / 2, got = cloth.map((j, k) => cut(j, 0, Math.min(Math.exp(mid) * j.ease, j.most ?? Infinity) / scales[k])), total = got.reduce((s, g) => s + g[0].length / 3, 0);
      if (total <= room) [hi, best] = [mid, got];
      else lo = mid;
      if (total <= room && total > 0.985 * room) break;
    }
    cloth.forEach((j, k) => done.set(j, room >= clothMax ? [j.tri, 0] : best?.[k] ?? cut(j, (room * j.tri.length) / 3 / clothMax)));
  }

  const report: PieceReport[] = [];
  for (const j of jobs) {
    const [tri, error] = done.get(j)!, crease = joined.get(j.part);
    const line = { name: j.name, before: j.tri.length / 3, after: tri.length / 3, lossMm: Math.round(error * MeshoptSimplifier.getScale(j.part.pos, 3) * 1e4) / 10 }, same = crease && report.find((r) => r.name === j.name);
    if (same) Object.assign(same, { before: same.before + line.before, after: same.after + line.after, lossMm: Math.max(same.lossMm, line.lossMm) });
    else report.push(line);
    free.push({ ...(crease ? splitCreases(crease.original, j.part, crease.shades, tri) : { part: j.part, tri }), head: Boolean(j.head) });
  }
  return { pieces: free.filter((p) => p.tri.length), report };
}
