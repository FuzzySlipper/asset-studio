/** Garment fitting rules around the solve: seat layers in order before pinning, then
 * keep them clear of hardware, boots and each other afterwards. Every function edits
 * `points` in place. */
import { PointGrid, type SurfaceGrid, coincident, findFork, relaxCreases, spreadLift, vertexNormals, weldedNormals, type Points, type Triangles } from './geometry';

const clamp = (v: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));

export function yRange(points: Points): [number, number] {
  let lo = Infinity, hi = -Infinity;
  for (let i = 1; i < points.length; i += 3) {
    lo = Math.min(lo, points[i]);
    hi = Math.max(hi, points[i]);
  }
  return [lo, hi];
}

/**
 * Tidy where trouser legs part. Four panels meet there, so the cloth pinches, and where the legs touch a little below
 * the seam the gap above looks like a hole. Iron the cloth beside the seam and part the legs in a plain wedge under it.
 */
export function partLegs(points: Points, tris: Triangles, rest: Points, height: number, fixed: ArrayLike<number>): void {
  const parting = findFork(rest, tris);
  if (!parting) return;
  const n = points.length / 3, legs = new Uint8Array(n), edges = new Map<number, number[]>();
  let leg = Uint8Array.from({ length: tris.length / 3 }, (_, t) => {
    const [a, b, c] = [tris[t * 3], tris[t * 3 + 1], tris[t * 3 + 2]];
    return parting.leg[a] || parting.leg[b] || parting.leg[c] || (rest[a * 3] + rest[b * 3] + rest[c * 3] > 0 ? 1 : 2);
  });
  tris.forEach((a, i) => {
    const b = tris[i % 3 === 2 ? i - 2 : i + 1], key = Math.min(a, b) * n + Math.max(a, b);
    edges.set(key, [...(edges.get(key) ?? []), Math.floor(i / 3)]);
  });
  // The settled fork can lie lower than it was cut.
  let fork = Infinity;
  // A crumpled triangle can lie across the middle. It belongs to the leg around it.
  for (let pass = 0; pass < 4; pass++) {
    const votes = new Int8Array(leg.length);
    for (const [a, b] of edges.values()) if (b !== undefined) { votes[a] += leg[b] === 1 ? 1 : -1; votes[b] += leg[a] === 1 ? 1 : -1; }
    leg = leg.map((l, t) => (votes[t] > 0 ? 1 : votes[t] < 0 ? 2 : l));
  }
  tris.forEach((v, i) => { legs[v] |= leg[Math.floor(i / 3)]; });
  legs.forEach((l, v) => { if (l === 3) fork = Math.min(fork, points[v * 3 + 1]); });
  const near = (v: number): boolean => Math.abs(points[v * 3]) < 0.06 * height && Math.abs(points[v * 3 + 1] - fork) < 0.06 * height && !fixed[v];
  const loose = Uint8Array.from(legs, (leg, v) => (leg && leg !== 3 && near(v) ? 1 : 0));
  relaxCreases(points, tris, loose, 30);
  const seam = Array.from(legs.keys()).filter((v) => legs[v] === 3 && near(v)).map((v) => [points[v * 3 + 2], points[v * 3 + 1]]).sort((a, b) => a[0] - b[0]);
  if (seam.length < 2) return;
  const low = Math.min(...seam.map((s) => s[1]));
  for (let v = 0; v < n; v++) {
    if (legs[v] === 3 || !legs[v] || fixed[v] || Math.abs(points[v * 3]) > 0.06 * height || points[v * 3 + 1] < low - 0.22 * height) continue;
    const z = Math.max(seam[0][0], Math.min(seam[seam.length - 1][0], points[v * 3 + 2]));
    const k = Math.max(1, seam.findIndex((s) => s[0] >= z)), [z0, y0] = seam[k - 1], [z1, y1] = seam[k];
    const below = y0 + ((y1 - y0) * (z - z0)) / Math.max(1e-6, z1 - z0) - points[v * 3 + 1];
    if (below <= 0) continue;
    // The wedge fades out slowly towards the knee. Closing sooner leaves a hole between legs that touch.
    const gap = Math.min(0.4 * below, 0.018) * Math.max(0, Math.min(1, (points[v * 3 + 1] - low + 0.22 * height) / (0.16 * height)));
    const side = legs[v] === 1 ? 1 : -1;
    if (side * points[v * 3] < gap) points[v * 3] = side * gap;
  }
  relaxCreases(points, tris, loose, 6);
}

/** Untangle locally stretched collar edges before rest lengths are recorded.
 *
 * When both ends of a short lapel edge land on opposite sides of the shoulder the
 * initial fold spans the body. Share its excess length between the two endpoints and
 * keep UV copies together. Leave seams below the armholes and the free tails untouched. */
export function relaxCoatFolds(points: Points, tris: Triangles, height: number, sleeveless = false): void {
  const yMin = yRange(points)[1] - 0.15 * height;
  const edges: number[] = [];
  for (let t = 0; t < tris.length; t += 3) {
    if ([0, 1, 2].some((k) => points[tris[t + k] * 3 + 1] <= yMin)) continue;
    for (let k = 0; k < 3; k++) edges.push(tris[t + k], tris[t + ((k + 1) % 3)]);
  }
  if (!edges.length) return;
  const group = coincident(points, 1e7);
  // The open armhole has no sleeve to share the load. Shorten the stretched rim
  // before it can pin an unsupported point over the arm.
  const limit = (sleeveless ? 0.021 : 0.033) * height;
  for (let pass = 0; pass < 10; pass++) {
    const move = new Float64Array(points.length);
    const count = new Float64Array(points.length / 3);
    let stretched = false;
    for (let e = 0; e < edges.length; e += 2) {
      const a = edges[e] * 3, b = edges[e + 1] * 3;
      const d = [0, 1, 2].map((c) => points[b + c] - points[a + c]);
      const length = Math.hypot(d[0], d[1], d[2]);
      if (length <= limit) continue;
      stretched = true;
      const ga = group[edges[e]], gb = group[edges[e + 1]];
      count[ga]++;
      count[gb]++;
      for (let c = 0; c < 3; c++) {
        const step = d[c] * 0.45 * (1 - limit / length);
        move[ga * 3 + c] += step;
        move[gb * 3 + c] -= step;
      }
    }
    if (!stretched) break;
    for (let i = 0; i < group.length; i++) {
      const g = group[i];
      for (let c = 0; c < 3; c++) points[i * 3 + c] += move[g * 3 + c] / Math.max(1, count[g]);
    }
  }
}

/** Place the posed shoulder seams in layer order before pinning.
 *
 * A shoulder rotation can put the coat on the inside of the shirt. The nearest-normal
 * contact at that point sometimes pushes the coat further in. Sample the top of the
 * inner panel from above, away from the open neckline. */
export function seatCoatShoulders(coat: Points, shirt: Points, height: number, sleeveless = false): void {
  const top = yRange(shirt)[1];
  const inner: number[] = [];
  for (let i = 0; i < shirt.length; i += 3) if (shirt[i + 1] > top - 0.105 * height) inner.push(i);
  if (!inner.length) return;
  for (let i = 0; i < coat.length; i += 3) {
    const lateral = Math.abs(coat[i]) / height;
    if (lateral <= 0.05 || lateral >= 0.2 || coat[i + 1] <= top - 0.13 * height) continue;
    // A gently rounded upper envelope bridges the spaces between vertices.
    let crest = -Infinity;
    for (const j of inner) {
      const dx = coat[i] - shirt[j], dz = coat[i + 2] - shirt[j + 2];
      crest = Math.max(crest, shirt[j + 1] - (dx * dx + dz * dz) / (0.052 * height));
    }
    const gap = crest + (sleeveless ? 0.01 : 0.014) - coat[i + 1];
    const span = clamp((lateral - 0.05) / 0.035) * clamp((0.2 - lateral) / 0.04);
    // Leave the underside of the sleeve and the front and back panels alone.
    const fade = clamp((coat[i + 1] - top + 0.13 * height) / (0.06 * height)) * clamp((0.069 * height - gap) / (0.03 * height));
    // Let the vest settle onto the shirt as well as lifting buried seams.
    coat[i + 1] += clamp(gap, sleeveless ? -0.014 * height : 0, 0.035 * height) * span * fade;
  }
}

/** Bring a tailored shoulder down to the settled shirt without shrinking the sleeve.
 *
 * A pinned seam can retain both the pattern's ease and the solver's clearance. Average
 * nearby shirt normals so a crease does not draw a scallop into the outer edge. Leave
 * the neckline and arm underside free. */
export function easeShoulderGap(panel: Points, points: Points, normals: Float32Array, height: number, clearance: number, sleeveless: boolean): void {
  if (!points.length || !panel.length || height <= 0) return;
  const grid = new PointGrid(points, 0.03);
  const top = yRange(points)[1];
  const moved: [number, number[]][] = [];
  for (let i = 0; i < panel.length; i += 3) {
    const lateral = Math.abs(panel[i]) / height, drop = (top - panel[i + 1]) / height;
    const weight = clamp((lateral - 0.052) / 0.032) * clamp((0.163 - lateral) / 0.04) * clamp((0.12 - drop) / 0.065);
    if (weight <= 0) continue;
    const near = grid.closest(panel[i], panel[i + 1], panel[i + 2], 0.2, 6);
    if (!near.length) continue;
    const share = near.map((n) => Math.exp(-(((n.distance - near[0].distance) / 0.013) ** 2)));
    const total = share.reduce((a, b) => a + b, 0);
    const out = [0, 0, 0];
    let gap = 0;
    near.forEach(({ id }, k) => {
      const w = share[k] / total;
      let g = 0;
      for (let c = 0; c < 3; c++) {
        out[c] += w * normals[id * 3 + c];
        g += (panel[i + c] - points[id * 3 + c]) * normals[id * 3 + c];
      }
      gap += w * g;
    });
    const l = Math.max(1e-6, Math.hypot(out[0], out[1], out[2]));
    // A facing which lies inside its shirt is corrected by the ordinary layer pass.
    // Only take up excess space over an outward-facing shoulder.
    const pull = clamp(gap - clearance - (sleeveless ? 0.002 : 0.005), 0, 0.012 * height)
      * clamp((out[1] / l + 0.15) / 0.65) * clamp((0.038 * height - near[0].distance) / (0.012 * height));
    if (pull > 0) moved.push([i, out.map((v) => (v / l) * pull * weight)]);
  }
  for (const [i, d] of moved) for (let c = 0; c < 3; c++) panel[i + c] -= d[c];
}

/** Ease a free hem over each posed boot, including split wardrobe pieces. */
export function clearBootCuffs(panel: Points, boots: Points, gap = 0.006, most = 0.032): void {
  const axes = Array.from({ length: 32 }, (_, k) => [Math.cos((k * Math.PI) / 16), Math.sin((k * Math.PI) / 16)]);
  for (const left of [false, true]) {
    const boot: number[] = [];
    let top = -Infinity, bottom = Infinity;
    for (let i = 0; i < boots.length; i += 3) {
      if (boots[i] > 0 !== left) continue;
      boot.push(i);
      top = Math.max(top, boots[i + 1]);
      bottom = Math.min(bottom, boots[i + 1]);
    }
    const ids: number[] = [];
    for (let i = 0; i < panel.length; i += 3) if (panel[i + 1] < top + 0.022 && panel[i] > 0 === left) ids.push(i);
    if (!boot.length || !ids.length) continue;
    // Interpolate the cross-section between height samples. A sloped shaft should
    // follow the shin rather than expand the whole skirt.
    const rows = Math.ceil((top + 0.032 - bottom) / 0.008);
    const hull = Array.from({ length: rows }, (_, r) => {
      const y = bottom + r * 0.008;
      const row = new Float64Array(32).fill(-Infinity);
      for (const i of boot) {
        const fall = (boots[i + 1] - y) ** 2 / 0.045;
        for (let k = 0; k < 32; k++) row[k] = Math.max(row[k], boots[i] * axes[k][0] + boots[i + 2] * axes[k][1] - fall);
      }
      return row;
    });
    for (const i of ids) {
      const t = clamp((panel[i + 1] - bottom) / 0.008, 0, rows - 1.001);
      const lo = Math.floor(t);
      let clearance = -Infinity, dir = 0;
      for (let k = 0; k < 32; k++) {
        const support = hull[lo][k] + (hull[lo + 1][k] - hull[lo][k]) * (t - lo);
        const outside = panel[i] * axes[k][0] + panel[i + 2] * axes[k][1] - support;
        if (outside > clearance) {
          clearance = outside;
          dir = k;
        }
      }
      const lift = clamp(gap - clearance, 0, most) * clamp((top + 0.022 - panel[i + 1]) / 0.022);
      panel[i] += lift * axes[dir][0];
      panel[i + 2] += lift * axes[dir][1];
    }
  }
}

/** Keep outerwear `gap` outside nearby pauldrons or a belt, measured from the spine. */
export function clearHardware(points: Points, tris: Triangles, hardware: Points, gap = 0.01): void {
  const grid = new PointGrid(hardware);
  const need = new Float32Array(points.length / 3);
  let any = false;
  for (let i = 0; i < need.length; i++) {
    const [hit] = grid.closest(points[i * 3], points[i * 3 + 1], points[i * 3 + 2], 0.03);
    if (!hit) continue;
    const reach = Math.hypot(hardware[hit.id * 3], hardware[hit.id * 3 + 2]) + gap;
    need[i] = Math.max(0, reach - Math.hypot(points[i * 3], points[i * 3 + 2]));
    any ||= need[i] > 1e-4;
  }
  if (!any) return;
  spreadLift(need, tris, 4).forEach((lift, i) => {
    const r = Math.max(1e-6, Math.hypot(points[i * 3], points[i * 3 + 2]));
    points[i * 3] *= 1 + lift / r;
    points[i * 3 + 2] *= 1 + lift / r;
  });
}

const BINS = 48;

/** Garments a belt goes around. */
export const UNDER_BELT: ReadonlySet<string> = new Set(['top', 'bottom', 'tabard']);

/** The inner side of a strap that goes around the body: its middle, and its radius all the way round at its lower and
 * upper edge. A buckle only ever stands further out, so it does not count. */
function insideOf(strap: Points) {
  const [low, high] = yRange(strap), middle = (low + high) / 2;
  const box = [0, 2].map((c) => {
    let lo = Infinity, hi = -Infinity;
    for (let i = c; i < strap.length; i += 3) { lo = Math.min(lo, strap[i]); hi = Math.max(hi, strap[i]); }
    return (lo + hi) / 2;
  });
  const turn = (x: number, z: number) => ((Math.atan2(x, z) / (2 * Math.PI) + 1) % 1) * BINS;
  const edges = [0, 1].map((k) => {
    const inner = new Float64Array(BINS).fill(Infinity);
    for (let i = 0; i < strap.length; i += 3) {
      if (strap[i + 1] > middle !== Boolean(k)) continue;
      const x = strap[i] - box[0], z = strap[i + 2] - box[1], bin = Math.round(turn(x, z)) % BINS;
      inner[bin] = Math.min(inner[bin], Math.hypot(x, z));
    }
    return inner.map((r, b) => {
      for (let d = 0; d < BINS / 4; d++) {
        const near = Math.min(inner[(b + d) % BINS], inner[(b - d + BINS) % BINS]);
        if (Number.isFinite(near)) return near;
      }
      return r;
    });
  });
  /** A value given all the way round at both edges, read at one turn and height. */
  const read = (rows: ArrayLike<number>[], u: number, y: number) => {
    const b = Math.floor(u) % BINS, t = u - Math.floor(u), up = clamp((y - low) / Math.max(1e-6, high - low));
    const at = (k: number) => rows[k][b] * (1 - t) + rows[k][(b + 1) % BINS] * t;
    return at(0) * (1 - up) + at(1) * up;
  };
  return { low, high, middle, box, turn, edges, read };
}

/** Wrap a strap around the clothes it is worn over, as they are now. Pulled tight, it bridges the hollows. */
export function wrapStrap(strap: Points, clothes: { points: Points; tris: Triangles }[], gap = 0.0015): Points {
  const { low, high, box, turn, edges, read } = insideOf(strap), out = Float32Array.from(strap);
  // Sleeves hang beside the waist, further out than any cloth under the strap.
  const beyond = Math.max(...edges.flatMap((e) => [...e])) + 0.05;
  const move = edges.map((edge, k) => {
    const y = low + (high - low) * (k ? 0.8 : 0.2), reach = new Float64Array(BINS * 2).fill(-Infinity);
    for (const { points: p, tris } of clothes) for (let f = 0; f < tris.length; f++) {
      const a = tris[f] * 3, b = tris[f % 3 === 2 ? f - 2 : f + 1] * 3, da = p[a + 1] - y, db = p[b + 1] - y;
      if (da * db > 0 || da === db) continue;
      const at = da / (da - db), x = p[a] + (p[b] - p[a]) * at - box[0], z = p[a + 2] + (p[b + 2] - p[a + 2]) * at - box[1];
      if (Math.hypot(x, z) > beyond) continue;
      for (let q = 0; q < reach.length; q++) reach[q] = Math.max(reach[q], x * Math.sin((q * Math.PI) / BINS) + z * Math.cos((q * Math.PI) / BINS));
    }
    return edge.map((r, b) => {
      let to = Infinity;
      for (let q = 0; q < reach.length; q++) {
        const facing = Math.cos((q * Math.PI) / BINS - (b * 2 * Math.PI) / BINS);
        if (facing > 0.2) to = Math.min(to, reach[q] / facing);
      }
      return Number.isFinite(to) && to > 0.03 ? to + gap - r : 0;
    });
  });
  for (let i = 0; i < out.length; i += 3) {
    const x = strap[i] - box[0], z = strap[i + 2] - box[1], k = 1 + read(move, turn(x, z), strap[i + 1]) / Math.max(1e-6, Math.hypot(x, z));
    out[i] = box[0] + x * k;
    out[i + 2] = box[1] + z * k;
  }
  return out;
}

/** Draw cloth in under a strap that goes around the body, and let the pull fade out over `reach` above and below it.
 * Cloth that already lies inside the strap stays where it is. Points marked in `skip`, such as sleeves, are left alone. */
export function drawUnder(points: Points, strap: Points, skip?: Uint8Array, reach = 0.07): void {
  const { low, high, middle, box, turn, edges, read } = insideOf(strap);
  const count = points.length / 3, pull = new Float32Array(count), excess = new Float32Array(count), at = new Float32Array(count);
  const sum = [0, 1].map(() => new Float64Array(BINS)), n = [0, 1].map(() => new Float64Array(BINS));
  for (let v = 0; v < count; v++) {
    const y = points[v * 3 + 1];
    if (skip?.[v] || y < low - reach || y > high + reach) continue;
    const x = points[v * 3] - box[0], z = points[v * 3 + 2] - box[1], b = Math.floor((at[v] = turn(x, z))) % BINS;
    excess[v] = Math.max(0, Math.hypot(x, z) - read(edges, at[v], y) + 0.001);
    for (const k of [0, 1]) if (Math.abs(y - (k ? high : low)) < 0.008) for (let d = -2; d <= 2; d++) {
      sum[k][(b + d + BINS) % BINS] += excess[v];
      n[k][(b + d + BINS) % BINS]++;
    }
  }
  for (let v = 0; v < count; v++) {
    const y = points[v * 3 + 1], off = Math.max(low - y, y - high);
    if (skip?.[v] || off > reach) continue;
    if (off <= 0) { pull[v] = excess[v]; continue; }
    // Beyond the strap the cloth moves by what its edge moved, so it keeps its folds and the shape of the hips.
    const k = y > middle ? 1 : 0, b = Math.floor(at[v]) % BINS, t = at[v] - Math.floor(at[v]), mean = (q: number) => sum[k][q] / Math.max(1, n[k][q]);
    const far = clamp(off / 0.012), f = off / reach;
    pull[v] = (excess[v] * (1 - far) + (mean(b) * (1 - t) + mean((b + 1) % BINS) * t) * far) * (1 - f * f * (3 - 2 * f));
  }
  for (let v = 0; v < pull.length; v++) {
    if (!(pull[v] > 0)) continue;
    const x = points[v * 3] - box[0], z = points[v * 3 + 2] - box[1], k = 1 - pull[v] / Math.hypot(x, z);
    points[v * 3] = box[0] + x * k;
    points[v * 3 + 2] = box[1] + z * k;
  }
}

/** Which points of a garment lie just under a plate or strap. */
export function coveredBy(points: Points, tris: Triangles, hardware: Points): Uint8Array {
  const grid = new PointGrid(hardware);
  const normals = vertexNormals(points, tris);
  const out = new Uint8Array(points.length / 3);
  for (let i = 0; i < out.length; i++) {
    const near = grid.closest(points[i * 3], points[i * 3 + 1], points[i * 3 + 2], 0.024, 4);
    // Plates have thickness, so look at a few points before deciding which side they are on.
    let side = 0;
    for (const { id } of near) for (let c = 0; c < 3; c++) side += (hardware[id * 3 + c] - points[i * 3 + c]) * normals[i * 3 + c];
    out[i] = near.length && side > -0.002 * near.length ? 1 : 0;
  }
  return out;
}

/** The faces of a plate that point away from the body. Contact is signed by the nearest face, so the
 * inner side of a plate would pull cloth in. Faces within reach of a point in `avoid` are left out. */
export function outerFaces(points: Points, tris: Triangles, body: Points, avoid: Points = new Float32Array()): Triangles {
  const grid = new PointGrid(body), kept = new PointGrid(avoid);
  const out: number[] = [];
  for (let t = 0; t < tris.length; t += 3) {
    const [a, b, c] = [tris[t] * 3, tris[t + 1] * 3, tris[t + 2] * 3];
    const at = [0, 1, 2].map((k) => (points[a + k] + points[b + k] + points[c + k]) / 3);
    const [near] = grid.closest(at[0], at[1], at[2], 0.12, 1);
    if (!near) continue;
    const u = [0, 1, 2].map((k) => points[b + k] - points[a + k]), v = [0, 1, 2].map((k) => points[c + k] - points[a + k]);
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    let side = 0;
    for (let k = 0; k < 3; k++) side += n[k] * (at[k] - body[near.id * 3 + k]);
    if (side > 0 && !kept.closest(at[0], at[1], at[2], 0.025, 1).length) out.push(tris[t], tris[t + 1], tris[t + 2]);
  }
  return Uint32Array.from(out);
}

/** Lift a garment along its own outward direction until it clears the plates it is worn over. */
export function liftOver(points: Points, tris: Triangles, hardware: Points, gap: number, detail = 1): void {
  const grid = new PointGrid(hardware);
  for (let pass = 0; pass < 4; pass++) {
    const normals = weldedNormals(points, tris);
    const need = new Float32Array(points.length / 3);
    let any = false;
    for (let i = 0; i < need.length; i++) {
      for (const { id } of grid.closest(points[i * 3], points[i * 3 + 1], points[i * 3 + 2], 0.045, 6)) {
        let out = 0, side = 0;
        for (let c = 0; c < 3; c++) {
          const d = points[i * 3 + c] - hardware[id * 3 + c];
          out += d * normals[i * 3 + c];
          side += d * d;
        }
        // Only a plate that is behind or in the cloth here, not one off to the side.
        if (side - out * out < 0.02 ** 2) need[i] = Math.max(need[i], Math.min(0.045, gap - out));
      }
      any ||= need[i] > 3e-4;
    }
    if (!any) return;
    spreadLift(need, tris, 4 * detail).forEach((lift, i) => {
      for (let c = 0; c < 3; c++) points[i * 3 + c] += lift * normals[i * 3 + c];
    });
  }
}

export interface ContactSurface {
  points: Points;
  normals: Float32Array;
}

/** Points that carry a real surface. Boot tucking removes trouser triangles but keeps
 * their render slots, and such an orphan can mask the closest real point. */
export function contactSurface(points: Points, tris: Triangles): ContactSurface {
  const normals = weldedNormals(points, tris);
  const used = new Uint8Array(points.length / 3);
  for (const v of tris) used[v] = 1;
  const keep: number[] = [];
  for (let i = 0; i < used.length; i++) {
    if (used[i] && Math.hypot(normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2]) > 0.5) keep.push(i);
  }
  const pick = (a: Float32Array) => Float32Array.from(keep.flatMap((i) => [a[i * 3], a[i * 3 + 1], a[i * 3 + 2]]));
  return { points: pick(points), normals: pick(normals) };
}

export function mergeSurfaces(list: ContactSurface[]): ContactSurface {
  const join = (k: keyof ContactSurface) => {
    const out = new Float32Array(list.reduce((n, s) => n + s[k].length, 0));
    let o = 0;
    for (const s of list) {
      out.set(s[k], o);
      o += s[k].length;
    }
    return out;
  };
  return { points: join('points'), normals: join('normals') };
}

function gapTo(inner: ContactSurface, points: Points, i: number, id: number): number {
  let g = 0;
  for (let c = 0; c < 3; c++) g += (points[i * 3 + c] - inner.points[id * 3 + c]) * inner.normals[id * 3 + c];
  return g;
}

/** How many outer vertices sit closer than `minGap` to an inner layer, and by how much at worst (m). */
export function countLayerContacts(outer: Points, tris: Triangles, inner: ContactSurface, minGap: number): [number, number] {
  const grid = new PointGrid(inner.points);
  let count = 0, worst = 0;
  for (const i of new Set(tris)) {
    const [hit] = grid.closest(outer[i * 3], outer[i * 3 + 1], outer[i * 3 + 2], 0.028);
    if (!hit) continue;
    const depth = minGap - gapTo(inner, outer, i, hit.id);
    if (depth > 0.0005) {
      count++;
      worst = Math.max(worst, depth);
    }
  }
  return [count, worst];
}

/** Lift an outer layer clear of everything it is worn over. `detail` is how many triangles each
 * original one was split into, so a lift spreads over the same distance. */
export function clearInnerLayers(outer: Points, tris: Triangles, inner: ContactSurface, clearance: number, folded: boolean, detail = 1): void {
  const grid = new PointGrid(inner.points);
  const n = outer.length / 3;
  const need = new Float32Array(n);
  const from = new Int32Array(n).fill(-1);
  let any = false;
  for (let i = 0; i < n; i++) {
    const [hit] = grid.closest(outer[i * 3], outer[i * 3 + 1], outer[i * 3 + 2], 0.06);
    if (!hit) continue;
    from[i] = hit.id;
    if (hit.distance < 0.036) need[i] = Math.max(0, clearance - gapTo(inner, outer, i, hit.id));
    any ||= need[i] > 1e-4;
  }
  if (!any) return;
  const lift = spreadLift(need, tris, 5 * detail);
  const push = (i: number, id: number, by: number) => {
    for (let c = 0; c < 3; c++) outer[i * 3 + c] += by * inner.normals[id * 3 + c];
  };
  for (let i = 0; i < n; i++) if (from[i] >= 0) push(i, from[i], lift[i]);
  relaxCreases(outer, tris, lift.map((v, i) => (v > 1e-4 && from[i] >= 0 ? 1 : 0)), 2 * detail);
  // Smoothing must never pull the outer shell back behind the inner one. Near a fold
  // the closest inner vertex can change after a lift, so look again a few times.
  for (let pass = 0; pass < (folded ? 4 : 1); pass++) {
    const [reach, goal, trigger] = pass ? [0.028, 0.8, 0.65] : [0.032, 0.85, 0.85];
    for (let i = 0; i < n; i++) {
      const [hit] = grid.closest(outer[i * 3], outer[i * 3 + 1], outer[i * 3 + 2], reach);
      if (!hit) continue;
      const gap = gapTo(inner, outer, i, hit.id);
      if (gap < clearance * trigger) push(i, hit.id, pass ? clamp(clearance * goal - gap, 0, 0.006) : clearance * goal - gap);
    }
  }
}

/** Height of a hem in each direction from the body's axis, erring high where it dips. */
export function hemHeights(hem: ArrayLike<number>[], fallback: number): (x: number, z: number) => number {
  const n = 48, high = new Array<number>(n).fill(-Infinity);
  const at = (x: number, z: number) => (Math.atan2(x, z) / (2 * Math.PI) + 1) * n;
  for (const [x, y, z] of hem as [number, number, number][]) {
    const k = Math.floor(at(x, z)) % n;
    high[k] = Math.max(high[k], y);
  }
  if (!hem.length) return () => fallback;
  // An open front has no hem in some directions. Use the nearest there is.
  const filled = high.map((_, k) => {
    for (let d = 0; ; d++) {
      const y = Math.max(high[(k + d) % n], high[(k - d + n) % n]);
      if (y > -Infinity) return y;
    }
  });
  const smooth = filled.map((y, k) => Math.max(y, filled[(k + 1) % n], filled[(k + n - 1) % n]));
  return (x, z) => {
    const a = at(x, z) - 0.5, k = Math.floor(a), t = a - k;
    return smooth[k % n] * (1 - t) + smooth[(k + 1) % n] * t;
  };
}

/** Settled cloth put back on its original, coarser triangles cuts corners that the fine cloth went round,
 * such as an elbow. Lift those triangles until the body is behind them again. */
export function coverBody(points: Points, tris: Triangles, body: SurfaceGrid, gap = 0.001): void {
  const n = points.length / 3, corners = coincident(points, 2e4);
  for (let pass = 0; pass < 4; pass++) {
    const by = new Float32Array(n), way = new Float32Array(n * 3);
    for (let t = 0; t < tris.length; t += 3) {
      for (const w of [[0.5, 0.5, 0], [0, 0.5, 0.5], [0.5, 0, 0.5], [1 / 3, 1 / 3, 1 / 3]]) {
        const at = [0, 1, 2].map((c) => w[0] * points[tris[t] * 3 + c] + w[1] * points[tris[t + 1] * 3 + c] + w[2] * points[tris[t + 2] * 3 + c]);
        const hit = body.query(at[0], at[1], at[2]), need = hit ? gap - hit.distance : 0;
        if (need <= 0) continue;
        for (let k = 0; k < 3; k++) if (w[k]) {
          const v = corners[tris[t + k]];
          if (need > by[v]) {
            by[v] = need;
            way.set(hit!.normal, v * 3);
          }
        }
      }
    }
    if (!by.some((b) => b > 0)) return;
    for (let v = 0; v < n; v++) for (let c = 0; c < 3; c++) points[v * 3 + c] += by[corners[v]] * way[corners[v] * 3 + c];
  }
}

/** Move the lining inside a hem or cuff with its garment.
 *
 * Each point keeps its place relative to the cloth beside it, turned with that cloth, so the
 * lining stays behind a fold. Points far from any cloth close the opening and move with the rim.
 * `blend` is how many cloth points each one follows: more is smoother, for a piece that lies on top. */
export function followCap(cap: Points, tris: Triangles, before: Points, after: Points, blend = 1): void {
  const grid = new PointGrid(before, 0.03);
  const from = vertexNormals(before, tris), to = vertexNormals(after, tris);
  for (let i = 0; i < cap.length; i += 3) {
    const hits = grid.closest(cap[i], cap[i + 1], cap[i + 2], 0.3, blend), [hit] = hits;
    if (!hit) continue;
    if (hit.distance > 0.03) {
      const near = grid.closest(cap[i], cap[i + 1], cap[i + 2], hit.distance * 1.4, 64);
      for (let c = 0; c < 3; c++) cap[i + c] += near.reduce((s, { id }) => s + after[id * 3 + c] - before[id * 3 + c], 0) / near.length;
      continue;
    }
    const sum = [0, 0, 0];
    let all = 0;
    for (const { id, distance } of hits) {
      const v = id * 3, w = 1 / (distance + 0.002);
      const d = [0, 1, 2].map((c) => cap[i + c] - before[v + c]);
      const p = [from[v], from[v + 1], from[v + 2]], q = [to[v], to[v + 1], to[v + 2]];
      // Shortest turn that takes one normal to the other, applied to the offset.
      const cos = p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
      const axis = [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];
      const along = (axis[0] * d[0] + axis[1] * d[1] + axis[2] * d[2]) / Math.max(0.05, 1 + cos);
      const turn = [axis[1] * d[2] - axis[2] * d[1], axis[2] * d[0] - axis[0] * d[2], axis[0] * d[1] - axis[1] * d[0]];
      for (let c = 0; c < 3; c++) sum[c] += w * (after[v + c] + d[c] * cos + turn[c] + axis[c] * along);
      all += w;
    }
    for (let c = 0; c < 3; c++) cap[i + c] = sum[c] / all;
  }
}
