// Authoring-only registration and texture packing. The host keeps the
// installed DNA and Oodle payloads, never the game.
import { execFileSync } from 'node:child_process';
import { writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Matrix4, Quaternion, Vector3 } from 'three';
import { decodePng, toRgb } from '../../src/skin/png';
import { loadSource } from '../gnm-anatomy/library';
import { vector, smooth } from '../gnm-anatomy/geometry';
import { skin, type Mesh } from './model';

type Mask = [number, number][];
interface Masks {
  body_blend: Mask;
  body_fit: Mask;
}
interface Maps {
  color: Uint8Array;
  normal: Uint8Array;
}

// Find a single similarity transform for the frame, independent of the
// chosen face or muscle edits. Fit only the rigid part of the head. Include
// the teeth, eyeballs and pivots in the same transform at evaluation time.
function fit(reference: Float32Array, x: Float32Array, region: Mask) {
  const center = (p: Float32Array) => {
    const c = new Vector3();
    let total = 0;
    for (const [i, w] of region) {
      c.addScaledVector(vector(p, i), w);
      total += w;
    }
    return c.divideScalar(total);
  };
  const c0 = center(reference),
    c = center(x);
  const cov = Array.from({ length: 3 }, () => [0, 0, 0]);
  let variance = 0;
  for (const [i, w] of region) {
    const a = vector(reference, i).sub(c0),
      b = vector(x, i).sub(c);
    variance += w * a.lengthSq();
    for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) cov[j][k] += w * a.getComponent(j) * b.getComponent(k);
  }
  // Dominant quaternion of Horn's symmetric absolute orientation matrix.
  const [[a, b, d], [e, f, g], [h, j, k]] = cov;
  const m = [
    [a + f + k, g - j, h - d, b - e],
    [g - j, a - f - k, b + e, h + d],
    [h - d, b + e, f - a - k, g + j],
    [b - e, h + d, g + j, k - a - f],
  ];
  let q = [1, 0, 0, 0],
    value = 0;
  for (let iter = 0; iter < 32; iter++) {
    const next = m.map((row, r) => row.reduce((s, v, col) => s + v * q[col], variance * q[r]));
    value = Math.hypot(...next);
    q = next.map((v) => v / value);
  }
  const scale = (value - variance) / variance;
  const rotation = new Quaternion(q[1], q[2], q[3], q[0]);
  const translation = c.clone().sub(c0.applyQuaternion(rotation).multiplyScalar(scale));
  return new Matrix4()
    .compose(translation, rotation, new Vector3().setScalar(scale))
    .multiply(new Matrix4().makeTranslation(0, 1470, 0))
    .toArray();
}

const size = 1024;
const atlasWidth = 2 * size;
function bodyTile(data: Uint8Array) {
  // Average each 2 × 2 source footprint and swizzle BGRA to RGB.
  const out = new Uint8Array(size * size * 3);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++)
      for (let k = 0; k < 3; k++) {
        const j = (4096 * y + 2 * x) * 4 + 2 - k;
        out[(y * size + x) * 3 + k] = Math.round((data[j] + data[j + 4] + data[j + 8192] + data[j + 8196]) / 4);
      }
  return out;
}
function border(uv: Float32Array, uvMap: ArrayLike<number>, seam: Set<number>) {
  const edge = new Uint8Array(size * atlasWidth);
  const sample: number[][] = [[], []];
  for (let i = 0; i < uvMap.length; i++) {
    if (!seam.has(uvMap[i])) continue;
    const x = Math.round(uv[2 * i] * atlasWidth - 0.5),
      y = Math.round((1 - uv[2 * i + 1]) * size - 0.5);
    sample[x < size ? 0 : 1].push((x % size) + size * y);
    // Each side of the split UVs fades to a common boundary colour and
    // flat tangent normal. The full-res skin detail survives above it.
    for (let j = Math.max(0, y - 32); j <= Math.min(size - 1, y + 32); j++)
      for (let k = Math.max(0, x - 32); k <= Math.min(atlasWidth - 1, x + 32); k++) {
        const b = j * atlasWidth + k;
        edge[b] = Math.max(edge[b], Math.round(255 * smooth(32, 8, Math.hypot(k - x, j - y))));
      }
  }
  return { sample, edge };
}
function tone(rgb: Uint8Array, indices: number[]) {
  return [0, 1, 2].map((c) => {
    const values = indices.map((i) => rgb[i * 3 + c]).sort((a, b) => a - b);
    return values[values.length >> 1];
  });
}

function atlas(face: Uint8Array, body: Uint8Array, boundary: ReturnType<typeof border>, normal: boolean) {
  const colors = toRgb(decodePng(face));
  if (colors.length !== size * size * 3) throw Error('Expected a 1024 px square preset map for the head UV tile');
  const tint = normal ? [128, 128, 255] : tone(colors, boundary.sample[0]);
  const base = tone(body, boundary.sample[1]);
  const pixels = new Uint8ClampedArray(3 * size * atlasWidth);
  for (let i = 0; i < size * size; i++) {
    const a = i + size * Math.floor(i / size),
      b = a + size;
    const wa = boundary.edge[a] / 255,
      wb = boundary.edge[b] / 255;
    for (let c = 0; c < 3; c++) {
      const f = colors[i * 3 + c],
        d = body[i * 3 + c];
      const value = normal ? d : tint[c] * Math.max(0.62, Math.min(1.38, 1 + (0.65 * (d - base[c])) / base[c]));
      pixels[a * 3 + c] = f + (tint[c] - f) * wa;
      pixels[b * 3 + c] = value + (tint[c] - value) * wb;
    }
  }
  // Full chroma resolution is important for the two tangent channels.
  return jpeg(pixels, '2048x1024');
}

export function dentalTexture(data: Uint8Array) {
  return jpeg(bodyTile(data), '1024x1024');
}

function jpeg(pixels: Uint8Array | Uint8ClampedArray, dimensions: string) {
  return execFileSync(
    'ffmpeg',
    [
      '-loglevel',
      'error',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-s',
      dimensions,
      '-i',
      'pipe:0',
      '-frames:v',
      '1',
      '-pix_fmt',
      'yuvj444p',
      '-q:v',
      '1',
      '-threads',
      '1',
      '-f',
      'mjpeg',
      'pipe:1',
    ],
    { input: new Uint8Array(pixels.buffer), maxBuffer: pixels.length },
  );
}

export function prepareAtlas(
  dir: string,
  bodies: string,
  ids: string[],
  mesh: Mesh,
  masks: Masks,
  names: string[],
  maps: (name: string) => Maps,
  shared: () => Maps,
  reuse: boolean,
) {
  const { tri } = skin(mesh);
  const blend = new Float32Array(mesh.count);
  for (const [i, w] of masks.body_blend) blend[i] = w;
  const region = masks.body_fit.filter(([i, w]) => w > 0.75 && blend[i] === 0);
  const load = (id: string) => {
    const { pack, height } = loadSource(bodies, id);
    return { pack, coords: pack.basePositions.map((v) => (v * 1000 * (height ?? 1.7)) / 1.7) };
  };
  const { pack, coords: reference } = load('f_med_nrw');
  const seam = new Set(Array.from(pack.skinTri.slice(tri.length)).filter((i) => i < mesh.count));
  // A wrong LOD would attach eye and jaw displacements to unrelated vertices.
  if (seam.size !== 92 || [...seam].some((i) => blend[i] !== 1))
    throw Error('Incompatible MetaHuman neck registration');
  const transforms: Record<string, number[]> = {};
  for (const id of ids) {
    const { pack: body, coords } = load(id);
    if (!tri.every((v, i) => v === body.skinTri[i])) throw Error(id + ' does not share the head layout');
    transforms[id] = fit(reference, coords, region);
  }
  const boundary = border(pack.uv, pack.uvMap, seam);
  let tiles: Maps | undefined;
  for (const name of names) {
    const target = (k: string) => join(dir, name + '.' + k + '.jpg');
    if (reuse && existsSync(target('color')) && existsSync(target('normal'))) continue;
    if (!tiles) {
      const { color, normal } = shared();
      tiles = { color: bodyTile(color), normal: bodyTile(normal) };
    }
    const src = maps(name);
    for (const key of ['color', 'normal'] as const)
      writeFileSync(target(key), atlas(src[key], tiles[key], boundary, key === 'normal'));
    console.log('Skin', name);
  }
  writeFileSync(join(dir, 'attachments.json'), JSON.stringify({ transforms, blend: masks.body_blend }));
}
