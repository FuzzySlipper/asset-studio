import { preserveFolds } from '../gnm-anatomy/geometry';

export interface Mesh {
  name: string;
  offset: number;
  count: number;
  map: Uint16Array;
  triangles: Uint32Array;
  uv: Float32Array;
  mobility?: Uint8Array;
}
export const bones = {
  cheekWidth: 'Cheekbone width',
  cheekHeight: 'Cheekbone height',
  cheekDepth: 'Cheekbone projection',
  jawWidth: 'Jaw width',
  chinDepth: 'Chin projection',
  chinLength: 'Chin length',
} as const;
export const pads = { malar: 'Upper cheek', buccal: 'Lower cheek', jowl: 'Jawline' } as const;
export type Pad = keyof typeof pads;
export const targets = { malar: 9, buccal: 13, jowl: 10 };
export type Bone = keyof typeof bones;
export const keys = <T extends object>(v: T) => Object.keys(v) as (keyof T)[];
export type Recipe = Record<Bone | Pad | 'drape', number>;
export const blank: Recipe = {
  cheekWidth: 0,
  cheekHeight: 0,
  cheekDepth: 0,
  jawWidth: 0,
  chinDepth: 0,
  chinLength: 0,
  malar: 0,
  buccal: 0,
  jowl: 0,
  drape: 0.75,
};
export const looks: Record<string, Recipe> = {
  Sculpted: { ...blank, cheekWidth: 3, cheekHeight: 1.5, cheekDepth: 1.5, jawWidth: 3, chinDepth: 2, buccal: -3 },
  Full: { ...blank, malar: 6, buccal: 10, jowl: 3 },
  Angular: { ...blank, cheekWidth: 3, jawWidth: 6, chinLength: 4, chinDepth: 3, buccal: -4 },
  Soft: { ...blank, cheekWidth: -2, jawWidth: -3, chinLength: -2, malar: 5, buccal: 6, jowl: 2 },
  Settled: { ...blank, malar: -3, buccal: 5, jowl: 9, drape: 1 },
};
export type Fields = Record<Bone | Pad | `${Pad}Fall`, Float32Array>;
export interface Frame {
  name: string;
  base: Float32Array;
  fields: Fields;
  light: Uint8Array;
}
export function skin(mesh: Mesh) {
  const tri = Uint32Array.from(mesh.triangles, (v) => mesh.map[v]);
  const regions = new Uint8Array(mesh.count);
  return { tri, regions, offset: 3 * mesh.offset, end: 3 * (mesh.offset + mesh.count) };
}
export type Skin = ReturnType<typeof skin>;

// Millimetres, in the head identity's coordinate system. Unit fields
// include the corresponding joint translation for structural changes.
export function evaluate(model: Skin, face: Frame, r: Recipe) {
  const { tri, regions, offset, end } = model;
  const points = face.base.slice();
  const edited = points.subarray(offset, end);
  const original = face.base.subarray(offset, end);
  const add = (field: Float32Array, value: number) => {
    if (value) for (let i = 0; i < field.length; i++) points[i] += field[i] * value;
  };
  for (const key of keys(bones)) add(face.fields[key], r[key]);
  const structure = edited.slice();
  const active = keys(pads).filter((key) => r[key] !== 0);
  if (active.length) {
    const target = 2 * active.reduce((n, key) => n + r[key], 0);
    const total = 2 * active.reduce((n, key) => n + Math.abs(r[key]), 0);
    // The same recipe can sweep different volumes on a wider jaw. Spread
    // the correction across the active pads, including opposing edits
    // (e.g. thinner upper cheeks and heavier jowls with zero net growth).
    const correction = new Float32Array(edited.length);
    for (const key of active) {
      const field = face.fields[key];
      add(field, r[key]);
      add(face.fields[(key + 'Fall') as `${Pad}Fall`], Math.max(r[key], 0) * r.drape);
      for (let i = 0; i < edited.length; i++) correction[i] += (field[i + offset] * Math.abs(r[key])) / total;
    }
    for (let pass = 0; pass < 4; pass++) {
      const error = target - tissueMl(model, structure, edited);
      if (Math.abs(error) < 0.015) break;
      for (let i = 0; i < edited.length; i++) edited[i] += error * correction[i];
    }
  }
  preserveFolds({ skinTri: tri, regions, basePositions: original, bones: [] }, edited, 24);
  return { points, structure, edited };
}

export function tissueMl(model: Skin, from: Float32Array, to: Float32Array) {
  // Signed tetrahedral volumes in mm³. Unchanged faces and the open
  // neck cap cancel in the difference.
  function det(p: Float32Array, a: number, b: number, c: number) {
    return (
      p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) +
      p[a + 1] * (p[b + 2] * p[c] - p[b] * p[c + 2]) +
      p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c])
    );
  }
  const fixed = (i: number) => from[i] === to[i] && from[i + 1] === to[i + 1] && from[i + 2] === to[i + 2];
  let sum = 0;
  for (let i = 0; i < model.tri.length; i += 3) {
    const a = model.tri[i] * 3,
      b = model.tri[i + 1] * 3,
      c = model.tri[i + 2] * 3;
    if (!fixed(a) || !fixed(b) || !fixed(c)) sum += det(to, a, b, c) - det(from, a, b, c);
  }
  return sum / 6000;
}
