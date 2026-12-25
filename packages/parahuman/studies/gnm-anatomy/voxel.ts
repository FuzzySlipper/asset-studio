import { Vector3 } from 'three';
export const cellIndex = (i: number, j: number, k: number) => i + 128 * j + 16384 * k;

// Rasterize the closed surface into columns and pair successive intersections.
// Each muscle gets its own pass. Touching heads need not share vertices.
export function fill(
  origin: Vector3,
  pitch: number,
  draw: (emit: (a: Vector3, b: Vector3, c: Vector3) => void) => void,
) {
  const columns = new Map<number, number[]>();
  const grid = (p: Vector3) => p.clone().sub(origin).divideScalar(pitch).addScalar(-0.5);
  draw((p, q, r) => {
    const a = grid(p),
      b = grid(q),
      c = grid(r);
    const x0 = Math.max(0, Math.ceil(Math.min(a.x, b.x, c.x)));
    const x1 = Math.min(126, Math.floor(Math.max(a.x, b.x, c.x)));
    const y0 = Math.max(0, Math.ceil(Math.min(a.y, b.y, c.y)));
    const y1 = Math.min(126, Math.floor(Math.max(a.y, b.y, c.y)));
    b.sub(a);
    c.sub(a);
    const d = b.x * c.y - b.y * c.x;
    if (!d) return;
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++) {
        const u = ((x - a.x) * c.y - (y - a.y) * c.x) / d;
        const v = ((y - a.y) * b.x - (x - a.x) * b.y) / d;
        if (u < 0 || v < 0 || u + v > 1) continue;
        const id = cellIndex(x, y, 0);
        if (!columns.has(id)) columns.set(id, []);
        columns.get(id)!.push(a.z + b.z * u + c.z * v);
      }
  });
  const inside = new Set<number>();
  for (const [id, depths] of columns) {
    depths.sort((a, b) => a - b);
    for (let k = 1; k < depths.length; k += 2) {
      for (let z = Math.max(0, Math.ceil(depths[k - 1])); z < depths[k] && z < 127; z++) inside.add(id + z * 16384);
    }
  }
  return inside;
}
