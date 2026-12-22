import * as THREE from 'three';
import { tileSpan, type TexelPixels, type TexelPlan } from './fit';

export function readPaint(map: THREE.Texture): TexelPixels | undefined {
  const image = map.image as TexelPixels | HTMLImageElement | HTMLCanvasElement | ImageBitmap;
  if (!image?.width || !image.height) return;
  if ('data' in image) {
    if (image.data instanceof Uint8Array && map.format === THREE.RGBAFormat) return image;
    return;
  }
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  try {
    ctx.drawImage(image, 0, 0);
    return ctx.getImageData(0, 0, canvas.width, canvas.height);
  } catch {
    // A cross-origin preview may be displayable but unavailable for pixel reads.
    return;
  }
}

function wrap(i: number, size: number, mode: THREE.Wrapping): number {
  if (mode === THREE.ClampToEdgeWrapping) return Math.max(0, Math.min(i, size - 1));
  const tile = Math.floor(i / size);
  const local = i - tile * size;
  return mode === THREE.MirroredRepeatWrapping && tile % 2 ? size - local - 1 : local;
}

export interface PaintSurface {
  geometry: THREE.BufferGeometry;
  start: number;
  count: number;
}

/** Label UV-connected triangles at texel centres. Never average across a seam or into the gutter. */
export function islandMask(map: THREE.Texture, surfaces: PaintSurface[]): Uint32Array {
  const { width, height } = map.image as TexelPixels;
  const mask = new Uint32Array(width * height);
  let offset = 1;
  const a = new THREE.Vector2(), b = new THREE.Vector2(), c = new THREE.Vector2();
  if (map.matrixAutoUpdate) map.updateMatrix();

  for (const { geometry, start, count } of surfaces) {
    const attr = geometry.getAttribute(map.channel ? 'uv' + map.channel : 'uv');
    if (!attr) continue;
    const parent = Uint32Array.from({ length: attr.count }, (_, i) => i);
    const index = (i: number) => geometry.index ? geometry.index.getX(i) : i;
    const root = (i: number) => {
      while (parent[i] !== i) i = parent[i] = parent[parent[i]];
      return i;
    };
    // Non-indexed meshes (and vertices split only for normals) share UV corners too.
    const corners = new Map<string, number>();
    for (let i = start; i < start + count; i++) {
      const v = index(i);
      const key = attr.getX(v) + ',' + attr.getY(v);
      const other = corners.get(key);
      if (other !== undefined) parent[root(v)] = root(other);
      else corners.set(key, v);
      if ((i - start) % 3) parent[root(v)] = root(index(i - 1));
    }
    const point = (i: number, p: THREE.Vector2) => {
      p.set(attr.getX(index(i)), attr.getY(index(i))).applyMatrix3(map.matrix);
      p.x *= width;
      p.y = (map.flipY ? 1 - p.y : p.y) * height;
    };
    for (let i = start; i + 2 < start + count; i += 3) {
      point(i, a);
      point(i + 1, b);
      point(i + 2, c);
      const ux = b.x - a.x, uy = b.y - a.y, vx = c.x - a.x, vy = c.y - a.y;
      const det = ux * vy - uy * vx;
      if (!det) continue;
      const island = offset + root(index(i));
      const xmax = Math.max(a.x, b.x, c.x), ymax = Math.max(a.y, b.y, c.y);
      for (let y = Math.floor(Math.min(a.y, b.y, c.y)); y < ymax; y++) {
        const row = wrap(y, height, map.wrapT) * width;
        for (let x = Math.floor(Math.min(a.x, b.x, c.x)); x < xmax; x++) {
          const dx = x + 0.5 - a.x, dy = y + 0.5 - a.y;
          const u = (dx * vy - dy * vx) / det, v = (dy * ux - dx * uy) / det;
          if (u >= 0 && v >= 0 && u + v <= 1) mask[row + wrap(x, width, map.wrapS)] = island;
        }
      }
    }
    offset += attr.count;
  }
  return mask;
}

/** Keep original alpha silhouettes and UVs. Only the painted RGB grid changes. */
export function bakePaint(source: TexelPixels, plan: TexelPlan, mask: Uint32Array): Uint8Array {
  const { width, data } = source;
  const { grid, across, down } = plan;
  const out = new Uint8Array(data);
  // Choose an existing paint colour close to each cell's alpha-weighted mean.
  // Averaging alone introduces muddy intermediate colours on pixel-art trim.
  const sums = new Map<number, { r: number; g: number; b: number; weight: number; distance: number; pixel: number }>();
  const cell = (x0: number, y0: number, x1: number, y1: number) => {
    sums.clear();
    for (let y = y0; y < y1; y++) {
      for (let i = y * width + x0; i < y * width + x1; i++) {
        const k = i * 4, alpha = data[k + 3], id = mask[i];
        if (!id || !alpha) continue;
        let rgb = sums.get(id);
        if (!rgb) sums.set(id, rgb = { r: 0, g: 0, b: 0, weight: 0, distance: Infinity, pixel: k });
        rgb.r += data[k] * alpha;
        rgb.g += data[k + 1] * alpha;
        rgb.b += data[k + 2] * alpha;
        rgb.weight += alpha;
      }
    }
    for (let y = y0; y < y1; y++) {
      for (let i = y * width + x0; i < y * width + x1; i++) {
        const rgb = sums.get(mask[i]);
        const k = 4 * i;
        if (!rgb || !data[k + 3]) continue;
        const d = (data[k] * rgb.weight - rgb.r) ** 2 +
          (data[k + 1] * rgb.weight - rgb.g) ** 2 + (data[k + 2] * rgb.weight - rgb.b) ** 2;
        if (d < rgb.distance) {
          rgb.distance = d;
          rgb.pixel = k;
        }
      }
    }
    for (let y = y0; y < y1; y++) {
      for (let i = y * width + x0; i < y * width + x1; i++) {
        const rgb = sums.get(mask[i]);
        if (!rgb || !data[i * 4 + 3]) continue;
        for (let j = 0; j < 3; j++) out[i * 4 + j] = data[rgb.pixel + j];
      }
    }
  };
  for (let t = 0; t < across.length; t++) {
    if (!across[t]) continue;
    const [x, x1] = tileSpan(grid.width, grid.columns, t % grid.columns);
    const [y, y1] = tileSpan(grid.height, grid.rows, Math.floor(t / grid.columns));
    if (x1 - x === across[t] && y1 - y === down[t]) continue;
    const xb = (i: number) => grid.step * (x + Math.round(i * (x1 - x) / across[t]));
    const yb = (i: number) => grid.step * (y + Math.round(i * (y1 - y) / down[t]));
    for (let j = 0; j < down[t]; j++) {
      for (let i = 0; i < across[t]; i++) cell(xb(i), yb(j), xb(i + 1), yb(j + 1));
    }
  }
  return out;
}

export function paintedTexture(map: THREE.Texture, pixels: TexelPixels, data: Uint8Array): THREE.Texture {
  // Texture.clone() shares its Source with the original. Use a fresh source for the bake.
  const canvas = document.createElement('canvas');
  canvas.width = pixels.width;
  canvas.height = pixels.height;
  canvas.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(data), pixels.width), 0, 0);
  const result = new THREE.CanvasTexture(canvas);
  result.name = map.name;
  result.colorSpace = map.colorSpace;
  result.flipY = map.flipY;
  result.wrapS = map.wrapS;
  result.wrapT = map.wrapT;
  result.repeat.copy(map.repeat);
  result.offset.copy(map.offset);
  result.center.copy(map.center);
  result.rotation = map.rotation;
  result.matrixAutoUpdate = map.matrixAutoUpdate;
  result.matrix.copy(map.matrix);
  result.channel = map.channel;
  result.magFilter = result.minFilter = THREE.NearestFilter;
  result.generateMipmaps = false;
  return result;
}
