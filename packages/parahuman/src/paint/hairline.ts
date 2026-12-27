/** Where the hair that grows on a head begins, read off the layer that covers the scalp under it. */
import type { Vec3 } from './types';

/** The rim of a cap, in order round the middle of it. Null if the mesh has none. */
export function rimOf(positions: ArrayLike<number>, index: ArrayLike<number>): Vec3[] | null {
  // The seam up the back has its points twice, and is no rim.
  const ids = new Map<string, number>(), spots: Vec3[] = [], weld: number[] = [];
  for (let i = 0; i < positions.length; i += 3) {
    const p: Vec3 = [positions[i], positions[i + 1], positions[i + 2]], key = p.map((v) => Math.round(v * 1e5)).join();
    if (!ids.has(key)) {
      ids.set(key, spots.length);
      spots.push(p);
    }
    weld.push(ids.get(key)!);
  }
  const sides = new Map<string, [number, number, number]>();
  for (let t = 0; t < index.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = weld[index[t + e]], b = weld[index[t + ((e + 1) % 3)]], key = a < b ? `${a},${b}` : `${b},${a}`;
    if (a !== b) sides.set(key, [a, b, (sides.get(key)?.[2] ?? 0) + 1]);
  }
  // Rows of the cap may end on the same spot. Triangles folded flat there count an edge twice more.
  const next = new Map<number, number[]>();
  for (const [a, b, n] of sides.values()) if (n % 2) for (const [from, to] of [[a, b], [b, a]]) next.set(from, [...(next.get(from) ?? []), to]);
  // The cap may be open at the crown as well. The hairline is the widest rim.
  let rim: Vec3[] = [], widest = 0;
  const seen = new Set<number>();
  for (const start of next.keys()) {
    const loop: number[] = [], todo = [start];
    while (todo.length) {
      const i = todo.pop()!;
      if (seen.has(i)) continue;
      seen.add(i);
      loop.push(i);
      todo.push(...next.get(i)!);
    }
    const points = loop.map((i) => spots[i]), wide = across(points, 0)[1] + across(points, 2)[1];
    if (wide > widest) [rim, widest] = [points, wide];
  }
  if (rim.length < 8) return null;
  const x = across(rim, 0)[0], z = across(rim, 2)[0];
  return rim.sort((p, q) => Math.atan2(p[0] - x, p[2] - z) - Math.atan2(q[0] - x, q[2] - z));
}

/** The middle and the width from side to side (0) or from front to back (2). */
function across(points: readonly Vec3[], d: 0 | 2): [number, number] {
  let lo = Infinity, hi = -Infinity;
  for (const p of points) {
    lo = Math.min(lo, p[d]);
    hi = Math.max(hi, p[d]);
  }
  return [(lo + hi) / 2, hi - lo];
}

/** Metres behind the rim for any point on the head. Below the rim it is negative. */
export function behindRim(rim: readonly Vec3[]): (p: ArrayLike<number>) => number {
  const x = across(rim, 0)[0], z = across(rim, 2)[0], n = rim.length;
  const parts = rim.map((a, i) => {
    const b = rim[(i + 1) % n], d: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const from = Math.atan2(a[0] - x, a[2] - z), wide = Math.atan2(b[0] - x, b[2] - z) - from;
    return { a, d, from, wide: wide < 0 ? wide + 2 * Math.PI : wide, long: d[0] ** 2 + d[1] ** 2 + d[2] ** 2 || 1 };
  });
  return (p) => {
    const turn = Math.atan2(p[0] - x, p[2] - z);
    let near = Infinity, over = Infinity;
    for (const { a, d, from, wide, long } of parts) {
      const px = p[0] - a[0], py = p[1] - a[1], pz = p[2] - a[2], f = Math.min(1, Math.max(0, (px * d[0] + py * d[1] + pz * d[2]) / long));
      near = Math.min(near, Math.hypot(px - f * d[0], py - f * d[1], pz - f * d[2]));
      // How high the rim is on this side of the head.
      const on = turn < from ? turn - from + 2 * Math.PI : turn - from;
      if (on <= wide && wide > 0) over = a[1] + (d[1] * on) / wide;
    }
    return p[1] > over ? near : -near;
  };
}
