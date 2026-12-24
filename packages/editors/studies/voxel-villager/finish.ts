import { Visibility } from './visibility';
import { Vector3 } from 'three';
import { Part, type Cell, unit } from './voxelize';

// A gentle same-material filter keeps the weave of separate voxel sides from
// reading as cracks. Never average the near and far sides of a thin feature.
export function smoothNormals(cells: Cell[]) {
  const stride = 8;
  const bin = (x: number, y: number, z: number) => (x * 128 + y) * 128 + z;
  const grid = new Map<number, Cell[]>();
  const bucket = (v: number) => Math.floor(v / stride);
  for (const c of cells) {
    const p = c.center;
    const key = bin(bucket(p.x), bucket(p.y), bucket(p.z));
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key)!.push(c);
  }
  return cells.map((c) => {
    const p = c.center;
    const nx = bucket(p.x),
      ny = bucket(p.y),
      nz = bucket(p.z);
    const r = 2 * c.size;
    const sum = c.normal.clone();
    for (let i = nx - 1; i <= nx + 1; i++)
      for (let j = ny - 1; j <= ny + 1; j++)
        for (let k = nz - 1; k <= nz + 1; k++) {
          const neighbors = grid.get(bin(i, j, k));
          if (!neighbors) continue;
          for (const n of neighbors) {
            if (n.part !== c.part) continue;
            const d = p.distanceToSquared(n.center);
            if (d >= r * r) continue;
            sum.addScaledVector(n.normal, (1 - d / (r * r)) * Math.max(0, c.normal.dot(n.normal)));
          }
        }
    return sum.normalize();
  });
}

// Pixel accents for this portrait. A sampled iris can be only two cells high
// and disappears behind the lid, so paint the lid, catchlight and iris together.
export const iris = ['   bbbbb   ', ' bbgdhkdbb ', 'sswgkkkgwss', '  wwggggw  ', '   sssss   '];
export const shades: Record<string, number> = {
  b: 0x422126,
  g: 0x347063,
  w: 0xdcc6af,
  d: 0x1b302c,
  h: 0xfff4e5,
  k: 0x111d21,
  s: 0xa96450,
};
function swatch(rgb: number) {
  return new Vector3(rgb >> 16, (rgb >> 8) & 255, rgb & 255).multiplyScalar(1 / 255);
}
function paint(c: Cell, eyes: Vector3[]) {
  const { x, y, z } = c.center;
  const [r, g, b] = c.color.toArray();
  // The tunic paint wraps cream sleeve pixels onto the side of the fitted bodice.
  if (
    c.part === Part.Cloth &&
    Math.abs(x) > 34 &&
    Math.abs(x) < 55 &&
    y > 273 &&
    y < 315 &&
    r > g &&
    g > b * 0.93
  ) {
    c.color.set(r * 0.2, r * 0.54, r * 0.61);
  } else if (c.part === Part.Cloth && r > g * 1.45 && b > g * 0.79 && c.tunic) {
    // Change the red wool to petrol blue without flattening the painted folds.
    c.color.set(g * 0.7 + b * 0.23, r * 0.83 + g * 0.23, r * 0.91 + b * 0.25);
  }
  if (c.part === Part.Hair) c.color.multiply(new Vector3(0.84, 0.81, 0.93));
  if (c.part === Part.Skin && y < 133) c.color = swatch(0x50322d);
  if (c.size !== 1 || (c.part !== Part.Skin && c.part !== Part.Eye)) return;
  const left = x > 0;
  const eye = eyes[left ? 0 : 1];
  const dx = x - eye.x;
  const dy = y - eye.y;
  if (z - eye.z < 1.5) return;
  const pixel = iris[2 - dy]?.[dx + 5];
  if (pixel && pixel !== ' ') {
    c.color = swatch(shades[pixel]);
    c.part = Part.Eye;
  } else if (c.part === Part.Eye) {
    // At glancing angles the sclera can occupy one extra cell below the painted lid.
    c.color = swatch(0xb77459);
    c.part = Part.Skin;
    c.normal.set(0, 0, 1);
  } else if (c.part === Part.Skin) {
    const blush = Math.exp(-((dx + (left ? -2 : 2)) ** 2 / 29 + (dy + 7) ** 2 / 12));
    c.color.lerp(swatch(0xd6604f), blush * 0.46);
  }
}

export function finish(cells: Cell[], landmarks: Vector3[]) {
  const eyes = landmarks.map((p) =>
    p
      .clone()
      .multiplyScalar(1 / unit)
      .floor()
      .addScalar(0.5),
  );
  cells.forEach((c) => paint(c, eyes));
  const normals = smoothNormals(cells);
  const ao = new Visibility(cells).ambient(normals);
  return cells.map((c, i) => [
    ...c.center.toArray(),
    c.size,
    c.part,
    ...c.color.toArray(),
    ...normals[i].toArray(),
    ao[i],
    ...c.weights,
  ]);
}
