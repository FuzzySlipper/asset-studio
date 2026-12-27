/** Models made of pictures of a thing from its front, its side, its back and from above, or of one that is turned about its middle. */
import type { PixelPicture } from './bake.js';
import { VoxelGrid, type Size3 } from './grid.js';
import { cellsOf, matched, type MatchOptions, type MatchedColor } from './matcher.js';
import type { SurfaceSetSpec } from './model.js';
import { bled, cropped, drawnIn, flipped, regionWithin, withoutBackdrop, type Region } from './pixels.js';
import type { ReferenceSpec, ViewName } from './references.js';
import { BODY, DEFAULT_CUBE, MAX_MODEL, boundsOf, defaultMin, freeMark, resizeBody, type East, type Mark, type ModelBody, type PictureSpec, type Side } from './voxel-model.js';

export interface ViewSource {
  picture: PixelPicture;
  region?: readonly number[];
  flip?: boolean;
}

export interface ViewsOptions extends MatchOptions {
  /** Cubes to the east, the south and up; 0 for as many as the pictures' shapes give. */
  size?: East;
  cube?: number;
  /** Turns the front about its middle. */
  lathe?: boolean;
  /** Colours that are no part of it where they lie outside, such as a shadow on the ground. */
  ignore?: readonly string[];
  /** How much of a cube a picture has to fill, above 0 and up to 1. */
  solid?: number;
  /** Leaves cubes that hang on nothing as they are. */
  loose?: boolean;
}

/** A picture to lay over a side of the cubes. */
export interface ViewPicture {
  name: string;
  spec: PictureSpec;
  picture: PixelPicture;
}

export interface ViewsImport {
  body: ModelBody;
  colors: MatchedColor[];
  /** The part of each picture that lies over the model's grid. */
  views: Partial<Record<ViewName, Pick<ReferenceSpec, 'region' | 'flip'>>>;
  pictures: ViewPicture[];
  /** Cubes that hung on nothing and were left out, and those put in to hold others. */
  dropped: number;
  bridged: number;
  notes: string[];
}

/** The longest side of a model whose size nobody says. */
const LONGEST = 32;
/** Loose lots of cubes this small, for the whole, are specks. */
const SPECK = 0.005;

const indexIn = ([width, height]: Size3, x: number, y: number, z: number) => x + width * (y + height * z);

function besideOf([width, height, depth]: Size3, at: number): number[] {
  const [x, y, z] = [at % width, Math.floor(at / width) % height, Math.floor(at / (width * height))];
  const out: number[] = [];
  if (x > 0) out.push(at - 1);
  if (x < width - 1) out.push(at + 1);
  if (y > 0) out.push(at - width);
  if (y < height - 1) out.push(at + width);
  if (z > 0) out.push(at - width * height);
  if (z < depth - 1) out.push(at + width * height);
  return out;
}

/** Lots of cubes that touch side to side, the largest first. */
export function lotsOf(grid: VoxelGrid): number[][] {
  const seen = new Uint8Array(grid.cells.length);
  const lots: number[][] = [];
  for (let start = 0; start < seen.length; start += 1) {
    if (seen[start] || !grid.cells[start]) continue;
    const lot = [start];
    seen[start] = 1;
    for (let next = 0; next < lot.length; next += 1) {
      for (const beside of besideOf(grid.size, lot[next])) if (!seen[beside] && grid.cells[beside]) (seen[beside] = 1), lot.push(beside);
    }
    lots.push(lot);
  }
  return lots.sort((a, b) => b.length - a.length || a[0] - b[0]);
}

/** Makes one body of a grid: takes specks away, and ties other lots to the largest by the shortest way through the open. */
export function tieTogether(grid: VoxelGrid): { grid: VoxelGrid; dropped: number; bridged: number } {
  const out = grid.clone();
  let [dropped, bridged] = [0, 0];
  const [main, ...others] = lotsOf(out);
  if (!main) return { grid: out, dropped, bridged };
  const total = grid.cells.reduce((sum, slot) => sum + (slot ? 1 : 0), 0);
  let left = 0;
  for (const lot of others) {
    if (lot.length > Math.max(2, total * SPECK)) {
      left += 1;
      continue;
    }
    for (const at of lot) out.cells[at] = 0;
    dropped += lot.length;
  }
  let held = main;
  while (left > 0) {
    const from = new Int32Array(out.cells.length).fill(-1);
    const queue = held.slice();
    for (const at of held) from[at] = at;
    let met = -1;
    for (let next = 0; next < queue.length && met < 0; next += 1) {
      for (const beside of besideOf(out.size, queue[next])) {
        if (from[beside] >= 0) continue;
        from[beside] = queue[next];
        if (out.cells[beside]) {
          met = beside;
          break;
        }
        queue.push(beside);
      }
    }
    const slot = out.cells[met];
    for (let at = from[met]; !out.cells[at]; at = from[at]) {
      out.cells[at] = slot;
      bridged += 1;
    }
    const now = lotsOf(out);
    held = now.find((lot) => lot.includes(main[0]))!;
    left = now.length - 1;
  }
  return { grid: out, dropped, bridged };
}

interface View {
  /** As it is looked at: what is drawn of the picture, mirrored if it says so. */
  picture: PixelPicture;
  /** Where that is on the picture that was given. */
  region: Region;
  flip: boolean;
}

function viewOf(name: ViewName, source: ViewSource, ignore: readonly string[]): View {
  const outer = regionWithin(source.picture, source.region);
  if (!outer) throw new Error(`the ${name}'s part of its picture lies outside of it`);
  const part = withoutBackdrop(cropped(source.picture, outer), ignore);
  const drawn = drawnIn(part);
  if (!drawn) throw new Error(`nothing is drawn on the ${name}'s picture`);
  const picture = cropped(part, drawn);
  return { picture: source.flip ? flipped(picture) : picture, region: [outer[0] + drawn[0], outer[1] + drawn[1], drawn[2], drawn[3]], flip: source.flip ?? false };
}

function sizeOf(views: Partial<Record<ViewName, View>>, { size: given = [0, 0, 0], lathe }: ViewsOptions, notes: string[]): East {
  const front = views.front!.picture;
  const across = (view?: View) => (view ? view.picture.width : 0);
  // The three in pixels of the front, by the views that show them.
  const high = front.height;
  const deep = lathe ? front.width : views.side ? (across(views.side) * front.height) / views.side.picture.height : views.top ? (views.top.picture.height * front.width) / views.top.picture.width : front.width / 2;
  if (!lathe && !views.side && !views.top && !given[1]) notes.push('No picture shows how deep it is, so it is half as deep as it is wide; give --side, --top or the depth in --size.');
  const shape = [front.width, deep, high];
  const known = given.map((edge, axis) => (edge > 0 ? edge / shape[axis] : 0)).filter(Boolean);
  const scale = known.length ? known.reduce((sum, one) => sum + one, 0) / known.length : LONGEST / Math.max(...shape);
  const size = given.map((edge, axis) => (edge > 0 ? edge : Math.max(1, Math.round(shape[axis] * scale)))) as East;
  if (size.some((edge) => edge > MAX_MODEL)) throw new Error(`it would be ${size.join(' × ')} cubes, and ${MAX_MODEL} a side is the most`);
  return size;
}

/**
 * A solid model that has the outlines of its pictures: the cubes that lie within all of them, or within the front turned about
 * its middle. Each cube is of the surface that is nearest to what the view closest to it shows there.
 */
export function importViews(sources: Partial<Record<ViewName, ViewSource>>, id: string, set: SurfaceSetSpec, textures: Readonly<Record<string, PixelPicture>>, options: ViewsOptions = {}): ViewsImport {
  if (!sources.front) throw new Error('a model needs a picture of its front');
  const { lathe = false, solid = 0.5 } = options;
  const notes: string[] = [];
  const views: Partial<Record<ViewName, View>> = {};
  for (const [name, source] of Object.entries(sources) as [ViewName, ViewSource][]) {
    if (lathe && name === 'side') notes.push('The side is not used: --lathe turns the front.');
    else views[name] = viewOf(name, source, options.ignore ?? []);
  }
  const [width, depth, height] = sizeOf(views, options, notes);
  const names = Object.keys(views) as ViewName[];
  const { names: surfaces, pixels } = matched(names.map((name) => views[name]!.picture), set, textures, options);
  const cells = Object.fromEntries(
    names.map((name, at) => [name, cellsOf(pixels[at], views[name]!.picture, name === 'side' ? depth : width, name === 'top' ? depth : height, solid)]),
  ) as Partial<Record<ViewName, Int16Array>>;
  const { front, side, back, top } = cells;
  const size: Size3 = [width, height, depth];
  const row = (y: number) => height - 1 - y;
  const inside = (x: number, y: number, z: number): boolean => {
    if (top && top[z * width + x] < 0) return false;
    if (!lathe) return front![row(y) * width + x] >= 0 && (!back || back[row(y) * width + width - 1 - x] >= 0) && (!side || side[row(y) * depth + depth - 1 - z] >= 0);
    // As far from the middle as the front is there, on the same half of it.
    const [dx, dz] = [((x + 0.5) * 2) / width - 1, ((z + 0.5) * 2) / depth - 1];
    const out = Math.hypot(dx, dz);
    const column = Math.floor(((1 + (dx < 0 ? -out : out)) * width) / 2);
    return column >= 0 && column < width && front![row(y) * width + column] >= 0;
  };
  const filled = new VoxelGrid(size);
  for (let z = 0; z < depth; z += 1) for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) if (inside(x, y, z)) filled.set(x, y, z, 1);
  if (!filled.cells.some(Boolean)) throw new Error('no cube lies within all of its pictures; check that they show the same thing, or make it larger');
  const { grid: shape, dropped, bridged } = options.loose ? { grid: filled, dropped: 0, bridged: 0 } : tieTogether(filled);

  // How far in the first cube is from each way it is looked at.
  const line = { low: [0, 1, 2].map((axis) => new Int32Array(axis === 0 ? height * depth : axis === 1 ? width * depth : width * height).fill(-1)), high: [] as Int32Array[] };
  line.high = line.low.map((one) => one.slice());
  const lineAt = (axis: number, x: number, y: number, z: number) => (axis === 0 ? y + height * z : axis === 1 ? x + width * z : x + width * y);
  const each = (visit: (x: number, y: number, z: number) => void) => {
    for (let z = 0; z < depth; z += 1) for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) if (shape.get(x, y, z)) visit(x, y, z);
  };
  each((x, y, z) => {
    [x, y, z].forEach((edge, axis) => {
      const at = lineAt(axis, x, y, z);
      if (line.low[axis][at] < 0) line.low[axis][at] = edge;
      line.high[axis][at] = Math.max(line.high[axis][at], edge);
    });
  });
  // Of what is turned, any side looks like the front.
  const scaled = (at: number, from: number, to: number) => Math.min(to - 1, Math.floor(((at + 0.5) * to) / from));
  const lateral = (z: number, y: number, east: boolean) =>
    side ? side[row(y) * depth + depth - 1 - z] : lathe ? front![row(y) * width + scaled(east ? depth - 1 - z : z, depth, width)] : -1;
  const shown = new Int32Array(shape.cells.length).fill(-1);
  const waiting: number[] = [];
  each((x, y, z) => {
    let [best, least] = [-1, Infinity];
    const see = (surface: number, far: number) => {
      if (surface >= 0 && far < least) [best, least] = [surface, far];
    };
    const [eastward, upward, southward] = [0, 1, 2].map((axis) => lineAt(axis, x, y, z));
    see(front![row(y) * width + x], line.high[2][southward] - z);
    see(back ? back[row(y) * width + width - 1 - x] : front![row(y) * width + x], z - line.low[2][southward]);
    see(lateral(z, y, true), line.high[0][eastward] - x);
    see(lateral(z, y, false), x - line.low[0][eastward]);
    if (top) see(top[z * width + x], line.high[1][upward] - y);
    const at = indexIn(size, x, y, z);
    shown[at] = best;
    if (best < 0) waiting.push(at);
  });
  // What holds others together is on no picture, so it is as what is beside it.
  for (let more = waiting; more.length; ) {
    const still = more.filter((at) => {
      const beside = besideOf(size, at).find((one) => shown[one] >= 0);
      if (beside !== undefined) shown[at] = shown[beside];
      return beside === undefined;
    });
    if (still.length === more.length) {
      for (const at of still) shown[at] = 0;
      break;
    }
    more = still;
  }

  const counts = new Map<number, number>();
  for (const at of shown) if (at >= 0) counts.set(at, (counts.get(at) ?? 0) + 1);
  const used = [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  const marks: Mark[] = [];
  const slots = new Map(used.map(([at]) => [at, marks.push({ mark: freeMark(surfaces[at], marks.map(({ mark }) => mark)), surface: surfaces[at], part: BODY })]));
  const grid = new VoxelGrid(size);
  shown.forEach((at, cell) => at >= 0 && (grid.cells[cell] = slots.get(at)!));

  // Without the empty rows about it, and with the pictures cut to what is left.
  const bounds = boundsOf(grid)!;
  const kept = bounds.to.map((edge, axis) => edge - bounds.from[axis]) as Size3;
  const cut = resizeBody({ grid } as ModelBody, kept, bounds.from.map((edge) => -edge) as Size3);
  const [x, z] = defaultMin([kept[0], kept[2], kept[1]]);
  const body: ModelBody = { id, cube: options.cube ?? DEFAULT_CUBE, corner: [x, 0, z], grid: cut, marks, parts: {}, clips: {} };
  const left = (name: ViewName): Region => {
    const [w, h] = [views[name]!.picture.width, views[name]!.picture.height];
    const across: [number, number, number] = name === 'side' ? [depth - bounds.to[2], depth - bounds.from[2], depth] : name === 'back' ? [width - bounds.to[0], width - bounds.from[0], width] : [bounds.from[0], bounds.to[0], width];
    const down: [number, number, number] = name === 'top' ? [bounds.from[2], bounds.to[2], depth] : [height - bounds.to[1], height - bounds.from[1], height];
    const pixels = ([from, to, of]: [number, number, number], edge: number) => {
      const low = Math.min(edge - 1, Math.round((from * edge) / of));
      return [low, Math.max(1, Math.round((to * edge) / of) - low)];
    };
    const [[column, wide], [line_, high]] = [pixels(across, w), pixels(down, h)];
    return [column, line_, wide, high];
  };
  const parts = Object.fromEntries(names.map((name) => [name, left(name)])) as Record<ViewName, Region>;
  const told: ViewsImport['views'] = {};
  for (const name of names) {
    const [view, [column, line_, wide, high]] = [views[name]!, parts[name]];
    const start = view.flip ? view.picture.width - column - wide : column;
    told[name] = { region: [view.region[0] + start, view.region[1] + line_, wide, high], ...(view.flip ? { flip: true } : {}) };
  }
  const all = marks.map(({ mark }) => mark);
  const seen = (name: ViewName) => cropped(views[name]!.picture, parts[name]);
  const over = (side_: Side, picture: PixelPicture): ViewPicture => ({ name: side_, spec: { side: side_, marks: all }, picture: bled(picture) });
  const [ahead, aside] = [seen('front'), side ? seen('side') : lathe ? seen('front') : null];
  const pictures = [
    over('south', ahead),
    over('north', back ? seen('back') : flipped(ahead)),
    ...(aside ? [over('east', aside), over('west', lathe ? aside : flipped(aside))] : []),
    ...(top ? [over('top', seen('top'))] : []),
  ];
  const colors = used.map(([at, cubes]) => ({ surface: surfaces[at], cubes }));
  return { body, colors, views: told, pictures, dropped, bridged, notes };
}
