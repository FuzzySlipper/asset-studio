/**
 * The faces of a model as few rectangles, and one picture with a place for each of them: its surface's texture with the
 * tone of every cube on it, as the game's voxel shader would give it.
 */
import type { Size3, VoxelGrid } from './grid.js';
import type { SurfaceSetSpec, SurfaceSpec } from './model.js';
import { FACE_AXES } from './relief.js';
import { LINEAR, linearHex, toByte, tonerOf, type Rgb } from './tones.js';
import { FACES, placeOf, type ModelBody } from './voxel-model.js';

/** 8-bit RGBA from the top row down. */
export interface PixelPicture {
  width: number;
  height: number;
  data: ArrayLike<number>;
}

export interface BakeOptions {
  /** Pixels across a cube. */
  texels?: number;
  /** What each cube moves with. Faces between cubes that part are kept. */
  jointOf?: ArrayLike<number>;
  /** What the model's pictures show, by their names. Those that are not here are left out. */
  images?: Readonly<Record<string, PixelPicture>>;
  /** Max run length in cubes for greedy face merging (default 48; set 1 for per-voxel exposed faces). */
  maxRun?: number;
}

export interface BakedModel {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  joints: Uint16Array;
  /** The triangles of each surface. */
  groups: { surface: string; indices: Uint32Array }[];
  atlas: { width: number; height: number; rgb: Uint8Array };
}

export const DEFAULT_TEXELS = 4;
/** Cubes along a rectangle at the most, so that none is too long for the picture. */
const LONGEST = 48;
const MAX_ATLAS = 4096;
/** How bright a corner is with three cubes about it, as the Engine bakes it. */
const CLOSED = 0.4;

/** Marks a face between cubes that part, above any slot and joint. */
const INNER = 2 ** 40;
/** By how much of a cube faces run over each other, so that nothing shines through where three of them meet. */
const LAP = 0.002;

interface Quad {
  side: number;
  /** The low cube, and how many it runs along the two axes of its side. */
  cube: Size3;
  runs: [number, number];
  slot: number;
  joint: number;
  /** Between cubes that part, and out of sight until they do. */
  inner: boolean;
}

/** Rectangles of one material and joint that cover every face that shows. */
export function greedyFaces(grid: VoxelGrid, slotOf: (slot: number) => number, jointOf?: ArrayLike<number>, maxRun = LONGEST): Quad[] {
  const quads: Quad[] = [];
  const limit = Math.max(1, maxRun);
  const index = (at: readonly number[]) => at[0] + grid.size[0] * (at[1] + grid.size[1] * at[2]);
  for (let side = 0; side < 6; side += 1) {
    const [axis, step] = [side >> 1, side & 1 ? -1 : 1];
    const [u, v] = FACE_AXES[side];
    const [wide, high] = [grid.size[u], grid.size[v]];
    const mask = new Float64Array(wide * high);
    for (let level = 0; level < grid.size[axis]; level += 1) {
      const at: Size3 = [0, 0, 0];
      at[axis] = level;
      for (at[v] = 0; at[v] < high; at[v] += 1) {
        for (at[u] = 0; at[u] < wide; at[u] += 1) {
          const slot = grid.get(...at);
          let key = 0;
          if (slot) {
            const beside: Size3 = [...at];
            beside[axis] += step;
            const joint = jointOf?.[index(at)] ?? 0;
            const inner = grid.get(...beside) !== 0;
            if (!inner || (jointOf?.[index(beside)] ?? 0) !== joint) key = slotOf(slot) + 65536 * (joint + 1) + (inner ? INNER : 0);
          }
          mask[at[u] + wide * at[v]] = key;
        }
      }
      for (let row = 0; row < high; row += 1) {
        for (let column = 0; column < wide; column += 1) {
          const key = mask[column + wide * row];
          if (!key) continue;
          let across = 1;
          while (across < limit && column + across < wide && mask[column + across + wide * row] === key) across += 1;
          let up = 1;
          const same = (line: number) => {
            for (let x = column; x < column + across; x += 1) if (mask[x + wide * line] !== key) return false;
            return true;
          };
          while (up < limit && row + up < high && same(row + up)) up += 1;
          for (let line = row; line < row + up; line += 1) mask.fill(0, column + wide * line, column + across + wide * line);
          const cube: Size3 = [0, 0, 0];
          [cube[axis], cube[u], cube[v]] = [level, column, row];
          quads.push({ side, cube, runs: [across, up], slot: key % 65536, joint: Math.floor((key % INNER) / 65536) - 1, inner: key >= INNER });
        }
      }
    }
  }
  return quads;
}

interface Place {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Places rectangles in rows on the smallest picture of whole powers of two that holds them. */
function pack(sizes: readonly (readonly [number, number])[]): { width: number; height: number; places: Place[] } {
  const order = sizes.map((_, at) => at).sort((a, b) => sizes[b][1] - sizes[a][1] || sizes[b][0] - sizes[a][0] || a - b);
  let best: { width: number; height: number; places: Place[] } | null = null;
  const widest = Math.max(1, ...sizes.map(([width]) => width));
  for (let width = 16; width <= MAX_ATLAS; width *= 2) {
    if (width < widest) continue;
    const places: Place[] = new Array(sizes.length);
    let [x, y, row] = [0, 0, 0];
    for (const at of order) {
      const [w, h] = sizes[at];
      if (x + w > width) [x, y, row] = [0, y + row, 0];
      places[at] = { x, y, width: w, height: h };
      x += w;
      row = Math.max(row, h);
    }
    let height = 16;
    while (height < y + row) height *= 2;
    if (height <= MAX_ATLAS && (!best || width * height < best.width * best.height || (width * height === best.width * best.height && Math.max(width, height) < Math.max(best.width, best.height)))) {
      best = { width, height, places };
    }
  }
  if (!best) throw new Error(`its faces need a picture of more than ${MAX_ATLAS} pixels a side; give a cube fewer pixels`);
  return best;
}

/** The light of a place on a picture that lies `size` metres wide and high, by the mean of the pixels under it. */
function sampler(picture: PixelPicture | undefined, size: readonly [number, number], tint: Rgb, cube: number, texels: number): (across: number, up: number) => Rgb {
  if (!picture) return () => tint;
  const { width, height, data } = picture;
  const [perAcross, perUp] = [(cube / (size[0] || 1)) * width, (cube / (size[1] || 1)) * height];
  const span = (middle: number, wide: number): [number, number] => {
    if (wide <= 1.0001) return [Math.floor(middle + 1e-6), Math.floor(middle + 1e-6)];
    const from = Math.ceil(middle - wide / 2 - 0.5 - 1e-6);
    return [from, Math.max(from, Math.ceil(middle + wide / 2 - 0.5 - 1e-6) - 1)];
  };
  const wrap = (at: number, edge: number) => ((at % edge) + edge) % edge;
  return (across, up) => {
    const [left, right] = span(across * perAcross, perAcross / texels);
    const [top, bottom] = span(-up * perUp, perUp / texels);
    const sum: Rgb = [0, 0, 0];
    for (let y = top; y <= bottom; y += 1) {
      for (let x = left; x <= right; x += 1) {
        const at = 4 * (wrap(y, height) * width + wrap(x, width));
        for (let part = 0; part < 3; part += 1) sum[part] += LINEAR[data[at + part]];
      }
    }
    const count = (right - left + 1) * (bottom - top + 1);
    return sum.map((part, at) => (part / count) * tint[at]) as Rgb;
  };
}

/** How open a place on a side is, from the half cubes about it, as the lab's own faces have it. */
function cornerLight(grid: VoxelGrid, side: number, cube: Size3, across: number, up: number): number {
  const [u, v] = FACE_AXES[side];
  const at: Size3 = [...cube];
  at[side >> 1] += side & 1 ? -1 : 1;
  const solid = (halfU: number, halfV: number): number => {
    at[u] = halfU >> 1;
    at[v] = halfV >> 1;
    return grid.get(...at) ? 1 : 0;
  };
  const [hu, hv] = [Math.floor(across * 2), Math.floor(up * 2)];
  const level = (cu: number, cv: number): number => {
    const [besideU, besideV] = [solid(hu + (cu ? 1 : -1), hv), solid(hu, hv + (cv ? 1 : -1))];
    return besideU && besideV ? 0 : 3 - besideU - besideV - solid(hu + (cu ? 1 : -1), hv + (cv ? 1 : -1));
  };
  const [tu, tv] = [across * 2 - hu, up * 2 - hv];
  const mean = (level(0, 0) * (1 - tu) + level(1, 0) * tu) * (1 - tv) + (level(0, 1) * (1 - tu) + level(1, 1) * tu) * tv;
  return CLOSED + ((1 - CLOSED) * mean) / 3;
}

/** The colour of a place on a picture and how much of it is drawn, over so wide and high a part of it. Shares run from its upper left. */
function panelSampler({ width, height, data }: PixelPicture, wide: number, high: number): (across: number, down: number) => [Rgb, number] {
  const span = (middle: number, share: number, edge: number): [number, number] => {
    const at = Math.min(edge - 1, Math.max(0, Math.floor(middle * edge)));
    if (share * edge <= 1.0001) return [at, at];
    const from = Math.max(0, Math.ceil((middle - share / 2) * edge - 0.5 - 1e-6));
    return [Math.min(from, edge - 1), Math.min(edge - 1, Math.max(from, Math.ceil((middle + share / 2) * edge - 0.5 - 1e-6) - 1))];
  };
  return (across, down) => {
    const [[left, right], [top, bottom]] = [span(across, wide, width), span(down, high, height)];
    const sum: Rgb = [0, 0, 0];
    let drawn = 0;
    for (let y = top; y <= bottom; y += 1) {
      for (let x = left; x <= right; x += 1) {
        const at = 4 * (y * width + x);
        const share = data[at + 3] / 255;
        drawn += share;
        for (let part = 0; part < 3; part += 1) sum[part] += LINEAR[data[at + part]] * share;
      }
    }
    return [sum.map((part) => part / Math.max(drawn, 1e-6)) as Rgb, drawn / ((right - left + 1) * (bottom - top + 1))];
  };
}

/** What the pictures of a model lay over the sides of its cubes: by cube and side, the colour of a place in the grid. */
function panelsOf(body: ModelBody, images: Readonly<Record<string, PixelPicture>>, texels: number): Map<number, (at: Size3) => [Rgb, number]> {
  const panels = new Map<number, (at: Size3) => [Rgb, number]>();
  const [width, height] = body.grid.size;
  for (const [name, spec] of Object.entries(body.pictures ?? {})) {
    const place = images[name] && placeOf(body, spec);
    if (!place) continue;
    const { axis, high } = FACES[spec.side];
    const { from, to, right, down } = place;
    const share = (at: Size3, way: Size3) => way.reduce((sum, one, k) => sum + (one ? (one > 0 ? at[k] - from[k] : to[k] - at[k]) / (to[k] - from[k]) : 0), 0);
    const cubes = (way: Size3) => way.reduce((sum, one, k) => sum + Math.abs(one) * (to[k] - from[k]), 0);
    const sample = panelSampler(images[name], 1 / (cubes(right) * texels), 1 / (cubes(down) * texels));
    const show = (at: Size3) => sample(share(at, right), share(at, down));
    for (const [x, y, z] of place.cubes) panels.set(6 * (x + width * (y + height * z)) + axis * 2 + (high ? 0 : 1), show);
  }
  return panels;
}

/** The mesh of a model, about its middle at the floor and in metres, with its picture. */
export function bakeModel(body: ModelBody, set: SurfaceSetSpec | null, pictures: Readonly<Record<string, PixelPicture>>, options: BakeOptions = {}): BakedModel {
  const texels = options.texels ?? DEFAULT_TEXELS;
  const { grid, corner, cube } = body;
  const surfaces = [...new Set(body.marks.map((mark) => mark.surface))];
  const quads = greedyFaces(grid, (slot) => surfaces.indexOf(body.marks[slot - 1].surface) + 1, options.jointOf, options.maxRun);
  const order = Object.keys(set?.surfaces ?? {});

  /** Where a side is on its picture, in cubes: pictures stand upright on sides, and lie with the north up. */
  const spanOf = ({ side, cube: at, runs }: Quad): { left: number; low: number; wide: number; high: number } => {
    const run: Size3 = [1, 1, 1];
    [run[FACE_AXES[side][0]], run[FACE_AXES[side][1]]] = runs;
    // Counted from the middle of the model, so that a pattern stays where it is when the model grows.
    const [x, y, z] = at.map((edge, axis) => edge + corner[axis]);
    if (side >> 1 === 0) return { left: z, low: y, wide: run[2], high: run[1] };
    if (side >> 1 === 1) return { left: x, low: -(z + run[2]), wide: run[0], high: run[2] };
    return { left: x, low: y, wide: run[0], high: run[1] };
  };
  const spans = quads.map(spanOf);
  // A pixel more on every side, the same as the one beside it, for whoever samples between pixels.
  const { width, height, places } = pack(spans.map(({ wide, high }) => [wide * texels + 2, high * texels + 2] as const));

  const baked: BakedModel = {
    positions: new Float32Array(quads.length * 12),
    normals: new Float32Array(quads.length * 12),
    uvs: new Float32Array(quads.length * 8),
    joints: new Uint16Array(quads.length * 4),
    groups: [],
    atlas: { width, height, rgb: new Uint8Array(width * height * 3) },
  };
  const looks = surfaces.map((name) => {
    const spec: SurfaceSpec | undefined = set?.surfaces[name];
    return {
      sample: sampler(pictures[spec?.texture ?? ''], spec?.size ?? [1, 1], linearHex(spec?.color, spec ? '#ffffff' : '#ff00ff'), cube, texels),
      tone: tonerOf(spec, Math.max(0, order.indexOf(name))),
    };
  });
  const triangles: number[][] = surfaces.map(() => []);
  const panels = panelsOf(body, options.images ?? {}, texels);
  quads.forEach((quad, at) => {
    const { side, runs, slot } = quad;
    const axis = side >> 1;
    const positive = (side & 1) === 0;
    const [u, v] = FACE_AXES[side];
    const [span, place] = [spans[at], places[at]];
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ].forEach(([alongU, alongV], which) => {
      const point: Size3 = [...quad.cube];
      point[axis] += positive ? 1 : 0;
      point[u] += alongU * runs[0];
      point[v] += alongV * runs[1];
      const vertex = at * 4 + which;
      const out = [0, 0, 0];
      if (!quad.inner) [out[u], out[v]] = [alongU ? LAP : -LAP, alongV ? LAP : -LAP];
      for (let k = 0; k < 3; k += 1) baked.positions[vertex * 3 + k] = (point[k] + corner[k] + out[k]) * cube;
      baked.normals[vertex * 3 + axis] = positive ? 1 : -1;
      const [px, py, pz] = point.map((edge, k) => edge + corner[k]);
      const [across, up] = axis === 0 ? [pz, py] : axis === 1 ? [px, -pz] : [px, py];
      baked.uvs[vertex * 2] = (place.x + 1 + (across - span.left) * texels) / width;
      baked.uvs[vertex * 2 + 1] = (place.y + 1 + (span.low + span.high - up) * texels) / height;
      baked.joints[vertex] = quad.joint;
    });
    const [a, b, c, d] = (positive ? [0, 1, 2, 3] : [0, 3, 2, 1]).map((which) => at * 4 + which);
    triangles[slot - 1].push(a, b, c, a, c, d);

    const { sample, tone } = looks[slot - 1];
    const { rgb } = baked.atlas;
    for (let row = 0; row < place.height; row += 1) {
      const up = span.low + span.high - (Math.min(Math.max(row - 1, 0), place.height - 3) + 0.5) / texels;
      for (let column = 0; column < place.width; column += 1) {
        const across = span.left + (Math.min(Math.max(column - 1, 0), place.width - 3) + 0.5) / texels;
        // Back to the grid, for what stands about the place.
        const here: Size3 =
          axis === 0
            ? [quad.cube[0], up - corner[1], across - corner[2]]
            : axis === 1
              ? [across - corner[0], quad.cube[1], -up - corner[2]]
              : [across - corner[0], up - corner[1], quad.cube[2]];
        const open = cornerLight(grid, side, quad.cube, here[u], here[v]);
        let color = tone(sample(across, up), across, up, open);
        if (panels.size) {
          const inCube = (k: number) => Math.min(grid.size[k] - 1, Math.max(0, Math.floor(here[k])));
          const panel = quad.inner ? undefined : panels.get(6 * (inCube(0) + grid.size[0] * (inCube(1) + grid.size[1] * inCube(2))) + side);
          if (panel) {
            const [over, share] = panel(here);
            color = color.map((part, one) => part + (over[one] - part) * share) as Rgb;
          }
        }
        const pixel = 3 * ((place.y + row) * width + place.x + column);
        for (let part = 0; part < 3; part += 1) rgb[pixel + part] = toByte(color[part]);
      }
    }
  });
  baked.groups = surfaces.map((surface, at) => ({ surface, indices: Uint32Array.from(triangles[at]) })).filter(({ indices }) => indices.length);
  return baked;
}
