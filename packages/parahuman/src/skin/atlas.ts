/**
 * The skin atlas: which triangle, and where in it, every texel of the skin texture shows.
 *
 * It is laid out in the mesh pack's own UVs. An export moves those UVs
 * into a tile of its packed atlas by a scale and an offset (`uvSource` and `uvRect` on the
 * `body.skin` part range), so a texture painted here fits any export after `placeInPackedAtlas`.
 */
import type { SkinLayout } from '../kernel/body-kernel';
import { loadMpfbMesh } from '../kernel/pack-reader';

export interface SkinAtlas {
  size: number;
  /** Triangle index per texel: >= 0 inside a triangle, <= -2 in the padding next to triangle `-2 - value`, -1 empty. */
  tri: Int32Array;
  /** Barycentric weights of the triangle's first two corners (the third is the remainder). */
  w0: Float32Array;
  w1: Float32Array;
  /** Texels that show skin, padding included. */
  covered: number;
}

const cache = new Map<number, { uv: Float32Array; atlas: SkinAtlas }>();

/** Rasterise the mesh pack's UV layout at `size` x `size`. Cached per size. */
export function skinAtlas(size = 2048, mesh: SkinLayout = loadMpfbMesh()): SkinAtlas {
  const hit = cache.get(size);
  if (hit && hit.uv === mesh.uv) return hit.atlas;
  const uv = mesh.uv;
  const tris = mesh.tri;
  const tri = new Int32Array(size * size).fill(-1);
  const w0m = new Float32Array(size * size);
  const w1m = new Float32Array(size * size);
  const k = size - 1;
  for (let t = 0; t < tris.length; t += 3) {
    const a = tris[t] * 2;
    const b = tris[t + 1] * 2;
    const c = tris[t + 2] * 2;
    const x0 = uv[a] * k;
    const y0 = uv[a + 1] * k;
    const x1 = uv[b] * k;
    const y1 = uv[b + 1] * k;
    const x2 = uv[c] * k;
    const y2 = uv[c + 1] * k;
    const area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
    if (Math.abs(area) < 1e-6) continue;
    const inv = 1 / area;
    const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2)) - 1);
    const maxX = Math.min(size - 1, Math.ceil(Math.max(x0, x1, x2)) + 1);
    const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)) - 1);
    const maxY = Math.min(size - 1, Math.ceil(Math.max(y0, y1, y2)) + 1);
    const index = t / 3;
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const w0 = ((x1 - x) * (y2 - y) - (y1 - y) * (x2 - x)) * inv;
        const w1 = ((x2 - x) * (y0 - y) - (y2 - y) * (x0 - x)) * inv;
        const w2 = 1 - w0 - w1;
        const at = y * size + x;
        const strict = w0 >= -1e-4 && w1 >= -1e-4 && w2 >= -1e-4;
        // A texel just outside every triangle borrows the nearest one, so seams have paint under them.
        const pad = !strict && tri[at] === -1 && w0 >= -0.6 && w1 >= -0.6 && w2 >= -0.6;
        if (!strict && !pad) continue;
        tri[at] = strict ? index : -2 - index;
        w0m[at] = w0;
        w1m[at] = w1;
      }
    }
  }
  let covered = 0;
  for (let i = 0; i < tri.length; i++) {
    if (tri[i] === -1) continue;
    covered++;
    // Padding texels sit outside their triangle: pull the weights back onto it.
    const a = Math.min(1, Math.max(0, w0m[i]));
    const b = Math.min(1, Math.max(0, w1m[i]));
    const c = Math.min(1, Math.max(0, 1 - a - b));
    const total = a + b + c;
    w0m[i] = a / total;
    w1m[i] = b / total;
  }
  const atlas = { size, tri, w0: w0m, w1: w1m, covered };
  cache.set(size, { uv, atlas });
  return atlas;
}

/** Where a part's own UVs sit in an export's packed atlas: `[uMin, vMin, uMax, vMax]` before and after. */
export interface AtlasPlacement {
  uvSource: [number, number, number, number];
  uvRect: [number, number, number, number];
}

/**
 * Copy `image` (laid out in the mesh pack's UVs, `channels` bytes per texel) into the tile an export
 * gave the skin. Returns a `size` x `size` image that is `fill` everywhere else, and the tile's
 * texel bounds `[x0, y0, x1, y1]` (inclusive).
 */
export function placeInPackedAtlas(
  image: Uint8Array,
  imageSize: number,
  channels: number,
  placement: AtlasPlacement,
  size: number,
  fill: number[],
  marginPx = 8,
): { data: Uint8Array; rect: [number, number, number, number] } {
  const [su0, sv0, su1, sv1] = placement.uvSource;
  const [u0, v0, u1, v1] = placement.uvRect;
  const out = new Uint8Array(size * size * channels);
  for (let i = 0; i < out.length; i++) out[i] = fill[i % channels];
  const k = size - 1;
  const ik = imageSize - 1;
  const x0 = Math.max(0, Math.floor(u0 * k) - marginPx);
  const x1 = Math.min(size - 1, Math.ceil(u1 * k) + marginPx);
  const y0 = Math.max(0, Math.floor(v0 * k) - marginPx);
  const y1 = Math.min(size - 1, Math.ceil(v1 * k) + marginPx);
  for (let y = y0; y <= y1; y++) {
    const sv = sv0 + ((y / k - v0) / (v1 - v0)) * (sv1 - sv0);
    const fy = Math.min(ik, Math.max(0, sv * ik));
    const iy = Math.min(ik - 1, Math.floor(fy));
    const ty = fy - iy;
    for (let x = x0; x <= x1; x++) {
      const su = su0 + ((x / k - u0) / (u1 - u0)) * (su1 - su0);
      const fx = Math.min(ik, Math.max(0, su * ik));
      const ix = Math.min(ik - 1, Math.floor(fx));
      const tx = fx - ix;
      const p = (iy * imageSize + ix) * channels;
      const q = p + imageSize * channels;
      const o = (y * size + x) * channels;
      for (let c = 0; c < channels; c++) {
        const top = image[p + c] * (1 - tx) + image[p + channels + c] * tx;
        const bottom = image[q + c] * (1 - tx) + image[q + channels + c] * tx;
        out[o + c] = Math.round(top * (1 - ty) + bottom * ty);
      }
    }
  }
  return { data: out, rect: [x0, y0, x1, y1] };
}

/**
 * The reverse of `placeInPackedAtlas`: read the skin tile of a packed atlas (for example a baked
 * art texture) back into the mesh pack's UV layout.
 */
export function liftFromPackedAtlas(
  packed: Uint8Array,
  packedSize: number,
  channels: number,
  placement: AtlasPlacement,
  size: number,
): Uint8Array {
  const [su0, sv0, su1, sv1] = placement.uvSource;
  const [u0, v0, u1, v1] = placement.uvRect;
  const out = new Uint8Array(size * size * channels);
  const k = size - 1;
  const pk = packedSize - 1;
  for (let y = 0; y < size; y++) {
    const v = v0 + ((y / k - sv0) / (sv1 - sv0)) * (v1 - v0);
    const fy = Math.min(pk, Math.max(0, v * pk));
    const iy = Math.min(pk - 1, Math.floor(fy));
    const ty = fy - iy;
    for (let x = 0; x < size; x++) {
      const u = u0 + ((x / k - su0) / (su1 - su0)) * (u1 - u0);
      const fx = Math.min(pk, Math.max(0, u * pk));
      const ix = Math.min(pk - 1, Math.floor(fx));
      const tx = fx - ix;
      const p = (iy * packedSize + ix) * channels;
      const q = p + packedSize * channels;
      const o = (y * size + x) * channels;
      for (let c = 0; c < channels; c++) {
        const top = packed[p + c] * (1 - tx) + packed[p + channels + c] * tx;
        const bottom = packed[q + c] * (1 - tx) + packed[q + channels + c] * tx;
        out[o + c] = Math.round(top * (1 - ty) + bottom * ty);
      }
    }
  }
  return out;
}

/** The mesh pack's own UV bounds: the `uvSource` of a medium or high quality export's skin. */
export function skinUvBounds(): [number, number, number, number] {
  const uv = loadMpfbMesh().uv;
  let u0 = Infinity;
  let v0 = Infinity;
  let u1 = -Infinity;
  let v1 = -Infinity;
  for (let i = 0; i < uv.length; i += 2) {
    if (uv[i] < u0) u0 = uv[i];
    if (uv[i] > u1) u1 = uv[i];
    if (uv[i + 1] < v0) v0 = uv[i + 1];
    if (uv[i + 1] > v1) v1 = uv[i + 1];
  }
  return [u0, v0, u1, v1];
}
