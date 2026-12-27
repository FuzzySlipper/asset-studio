import type { RasterImage } from '../skin/png';
import { faceNormals, type Part } from './figure';
import { resized } from './pixels';
import type { Thinned } from './thin';

/** Part of a picture that is moved to the shared one, and where it lands. */
interface Cell {
  image: RasterImage;
  box: [number, number, number, number];
  /** Pixels a metre in the picture it comes from, and how much it matters against skin and cloth. */
  density: number;
  worth: number;
  at?: [number, number, number, number];
}

export interface Placed {
  piece: Thinned;
  /** Which cell each triangle's corner reads from. */
  cell: Int32Array;
}

const WORTH: Partial<Record<Part['role'], number>> = { teeth: 0.7, eye: 2 };
const HEAD = 1.7;

function flat(part: Part, tri: Uint32Array): RasterImage {
  const factor = part.material.pbrMetallicRoughness?.baseColorFactor ?? [1, 1, 1], sum = [0, 0, 0];
  if (part.col) for (const i of tri) for (let c = 0; c < 3; c++) sum[c] += part.col[4 * i + c] / tri.length;
  const rgb = factor.slice(0, 3).map((f, c) => {
    const v = f * (part.col ? sum[c] : 1);
    return Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055));
  });
  return { width: 16, height: 16, channels: 4, data: Uint8Array.from({ length: 1024 }, (_, i) => (i % 4 === 3 ? 255 : rgb[i % 4])) };
}

function tinted(image: RasterImage, factor?: number[]): RasterImage {
  if (!factor || factor.slice(0, 3).every((f) => f > 0.999)) return image;
  // The factor works on light, the picture holds sRGB; a power of 1/2.2 is within a level of the exact curve.
  const k = factor.map((f) => f ** (1 / 2.2)), data = Uint8Array.from(image.data);
  for (let i = 0; i < data.length; i += image.channels) for (let c = 0; c < Math.min(3, image.channels); c++) data[i + c] = Math.round(data[i + c] * k[c]);
  return { ...image, data };
}

function rgba(image: RasterImage): RasterImage {
  if (image.channels === 4) return image;
  const n = image.width * image.height, data = new Uint8Array(4 * n);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) data[4 * i + c] = image.data[image.channels * i + Math.min(c, image.channels - 1)];
    data[4 * i + 3] = 255;
  }
  return { width: image.width, height: image.height, channels: 4, data };
}

function pack(sizes: [number, number][], S: number): [number, number][] | undefined {
  let free: [number, number, number, number][] = [[0, 0, S, S]];
  const out: [number, number][] = [];
  for (const id of sizes.map((_, i) => i).sort((a, b) => Math.max(...sizes[b]) - Math.max(...sizes[a]))) {
    const [w, h] = sizes[id];
    let best: [number, number, number] | undefined;
    for (const [fx, fy, fw, fh] of free) {
      if (fw < w || fh < h) continue;
      const waste = Math.min(fw - w, fh - h);
      if (!best || waste < best[0] || (waste === best[0] && (fy < best[2] || (fy === best[2] && fx < best[1])))) best = [waste, fx, fy];
    }
    if (!best) return undefined;
    const [, x, y] = best;
    out[id] = [x, y];
    const next: typeof free = [];
    for (const f of free) {
      const [fx, fy, fw, fh] = f;
      if (x >= fx + fw || x + w <= fx || y >= fy + fh || y + h <= fy) {
        next.push(f);
        continue;
      }
      for (const r of [[fx, fy, x - fx, fh], [x + w, fy, fx + fw - x - w, fh], [fx, fy, fw, y - fy], [fx, y + h, fw, fy + fh - y - h]] as typeof free) if (r[2] > 0 && r[3] > 0) next.push(r);
    }
    free = next.filter((r, i) => !next.some((q, j) => j !== i && r[0] >= q[0] && r[1] >= q[1] && r[0] + r[2] <= q[0] + q[2] && r[1] + r[3] <= q[1] + q[3] && (j < i || r.some((v, k) => v !== q[k]))));
  }
  return out;
}

/** Splits a piece where its picture falls into separate islands, so the empty space between them is not carried along. */
function islands(part: Part, tri: Uint32Array): Int32Array {
  const up = new Map<number, number>();
  const root = (v: number): number => {
    let r = v;
    while ((up.get(r) ?? r) !== r) r = up.get(r)!;
    up.set(v, r);
    return r;
  };
  for (let t = 0; t < tri.length; t += 3) {
    up.set(root(tri[t]), root(tri[t + 1]));
    up.set(root(tri[t + 1]), root(tri[t + 2]));
  }
  const boxes = new Map<number, [number, number, number, number]>();
  for (const v of tri) {
    const r = root(v), x = part.uv[2 * v], y = part.uv[2 * v + 1], b = boxes.get(r);
    if (b) boxes.set(r, [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)]);
    else boxes.set(r, [x, y, x, y]);
  }
  // Islands whose boxes touch travel together.
  let groups = [...boxes].map(([r, b]) => ({ roots: [r], b }));
  for (let merged = true; merged;) {
    merged = false;
    const next: typeof groups = [];
    for (const g of groups) {
      const hit = next.find((o) => g.b[0] < o.b[2] + 0.01 && g.b[2] > o.b[0] - 0.01 && g.b[1] < o.b[3] + 0.01 && g.b[3] > o.b[1] - 0.01);
      if (!hit) {
        next.push(g);
        continue;
      }
      merged = true;
      hit.roots.push(...g.roots);
      hit.b = [Math.min(hit.b[0], g.b[0]), Math.min(hit.b[1], g.b[1]), Math.max(hit.b[2], g.b[2]), Math.max(hit.b[3], g.b[3])];
    }
    groups = next;
  }
  const of = new Map(groups.flatMap((g, i) => g.roots.map((r) => [r, i] as const)));
  return Int32Array.from({ length: tri.length / 3 }, (_, t) => of.get(root(tri[3 * t]))!);
}

/**
 * Moves the paint of every opaque part into one picture. Each part gets pixels by its real size, the
 * face more than its share, and none gets more than its own picture had.
 */
export function gather(pieces: Thinned[], pictureOf: (part: Part) => RasterImage | undefined, largest: number): { picture: RasterImage; uv: (piece: number, corner: number) => [number, number]; density: number } {
  const cells: Cell[] = [], cellOf: Int32Array[] = [], loose: boolean[] = [], shared = new Map<string, number>(), plain = new Map<number, RasterImage>();
  pieces.forEach(({ part, tri, head }, id) => {
    const source = pictureOf(part);
    if (!source) {
      loose[id] = true;
      cells.push({ image: flat(part, tri), box: [0, 0, 16, 16], density: Infinity, worth: 1 });
      cellOf.push(new Int32Array(tri.length / 3).fill(cells.length - 1));
      return;
    }
    let image = plain.get(part.materialId);
    if (!image) plain.set(part.materialId, (image = tinted(rgba(source), part.material.pbrMetallicRoughness?.baseColorFactor)));
    const group = islands(part, tri), { area } = faceNormals(part.pos, tri), n = Math.max(...group) + 1, mine = new Int32Array(tri.length / 3);
    for (let g = 0; g < n; g++) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, flatArea = 0, real = 0;
      group.forEach((k, t) => {
        if (k !== g) return;
        const p = [0, 1, 2].map((c) => [part.uv[2 * tri[3 * t + c]] * image.width, part.uv[2 * tri[3 * t + c] + 1] * image.height]);
        for (const [x, y] of p) {
          x0 = Math.min(x0, x);
          y0 = Math.min(y0, y);
          x1 = Math.max(x1, x);
          y1 = Math.max(y1, y);
        }
        flatArea += Math.abs((p[1][0] - p[0][0]) * (p[2][1] - p[0][1]) - (p[1][1] - p[0][1]) * (p[2][0] - p[0][0])) / 2;
        real += area[t];
      });
      const box: Cell['box'] = [Math.floor(x0) - 6, Math.floor(y0) - 6, Math.ceil(x1) + 6, Math.ceil(y1) + 6];
      const key = `${part.materialId}:${box.map((v) => Math.round(v / 8)).join()}`, cell = { image, box, density: Math.sqrt(flatArea / Math.max(real, 1e-9)), worth: head ? HEAD : WORTH[part.role] ?? 1 };
      // Eyes, and mirrored pieces, often share one spot of paint.
      let at = shared.get(key);
      if (at === undefined) {
        shared.set(key, (at = cells.length));
        cells.push(cell);
      } else {
        const c = cells[at];
        c.box = [Math.min(c.box[0], box[0]), Math.min(c.box[1], box[1]), Math.max(c.box[2], box[2]), Math.max(c.box[3], box[3])];
        c.worth = Math.max(c.worth, cell.worth);
      }
      group.forEach((k, t) => {
        if (k === g) mine[t] = at;
      });
    }
    cellOf.push(mine);
  });

  const sized = (density: number) => cells.map(({ box, density: own, worth }): [number, number] => {
    const s = own === Infinity ? 1 : Math.min(1, (density * worth) / own);
    return [Math.max(4, Math.round((box[2] - box[0]) * s)), Math.max(4, Math.round((box[3] - box[1]) * s))];
  });
  const most = Math.max(...cells.map((c) => (c.density === Infinity ? 0 : c.density / c.worth)), 1);
  let S = 256, places = pack(sized(most), S), density = most;
  while (!places && S < largest) places = pack(sized(most), (S *= 2));
  for (; !places; places = pack(sized(density), S)) density *= 0.985;
  const data = new Uint8Array(4 * S * S), sizes = sized(density);
  for (let i = 0; i < data.length; i += 4) data.set([110, 80, 60, 255], i);
  cells.forEach((c, i) => {
    const [w, h] = sizes[i], [x, y] = places[i], px = resized(c.image, ...c.box, w, h);
    c.at = [x, y, w, h];
    for (let r = 0; r < h; r++) data.set(px.subarray(4 * r * w, 4 * (r + 1) * w), 4 * ((y + r) * S + x));
  });
  return {
    picture: { width: S, height: S, channels: 4, data },
    density,
    uv: (piece, corner) => {
      const { part, tri } = pieces[piece], c = cells[cellOf[piece][Math.floor(corner / 3)]], [x, y, w, h] = c.at!, v = tri[corner];
      if (loose[piece]) return [(x + w / 2) / S, (y + h / 2) / S];
      return [(x + ((part.uv[2 * v] * c.image.width - c.box[0]) * w) / (c.box[2] - c.box[0])) / S, (y + ((part.uv[2 * v + 1] * c.image.height - c.box[1]) * h) / (c.box[3] - c.box[1])) / S];
    },
  };
}
