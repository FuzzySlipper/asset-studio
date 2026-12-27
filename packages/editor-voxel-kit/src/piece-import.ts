/** Pieces of a kit made of a picture of what is on a wall, and textures that lie over one of them only. */
import type { PixelPicture } from './bake.js';
import { cellsOf, matched, type MatchOptions, type MatchedColor } from './matcher.js';
import type { LayerSpec, PieceSpec, SurfaceSetSpec, SurfaceSpec } from './model.js';
import { bled, cropped, drawnIn, regionWithin, withoutBackdrop, type Region } from './pixels.js';
import { freeMark } from './voxel-model.js';

export interface PieceImportOptions extends MatchOptions {
  region?: readonly number[];
  /** Cubes wide and high; 0 for as many as the picture's shape gives. */
  size?: readonly [number, number];
  /** Cubes across a cell. */
  resolution: number;
  /** How far it stands out of the wall, or below 0 how far it is cut into it. 0 only colours the wall. */
  depth: number;
  /** As large as the picture: white is as deep as `depth` says, black is level with the wall. */
  mask?: PixelPicture;
  ignore?: readonly string[];
  solid?: number;
  /** Shows the picture itself on the foremost cubes, as a texture under this name. */
  texture?: { surface: string; asset: string; /** Cubes from the floor to its foot. */ height: number; /** Metres across a cell. */ cell: number };
}

export interface PieceImport {
  piece: PieceSpec;
  colors: MatchedColor[];
  /** What of the picture lies over the piece. */
  region: Region;
  size: [number, number];
  /** The texture, and the surface that shows it. */
  texture?: { picture: PixelPicture; surface: SurfaceSpec };
  notes: string[];
}

/** Pixels across a cube of a texture at the most. */
const FINEST = 32;

function sizeOf([wide, high]: [number, number], { size: [width, height] = [0, 0], resolution, texture }: PieceImportOptions): [number, number] {
  const scale = width ? width / wide : height ? height / high : resolution / Math.max(wide, high);
  const size: [number, number] = [width || Math.max(1, Math.round(wide * scale)), height || Math.max(1, Math.round(high * scale))];
  if (Math.max(...size) > 256) throw new Error(`it would be ${size.join(' × ')} cubes, and 256 a side is the most`);
  // Its middle is at the middle of a cell, between two cubes.
  if (texture && !width && size[0] % 2 !== resolution % 2) size[0] = Math.min(size[0] + 1, resolution);
  return size;
}

/** How bright a picture is over each cell, clear pixels as black. */
function brightness({ width, height, data }: PixelPicture, columns: number, rows: number): number[] {
  return Array.from({ length: columns * rows }, (_, cell) => {
    const [column, row] = [cell % columns, Math.floor(cell / columns)];
    const span = (at: number, of: number, edge: number): [number, number] => [Math.floor((at * edge) / of), Math.max(Math.floor((at * edge) / of) + 1, Math.ceil(((at + 1) * edge) / of - 1e-9))];
    const [[left, right], [top, bottom]] = [span(column, columns, width), span(row, rows, height)];
    let sum = 0;
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        const at = 4 * (y * width + x);
        sum += ((0.2126 * data[at] + 0.7152 * data[at + 1] + 0.0722 * data[at + 2]) * data[at + 3]) / 65025;
      }
    }
    return sum / ((right - left) * (bottom - top));
  });
}

/**
 * The picture where the game shows it over a piece that is placed by hand: textures repeat from the corner of the area, so it is
 * as wide as a cell and as high as some, with the picture in the middle and its foot as high as the piece has it.
 */
function cellTexture(picture: PixelPicture, [width, height]: [number, number], filled: (cell: number) => boolean, { resolution, texture }: PieceImportOptions): { picture: PixelPicture; surface: SurfaceSpec } {
  const { asset, height: foot, cell } = texture!;
  if (width > resolution || width % 2 !== resolution % 2) throw new Error(`a texture lies right only over a piece that is no wider than a cell of ${resolution} cubes and in its middle, so its width is an ${resolution % 2 ? 'odd' : 'even'} number up to that, not ${width}; give --size`);
  const cells = Math.ceil((foot + height) / resolution);
  const fine = Math.max(1, Math.min(FINEST, Math.round(Math.max(picture.width / width, picture.height / height))));
  const [wide, high] = [resolution * fine, cells * resolution * fine];
  const [left, top] = [((resolution - width) / 2) * fine, high - (foot + height) * fine];
  const data = new Uint8ClampedArray(wide * high * 4);
  for (let y = 0; y < height * fine; y += 1) {
    for (let x = 0; x < width * fine; x += 1) {
      // What lies beside its cubes would show on their sides, which are the texture carried on.
      if (!filled(Math.floor(y / fine) * width + Math.floor(x / fine))) continue;
      const from = 4 * (Math.floor(((y + 0.5) * picture.height) / (height * fine)) * picture.width + Math.floor(((x + 0.5) * picture.width) / (width * fine)));
      for (let part = 0; part < 4; part += 1) data[4 * ((top + y) * wide + left + x) + part] = picture.data[from + part];
    }
  }
  return { picture: bled({ width: wide, height: high, data }, true), surface: { texture: asset, size: [cell, cell * cells], roughness: 0.9 } };
}

export function importPiece(source: PixelPicture, set: SurfaceSetSpec, textures: Readonly<Record<string, PixelPicture>>, options: PieceImportOptions): PieceImport {
  const { depth, mask, solid = 0.5, texture } = options;
  const outer = regionWithin(source, options.region);
  if (!outer) throw new Error('that part lies outside of the picture');
  const whole = withoutBackdrop(cropped(source, outer), options.ignore ?? []);
  const drawn = drawnIn(whole);
  if (!drawn) throw new Error('nothing is drawn on the picture');
  if (mask && (mask.width !== source.width || mask.height !== source.height)) throw new Error(`the depth mask is ${mask.width} × ${mask.height} pixels, and its picture ${source.width} × ${source.height}`);
  const region: Region = [outer[0] + drawn[0], outer[1] + drawn[1], drawn[2], drawn[3]];
  const picture = cropped(whole, drawn);
  const size = sizeOf([picture.width, picture.height], options);
  const [columns, rows] = size;
  const { names, pixels } = matched([picture], set, textures, options);
  const cells = cellsOf(pixels[0], picture, columns, rows, solid);
  if (!cells.some((at) => at >= 0)) throw new Error('no cube of it is filled; make it larger');
  const deeper = mask ? brightness(cropped(mask, region), columns, rows) : null;
  const far = (cell: number) => Math.round((deeper ? deeper[cell] : 1) * Math.abs(depth));

  const layersOf = (surface: string, out: number): LayerSpec[] => {
    const front = texture?.surface ?? surface;
    if (!out) return [{ from: -1, to: 0, surface: front }];
    if (depth < 0) return [{ from: -out, to: 0 }, { from: -out - 1, to: -out, surface: front }];
    return texture && out > 1 ? [{ from: 0, to: out - 1, surface }, { from: out - 1, to: out, surface: front }] : [{ from: 0, to: out, surface: front }];
  };
  const counts = new Map<string, { layers: LayerSpec[]; surface: string; count: number }>();
  const keys = Array.from(cells, (at, cell) => {
    if (at < 0) return null;
    const layers = layersOf(names[at], far(cell));
    const key = JSON.stringify(layers);
    const there = counts.get(key);
    if (there) there.count += 1;
    else counts.set(key, { layers, surface: names[at], count: 1 });
    return key;
  });
  const used = [...counts].sort((a, b) => b[1].count - a[1].count);
  const marks = new Map<string, string>();
  for (const [key, { surface }] of used) marks.set(key, freeMark(surface, marks.values()));
  const lines = Array.from({ length: rows }, (_, row) => keys.slice(row * columns, (row + 1) * columns).map((key) => (key === null ? ' ' : marks.get(key)!)).join(''));
  const surfaces = new Map<string, number>();
  for (const at of cells) if (at >= 0) surfaces.set(names[at], (surfaces.get(names[at]) ?? 0) + 1);
  const notes: string[] = [];
  if (columns > options.resolution) notes.push(`It is ${columns} cubes wide, more than the ${options.resolution} of a cell, so it goes only on walls of several cells.`);
  return {
    piece: { rows: lines, legend: Object.fromEntries(used.map(([key, { layers }]) => [marks.get(key)!, layers])) },
    colors: [...surfaces].sort((a, b) => b[1] - a[1]).map(([surface, cubes]) => ({ surface, cubes })),
    region,
    size,
    ...(texture ? { texture: cellTexture(picture, size, (cell) => cells[cell] >= 0, options) } : {}),
    notes,
  };
}
