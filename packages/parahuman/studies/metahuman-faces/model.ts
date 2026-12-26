import { preserveFolds } from '../gnm-anatomy/geometry';
import type { Anatomy, Shape } from './features';

export interface Mesh {
  name: string;
  offset: number;
  count: number;
  map: Uint16Array;
  triangles: Uint32Array;
  uv: Float32Array;
  mobility?: Uint8Array;
  infraorbital?: Uint8Array;
  anatomy?: Anatomy;
}
export const bones = {
  cheekWidth: 'Cheekbone width',
  cheekHeight: 'Cheekbone height',
  cheekDepth: 'Cheekbone projection',
  jawWidth: 'Jaw width',
  chinDepth: 'Chin projection',
  chinLength: 'Chin length',
} as const;
export const lowerPads = { malar: 'Upper cheek', buccal: 'Lower cheek', jowl: 'Jawline' } as const;
export const upperPads = { temple: 'Temple', underEye: 'Under eye', browPad: 'Brow pad' } as const;
export const jawPads = { masseter: 'Masseter', submental: 'Under chin', neckPad: 'Upper neck' } as const;
export const pads = { ...lowerPads, ...upperPads, ...jawPads };
export type Pad = keyof typeof pads;
export const targets = {
  malar: 9,
  buccal: 13,
  jowl: 10,
  temple: 7,
  underEye: 2,
  browPad: 3,
  masseter: 14,
  submental: 19,
  neckPad: 34,
};
// Ranges are bilateral per-side targets in mm unless labelled otherwise.
export const controls = {
  socketSpacing: ['Socket spacing', 4, 'mm'],
  socketHeight: ['Socket height', 4, 'mm'],
  socketDepth: ['Socket depth', 5, 'mm'],
  socketWidth: ['Socket width', 2.5, 'mm'],
  eyeTilt: ['Outer tilt', 9, '°'],
  eyeSize: ['Globe size', 10, '%'],
  lidOpening: ['Lid opening', 1.5, 'mm'],
  browHeight: ['Brow height', 4, 'mm'],
  browDepth: ['Brow ridge', 5, 'mm'],
  skullWidth: ['Cranium width', 7, 'mm'],
  skullHeight: ['Crown height', 10, 'mm'],
  skullBack: ['Back of skull', 10, 'mm'],
  forehead: ['Forehead', 6, 'mm'],
  earHeight: ['Ear height', 6, 'mm'],
  earSize: ['Ear size', 15, '%'],
  earFlare: ['Ear flare', 12, '°'],
  bridge: ['Bridge depth', 4, 'mm'],
  noseWidth: ['Nose width', 3, 'mm'],
  noseLength: ['Nose length', 4, 'mm'],
  noseTip: ['Tip projection', 5, 'mm'],
  tipAngle: ['Tip angle', 12, '°'],
  mouthWidth: ['Mouth width', 5, 'mm'],
  mouthHeight: ['Mouth height', 3, 'mm'],
  muzzle: ['Mouth projection', 4, 'mm'],
  upperLip: ['Upper lip', 30, '%'],
  lowerLip: ['Lower lip', 30, '%'],
} as const;
export type Control = keyof typeof controls;
export type Bone = keyof typeof bones;
export const keys = <T extends object>(v: T) => Object.keys(v) as (keyof T)[];
export type Recipe = Record<Bone | Pad | Control | 'drape', number>;
export const blank: Recipe = {
  ...(Object.fromEntries(keys(controls).map((k) => [k, 0])) as Record<Control, number>),
  cheekWidth: 0,
  cheekHeight: 0,
  cheekDepth: 0,
  jawWidth: 0,
  chinDepth: 0,
  chinLength: 0,
  malar: 0,
  buccal: 0,
  jowl: 0,
  temple: 0,
  underEye: 0,
  browPad: 0,
  drape: 0.75,
  masseter: 0,
  submental: 0,
  neckPad: 0,
};
export const looks: Record<string, Recipe> = {
  'Deep set': {
    ...blank,
    socketSpacing: 1.5,
    socketDepth: 4,
    socketHeight: 1,
    browDepth: 2,
    browHeight: -1,
    bridge: 1.5,
    temple: -1,
  },
  Open: {
    ...blank,
    socketSpacing: 2,
    socketWidth: 1.5,
    socketDepth: -2,
    eyeTilt: 4,
    eyeSize: 5,
    lidOpening: 0.5,
    browHeight: 1.5,
    underEye: 1,
  },
  Long: {
    ...blank,
    skullHeight: 6,
    skullWidth: -3,
    forehead: 2,
    eyeTilt: -3,
    noseLength: 3,
    noseTip: 2,
    mouthHeight: -1,
    chinLength: 3,
    earSize: 7,
  },
  Broad: {
    ...blank,
    skullWidth: 4,
    cheekWidth: 3,
    jawWidth: 4,
    socketSpacing: 2,
    bridge: -1,
    noseWidth: 2,
    mouthWidth: 3,
    lowerLip: 12,
    earFlare: 4,
    temple: 2,
  },
  Sculpted: { ...blank, cheekWidth: 3, cheekHeight: 1.5, cheekDepth: 1.5, jawWidth: 3, chinDepth: 2, buccal: -3 },
  Full: { ...blank, malar: 6, buccal: 10, jowl: 3 },
  Angular: { ...blank, cheekWidth: 3, jawWidth: 6, chinLength: 4, chinDepth: 3, buccal: -4 },
  Soft: { ...blank, cheekWidth: -2, jawWidth: -3, chinLength: -2, malar: 5, buccal: 6, jowl: 2 },
  Settled: { ...blank, malar: -3, buccal: 5, jowl: 9, drape: 1 },
};
export type Fields = Record<Bone | Pad | `${Pad}Fall`, Float32Array>;

// Version 1 stores only the lower face. Preserve that edit exactly and
// give the added regions their unedited values, independent of the UI.
export function loadSettings(text: string, names: string[]) {
  const data = JSON.parse(text);
  const legacy = data?.format === 'studio-face-study/1';
  if (!legacy && data?.format !== 'studio-face-study/2') return;
  const { first, second, recipe } = data;
  if (!names.includes(first) || !names.includes(second) || !recipe) return;
  const next = { ...blank };
  for (const k of keys(blank)) {
    if (legacy && !(k in lowerPads) && !(k in bones) && k !== 'drape') continue;
    const value = recipe[k] ?? (k in jawPads ? 0 : undefined);
    const max = k === 'drape' ? 1 : k in targets ? targets[k as Pad] : k in controls ? controls[k as Control][1] : 6;
    const min = k === 'drape' ? 0 : k in targets ? -Math.round(max / 2) : -max;
    if (!Number.isFinite(value) || value < min || value > max) return;
    next[k] = value;
  }
  return { first, second, recipe: next };
}
export interface Frame {
  name: string;
  base: Float32Array;
  fields: Fields;
  light: Uint8Array;
  shape: Shape;
}
export function skin(mesh: Mesh) {
  const tri = Uint32Array.from(mesh.triangles, (v) => mesh.map[v]);
  const regions = new Uint8Array(mesh.count);
  // Keep the shared neck boundary anchored during crease repair.
  for (const id of mesh.anatomy!.seam) regions[id] = 1;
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
  if (keys(controls).some((k) => r[k])) face.shape(points, r);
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
    const upper = active.some((key) => key in upperPads || key in jawPads);
    // The contact exclusion near the eyelids takes up a larger share
    // of a small under-eye pad. Re-measure its effective response.
    let gain = 1,
      previous = 0;
    for (let pass = 0; pass < (upper ? 6 : 4); pass++) {
      const error = target - tissueMl(model, structure, edited);
      if (Math.abs(error) < 0.015) break;
      if (upper && pass && Math.abs(error - previous) > 0.0001)
        gain = Math.max(0.3, Math.min(4, (gain * previous) / (previous - error)));
      previous = error;
      for (let i = 0; i < edited.length; i++) edited[i] += gain * error * correction[i];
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
