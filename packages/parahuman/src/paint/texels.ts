/**
 * Where every texel of a surface's texture sits in space, and how a brush stroke lands on it.
 * Strokes live in 3D, so they run across texture seams without a break.
 */
import type { PaintSurface } from './types';
import type { Relief } from './relief';

/** Grid cells a little wider than the finest strokes keep the search short without a huge grid. */
const CELL = { skin: 0.004, cloth: 0.006, leather: 0.004, metal: 0.004 } as const;

export interface TexelMap {
  size: number;
  cell: number;
  count: number;
  /** Texture index of each covered texel, sorted by grid cell. */
  at: Uint32Array;
  pos: Float32Array;
  nrm: Float32Array;
  /** Start of each grid cell's texels. */
  cells: Uint32Array;
  origin: [number, number, number];
  dims: [number, number, number];
  /** Texels each triangle owns. Zero where another layer of the shell shares its texture space. */
  owned: Uint32Array;
  /** Triangles of small pieces that borrow the texture space of the cloth they lie on. */
  flaps: Uint8Array;
  /** Triangle each texel belongs to, and the weights of that triangle's first two corners. */
  tri: Uint32Array;
  wa: Float32Array;
  wb: Float32Array;
}

/**
 * Paint on a texel map. Strokes go on front to back, so paint that later strokes would hide is
 * never worked out: `left` is how much of a texel still shows what lies underneath.
 */
export interface Canvas {
  rgb: Float32Array;
  height: Float32Array;
  left: Float32Array;
  /** Texels in each grid cell that are not covered yet. */
  open: Uint32Array;
}

export const COVERED = 0.012;

/** Keeps strokes inside their own shape: an ink number per texel, or the colours of the art underneath. */
export interface Mask {
  region?: Uint8Array | null;
  /** Lab of the art at each texel. A stroke fades out where it differs from the art it was loaded from. */
  tone?: Float32Array | null;
  /** Colour difference where a stroke starts to fade, and where it is gone. */
  fade?: readonly [number, number];
}

/** A stroke that no shape holds back. */
export const ANY = 255;

/** Which texel, if any, each pixel of the texture belongs to. */
export function texelIndex(map: TexelMap): Int32Array {
  const out = new Int32Array(map.size * map.size).fill(-1);
  for (let i = 0; i < map.count; i++) out[map.at[i]] = i;
  return out;
}

export function openCanvas(map: TexelMap): Canvas {
  const open = new Uint32Array(map.cells.length - 1);
  for (let i = 0; i < open.length; i++) open[i] = map.cells[i + 1] - map.cells[i];
  return { rgb: new Float32Array(map.count * 3), height: new Float32Array(map.count), left: new Float32Array(map.count).fill(1), open };
}

/** Cloth counts as covered where it gets less than this share of the light the flap over it gets. */
const COVERS = 0.35;

/** Which panel each triangle belongs to: triangles that share surface vertices share a panel. */
export function panelsOf(tri: ArrayLike<number>, vertices: number): Int32Array {
  const parent = Int32Array.from({ length: vertices }, (_, i) => i);
  const root = (x: number): number => {
    while (parent[x] !== x) x = parent[x] = parent[parent[x]];
    return x;
  };
  for (let t = 0; t < tri.length; t += 3) for (let k = 1; k < 3; k++) parent[root(tri[t])] = root(tri[t + k]);
  return Int32Array.from({ length: tri.length / 3 }, (_, t) => root(tri[t * 3]));
}

export function mapTexels(s: PaintSurface, r: Relief, size: number): TexelMap {
  const { index: tri, uv } = s;
  const cell = CELL[s.kind];
  const full = size * size;
  const face = new Int32Array(full).fill(-1);
  const wa = new Float32Array(full), wb = new Float32Array(full);
  const nt = tri.length / 3;
  const inside = new Uint8Array(full);
  // Both sides of a thick shell may share texture space. The side that sees daylight wins.
  // A collar may borrow the space of the cloth it lies on. It gets the part it covers, the cloth keeps the rest.
  const piece = panelsOf(tri, uv.length / 2), sizes = new Uint32Array(uv.length / 2);
  for (let t = 0; t < nt; t++) sizes[piece[t]]++;
  const flaps = new Uint8Array(uv.length / 2);
  const light = new Float32Array(nt);
  for (let t = 0; t < nt; t++) light[t] = r.sky[r.weld[tri[t * 3]]] + r.sky[r.weld[tri[t * 3 + 1]]] + r.sky[r.weld[tri[t * 3 + 2]]];
  for (let t = 0; t < nt; t++) {
    const a = tri[t * 3] * 2, b = tri[t * 3 + 1] * 2, c = tri[t * 3 + 2] * 2;
    const x0 = uv[a] * size - 0.5, y0 = uv[a + 1] * size - 0.5;
    const x1 = uv[b] * size - 0.5, y1 = uv[b + 1] * size - 0.5;
    const x2 = uv[c] * size - 0.5, y2 = uv[c + 1] * size - 0.5;
    const area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
    if (Math.abs(area) < 1e-7) continue;
    const inv = 1 / area;
    const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2)) - 1), maxX = Math.min(size - 1, Math.ceil(Math.max(x0, x1, x2)) + 1);
    const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)) - 1), maxY = Math.min(size - 1, Math.ceil(Math.max(y0, y1, y2)) + 1);
    // How far outside the triangle a texel may lie and still be painted: a texel and a half.
    const pad = 1.5 / Math.sqrt(Math.abs(area));
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const w0 = ((x1 - x) * (y2 - y) - (y1 - y) * (x2 - x)) * inv;
        const w1 = ((x2 - x) * (y0 - y) - (y2 - y) * (x0 - x)) * inv;
        const w2 = 1 - w0 - w1;
        const at = y * size + x;
        const strict = w0 >= -1e-5 && w1 >= -1e-5 && w2 >= -1e-5;
        if (strict) {
          if (inside[at]) {
            const f = face[at], mine = sizes[piece[t]], other = sizes[piece[f]];
            const even = piece[t] === piece[f] || Math.max(mine, other) < 3 * Math.min(mine, other);
            if (!even) flaps[mine < other ? piece[t] : piece[f]] = 1;
            if (even ? light[t] <= light[f] + 1e-6 : mine > other ? light[t] < COVERS * light[f] : light[f] >= COVERS * light[t]) continue;
          }
          inside[at] = 1;
        } else if (face[at] !== -1 || Math.min(w0, w1, w2) < -Math.min(0.6, pad)) continue;
        face[at] = t;
        wa[at] = w0;
        wb[at] = w1;
      }
    }
  }

  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < r.pos.length; i += 3) {
    for (let d = 0; d < 3; d++) {
      lo[d] = Math.min(lo[d], r.pos[i + d]);
      hi[d] = Math.max(hi[d], r.pos[i + d]);
    }
  }
  const origin: [number, number, number] = [lo[0] - cell, lo[1] - cell, lo[2] - cell];
  const dims = [0, 1, 2].map((d) => Math.ceil((hi[d] - lo[d]) / cell) + 3) as [number, number, number];
  let count = 0;
  for (let i = 0; i < full; i++) if (face[i] >= 0) count++;
  const p0 = new Float32Array(count * 3), n0 = new Float32Array(count * 3);
  const a0 = new Uint32Array(count), home = new Uint32Array(count);
  const cells = new Uint32Array(dims[0] * dims[1] * dims[2] + 1);
  const owned = new Uint32Array(nt);
  for (let i = 0, k = 0; i < full; i++) {
    const t = face[i];
    if (t < 0) continue;
    owned[t]++;
    const u = Math.min(1, Math.max(0, wa[i])), v = Math.min(1 - u, Math.max(0, wb[i])), w = 1 - u - v;
    const a = r.weld[tri[t * 3]] * 3, b = r.weld[tri[t * 3 + 1]] * 3, c = r.weld[tri[t * 3 + 2]] * 3;
    let len = 0;
    for (let d = 0; d < 3; d++) {
      p0[k * 3 + d] = u * r.pos[a + d] + v * r.pos[b + d] + w * r.pos[c + d];
      const n = u * r.nrm[a + d] + v * r.nrm[b + d] + w * r.nrm[c + d];
      n0[k * 3 + d] = n;
      len += n * n;
    }
    len = Math.sqrt(len) || 1;
    for (let d = 0; d < 3; d++) n0[k * 3 + d] /= len;
    const id = Math.floor((p0[k * 3] - origin[0]) / cell) + dims[0] * (Math.floor((p0[k * 3 + 1] - origin[1]) / cell) + dims[1] * Math.floor((p0[k * 3 + 2] - origin[2]) / cell));
    a0[k] = i;
    home[k] = id;
    cells[id + 1]++;
    k++;
  }
  // A triangle that lost most of its texels to another piece must not paint on that piece.
  for (let t = 0; t < nt; t++) {
    const a = tri[t * 3] * 2, b = tri[t * 3 + 1] * 2, c = tri[t * 3 + 2] * 2;
    const texels = 0.5 * full * Math.abs((uv[b] - uv[a]) * (uv[c + 1] - uv[a + 1]) - (uv[b + 1] - uv[a + 1]) * (uv[c] - uv[a]));
    if (texels > 3 && owned[t] < 0.4 * texels) owned[t] = 0;
  }
  for (let i = 1; i < cells.length; i++) cells[i] += cells[i - 1];
  const slot = cells.slice();
  const at = new Uint32Array(count), pos = new Float32Array(count * 3), nrm = new Float32Array(count * 3);
  const own = new Uint32Array(count), ua = new Float32Array(count), ub = new Float32Array(count);
  for (let k = 0; k < count; k++) {
    const q = slot[home[k]]++, i = a0[k];
    at[q] = i;
    own[q] = face[i];
    ua[q] = Math.min(1, Math.max(0, wa[i]));
    ub[q] = Math.min(1 - ua[q], Math.max(0, wb[i]));
    for (let d = 0; d < 3; d++) {
      pos[q * 3 + d] = p0[k * 3 + d];
      nrm[q * 3 + d] = n0[k * 3 + d];
    }
  }
  return { size, cell, count, at, pos, nrm, cells, origin, dims, owned, flaps: Uint8Array.from(piece, (p) => flaps[p]), tri: own, wa: ua, wb: ub };
}

/** Edge in metres of the regions strokes are grouped by. */
const REGION = 0.05;

/** Numbers per stroke in `StrokeList.data`. */
export const STROKE = 23;

/** Strokes as flat numbers: position, normal, direction, half length, half width, opacity, seed, RGB, thickness, bend, order, ink, and the Lab of the art it was loaded from. */
export class StrokeList {
  data = new Float32Array(STROKE * 4096);
  count = 0;
  add(
    p: ArrayLike<number>, n: ArrayLike<number>, t: ArrayLike<number>,
    halfLength: number, halfWidth: number, alpha: number, seed: number,
    rgb: ArrayLike<number>, thick: number, bend: number, order: number,
    ink = ANY, tone?: ArrayLike<number> | null,
  ): void {
    if ((this.count + 1) * STROKE > this.data.length) {
      const grown = new Float32Array(this.data.length * 2);
      grown.set(this.data);
      this.data = grown;
    }
    const o = this.count++ * STROKE, d = this.data;
    d[o] = p[0]; d[o + 1] = p[1]; d[o + 2] = p[2];
    d[o + 3] = n[0]; d[o + 4] = n[1]; d[o + 5] = n[2];
    d[o + 6] = t[0]; d[o + 7] = t[1]; d[o + 8] = t[2];
    d[o + 9] = halfLength; d[o + 10] = halfWidth; d[o + 11] = alpha; d[o + 12] = seed;
    d[o + 13] = rgb[0]; d[o + 14] = rgb[1]; d[o + 15] = rgb[2];
    d[o + 16] = thick; d[o + 17] = bend; d[o + 18] = order; d[o + 19] = ink;
    d[o + 20] = tone ? tone[0] : -1; d[o + 21] = tone ? tone[1] : 0; d[o + 22] = tone ? tone[2] : 0;
  }
  /**
   * Stroke indices in painting order: layer by layer, and region by region within a layer. Only
   * strokes that overlap need an order between them, and staying in one place is far faster.
   */
  order(): Uint32Array {
    const d = this.data;
    const out = new Uint32Array(this.count);
    const key = new Float64Array(this.count);
    for (let i = 0, o = 0; i < out.length; i++, o += STROKE) {
      const x = Math.floor(d[o] / REGION) + 64, y = Math.floor(d[o + 1] / REGION) + 64, z = Math.floor(d[o + 2] / REGION) + 64;
      const layer = Math.floor(d[o + 18]);
      out[i] = i;
      key[i] = layer * 0x1000000 + (y * 256 + z) * 256 + x + (d[o + 18] - layer) * 0.999;
    }
    return out.sort((a, b) => key[a] - key[b]);
  }
}

const ease = (a: number, b: number, x: number): number => {
  const t = x <= a ? 0 : x >= b ? 1 : (x - a) / (b - a);
  return t * t * (3 - 2 * t);
};

const BRISTLES = 10;
const bristle = new Float32Array(BRISTLES + 2);

/**
 * Lay the strokes `order[from..to]` on the canvas, the last one on top. Call it with the end of
 * the order first. `dry` is how much the bristles part.
 */
export function stampStrokes(map: TexelMap, canvas: Canvas, strokes: StrokeList, order: Uint32Array, from: number, to: number, dry: number, mask: Mask = {}): void {
  const region = mask.region ?? null, tone = mask.tone ?? null, [fade0, fade1] = mask.fade ?? [1, 2];
  const { pos, nrm, cells, origin, dims, cell } = map;
  const { rgb, height, left, open } = canvas;
  const s = strokes.data;
  const slack = cell * 0.87;
  for (let k = to - 1; k >= from; k--) {
    const o = order[k] * STROKE;
    const px = s[o], py = s[o + 1], pz = s[o + 2];
    const nx = s[o + 3], ny = s[o + 4], nz = s[o + 5];
    const tx = s[o + 6], ty = s[o + 7], tz = s[o + 8];
    const hl = s[o + 9], hw = s[o + 10], alpha = s[o + 11];
    const cr = s[o + 13], cg = s[o + 14], cb = s[o + 15];
    const thick = s[o + 16], bend = s[o + 17], ink = s[o + 19], toned = tone !== null && s[o + 20] >= 0;
    const bx = ny * tz - nz * ty, by = nz * tx - nx * tz, bz = nx * ty - ny * tx;
    const lift = 0.0025 + 0.32 * hw;
    const wide = hw * (1 + Math.abs(bend) * 0.75);
    let h = Math.imul((s[o + 12] * 4294967296) | 0, 0x9e3779b1);
    for (let i = 0; i < bristle.length; i++) {
      h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
      bristle[i] = ((h ^ (h >>> 13)) >>> 0) / 4294967296;
    }
    const ex = Math.abs(tx) * hl * 1.1 + Math.abs(bx) * wide + Math.abs(nx) * lift;
    const ey = Math.abs(ty) * hl * 1.1 + Math.abs(by) * wide + Math.abs(ny) * lift;
    const ez = Math.abs(tz) * hl * 1.1 + Math.abs(bz) * wide + Math.abs(nz) * lift;
    const x0 = Math.max(0, Math.floor((px - ex - origin[0]) / cell)), x1 = Math.min(dims[0] - 1, Math.floor((px + ex - origin[0]) / cell));
    const y0 = Math.max(0, Math.floor((py - ey - origin[1]) / cell)), y1 = Math.min(dims[1] - 1, Math.floor((py + ey - origin[1]) / cell));
    const z0 = Math.max(0, Math.floor((pz - ez - origin[2]) / cell)), z1 = Math.min(dims[2] - 1, Math.floor((pz + ez - origin[2]) / cell));
    const invL = 1 / hl, invW = 1 / hw;
    for (let cz = z0; cz <= z1; cz++) {
      const qz = origin[2] + (cz + 0.5) * cell - pz;
      for (let cy = y0; cy <= y1; cy++) {
        const qy = origin[1] + (cy + 0.5) * cell - py;
        const row = dims[0] * (cy + dims[1] * cz);
        for (let cx = x0; cx <= x1; cx++) {
          if (!open[row + cx]) continue;
          const first = cells[row + cx], last = cells[row + cx + 1];
          const qx = origin[0] + (cx + 0.5) * cell - px;
          if (Math.abs(qx * nx + qy * ny + qz * nz) > lift + slack) continue;
          if (Math.abs(qx * bx + qy * by + qz * bz) > wide + slack) continue;
          if (Math.abs(qx * tx + qy * ty + qz * tz) > hl * 1.1 + slack) continue;
          for (let i = first; i < last; i++) {
            const under = left[i];
            if (under < COVERED || (region !== null && ink !== ANY && region[i] !== ink)) continue;
            const j = i * 3;
            const dx = pos[j] - px, dy = pos[j + 1] - py, dz = pos[j + 2] - pz;
            const u = (dx * tx + dy * ty + dz * tz) * invL;
            if (u > 1 || u < -1.1) continue;
            const v = (dx * bx + dy * by + dz * bz) * invW + bend * (u * u - 0.3);
            if (v > 1 || v < -1) continue;
            const off = dx * nx + dy * ny + dz * nz;
            if (off > lift || off < -lift) continue;
            const facing = nrm[j] * nx + nrm[j + 1] * ny + nrm[j + 2] * nz;
            if (facing < 0.35) continue;
            const x = (v * 0.5 + 0.5) * BRISTLES, c = x | 0;
            let f = x - c;
            f = f * f * (3 - 2 * f);
            const b = bristle[c] * (1 - f) + bristle[c + 1] * f;
            const tail = 1 - 0.34 * b * b;
            const across = v < 0 ? -v : v;
            let a = (1 - ease(tail - 0.24, tail, u)) * ease(-1 - 0.08 * b, -0.8 - 0.1 * b, u) * (1 - ease(0.66, 1, across));
            if (a <= 0.004) continue;
            a *= 1 - dry * ease(-0.1, 0.95, u) * ease(0.45, 0.9, b);
            a *= alpha * (facing > 0.75 ? 1 : ease(0.35, 0.75, facing));
            if (toned) {
              const apart = Math.sqrt((tone[j] - s[o + 20]) ** 2 + (tone[j + 1] - s[o + 21]) ** 2 + (tone[j + 2] - s[o + 22]) ** 2);
              if (apart >= fade1) continue;
              a *= 1 - ease(fade0, fade1, apart);
            }
            const streak = 1 + 0.13 * (b - 0.5);
            const shown = under * a;
            rgb[j] += cr * streak * shown;
            rgb[j + 1] += cg * streak * shown;
            rgb[j + 2] += cb * streak * shown;
            // Paint piles up at the sides of a stroke and where the brush lifts off.
            height[i] += shown * thick * (0.45 * b + 0.5 * across * across + 0.25 * u);
            left[i] = under - shown;
            if (left[i] < COVERED) open[row + cx]--;
          }
        }
      }
    }
  }
}

/** Fill whatever still shows between the strokes from one colour per corner of the surface. */
export function fillGround(map: TexelMap, canvas: Canvas, tri: Uint32Array, colour: Float32Array): void {
  const { rgb, left } = canvas;
  for (let i = 0; i < map.count; i++) {
    const a = tri[map.tri[i] * 3] * 3, b = tri[map.tri[i] * 3 + 1] * 3, c = tri[map.tri[i] * 3 + 2] * 3;
    const u = map.wa[i], v = map.wb[i], w = 1 - u - v;
    for (let d = 0; d < 3; d++) rgb[i * 3 + d] += left[i] * (u * colour[a + d] + v * colour[b + d] + w * colour[c + d]);
  }
}

/** Write the paint out as a picture and its thickness, spreading it into the gutters so mip-maps never show bare canvas. */
export function finishTexture(map: TexelMap, canvas: Canvas, gutter: number): { rgba: Uint8Array; height: Uint8Array } {
  const { size, count, at } = map;
  const { rgb, height } = canvas;
  const out = new Uint8Array(size * size * 4);
  let frontier: number[] = [];
  const mean = [0, 0, 0];
  const byte = (x: number): number => (x <= 0 ? 0 : x >= 1 ? 255 : Math.round(x * 255));
  for (let i = 0; i < count; i++) {
    const o = at[i] * 4;
    for (let c = 0; c < 3; c++) {
      out[o + c] = byte(rgb[i * 3 + c]);
      mean[c] += out[o + c];
    }
    out[o + 3] = Math.max(1, byte(0.5 + 0.5 * Math.max(-1, Math.min(1, height[i]))));
  }
  for (let i = 0; i < count; i++) {
    const p = at[i], x = p % size, y = (p - x) / size;
    if ((x > 0 && !out[p * 4 - 1]) || (x < size - 1 && !out[p * 4 + 7]) || (y > 0 && !out[(p - size) * 4 + 3]) || (y < size - 1 && !out[(p + size) * 4 + 3])) frontier.push(p);
  }
  for (let round = 0; round < gutter && frontier.length; round++) {
    const next: number[] = [];
    for (const p of frontier) {
      const x = p % size, y = (p - x) / size;
      for (const q of [x > 0 ? p - 1 : -1, x < size - 1 ? p + 1 : -1, y > 0 ? p - size : -1, y < size - 1 ? p + size : -1]) {
        if (q < 0 || out[q * 4 + 3]) continue;
        for (let c = 0; c < 4; c++) out[q * 4 + c] = out[p * 4 + c];
        next.push(q);
      }
    }
    frontier = next;
  }
  const fill = mean.map((m) => Math.round(m / Math.max(1, count)));
  // The fourth byte carried the paint height while spreading. Split it off and leave the picture opaque.
  const thick = new Uint8Array(size * size);
  for (let i = 0, o = 0; o < out.length; i++, o += 4) {
    if (out[o + 3]) thick[i] = out[o + 3];
    else {
      out[o] = fill[0];
      out[o + 1] = fill[1];
      out[o + 2] = fill[2];
      thick[i] = 128;
    }
    out[o + 3] = 255;
  }
  return { rgba: out, height: thick };
}
