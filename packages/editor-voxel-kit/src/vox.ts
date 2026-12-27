/** MagicaVoxel files as models, their colours taken to the nearest surfaces of a set. */
import { VoxelGrid, type Size3 } from './grid.js';
import type { SurfaceSetSpec } from './model.js';
import type { PixelPicture } from './bake.js';
import { SurfaceMatcher, hexOf, type MatchedColor } from './matcher.js';
import type { Rgb } from './tones.js';
import { BODY, DEFAULT_CUBE, MAX_MODEL, defaultMin, freeMark, trimmed, type Mark, type ModelBody } from './voxel-model.js';

export interface VoxFile {
  models: { size: Size3; cubes: Uint8Array }[];
  /** Red, green and blue of colours 1 to 255, as bytes. */
  colors: Rgb[];
  /** The colours that shine. */
  glowing: Set<number>;
}

export function readVox(bytes: Uint8Array): VoxFile {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const name = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.length < 20 || name(0) !== 'VOX ') throw new Error('this is no MagicaVoxel file');
  const file: VoxFile = { models: [], colors: [], glowing: new Set() };
  let size: Size3 | null = null;
  const text = (at: number): [string, number] => {
    const long = view.getInt32(at, true);
    return [new TextDecoder().decode(bytes.subarray(at + 4, at + 4 + long)), at + 4 + long];
  };
  for (let at = 20; at + 12 <= bytes.length; ) {
    const [kind, long, from] = [name(at), view.getUint32(at + 4, true), at + 12];
    if (from + long > bytes.length) throw new Error('the file ends early');
    if (kind === 'SIZE') size = [view.getUint32(from, true), view.getUint32(from + 4, true), view.getUint32(from + 8, true)];
    else if (kind === 'XYZI' && size) {
      const count = view.getUint32(from, true);
      if (count * 4 + 4 > long) throw new Error('the file ends early');
      file.models.push({ size, cubes: bytes.slice(from + 4, from + 4 + count * 4) });
    } else if (kind === 'RGBA') {
      file.colors = Array.from({ length: 255 }, (_, index) => [...bytes.subarray(from + index * 4, from + index * 4 + 3)] as Rgb);
    } else if (kind === 'MATL') {
      const fields = new Map<string, string>();
      let next = from + 8;
      for (let left = view.getInt32(from + 4, true); left > 0 && next < from + long; left -= 1) {
        const [field, after] = text(next);
        const [value, end] = text(after);
        fields.set(field, value);
        next = end;
      }
      if (fields.get('_type') === '_emit' && Number(fields.get('_emit') ?? 0) > 0) file.glowing.add(view.getInt32(from, true));
    }
    at = from + long; // the children of MAIN follow it, so they are read as they come
  }
  if (!file.models.length) throw new Error('the file has no model');
  return file;
}

export interface VoxImport {
  body: ModelBody;
  /** What each colour became. */
  colors: MatchedColor[];
}

export function importVox(bytes: Uint8Array, id: string, set: SurfaceSetSpec, pictures: Readonly<Record<string, PixelPicture>>, options: { cube?: number; index?: number } = {}): VoxImport {
  const file = readVox(bytes);
  const model = file.models[options.index ?? 0];
  if (!model) throw new Error(`the file has ${file.models.length} models, counted from 0`);
  const [wide, deep, high] = model.size;
  if (Math.max(wide, deep, high) > MAX_MODEL) throw new Error(`the model is ${wide} × ${deep} × ${high} cubes, and ${MAX_MODEL} a side is the most`);
  if (!file.colors.length) throw new Error('the file has no colours of its own; save it once in MagicaVoxel');
  const counts = new Map<number, number>();
  for (let at = 3; at < model.cubes.length; at += 4) counts.set(model.cubes[at], (counts.get(model.cubes[at]) ?? 0) + 1);
  const matcher = new SurfaceMatcher(set, pictures);
  const used = [...counts].sort((a, b) => b[1] - a[1]);
  const colors = used.map(([index, cubes]) => {
    const bytesOf = file.colors[index - 1] ?? [255, 0, 255];
    return { index, cubes, color: hexOf(bytesOf), surface: matcher.names[matcher.nearest(...bytesOf, file.glowing.has(index))] };
  });
  // A mark for each colour, so that any can be given another surface; for very many, one for each surface.
  const each = colors.length <= 40;
  const marks: Mark[] = [];
  const slots = new Map<number, number>();
  for (const { index, surface } of colors) {
    let slot = each ? 0 : marks.findIndex((mark) => mark.surface === surface) + 1;
    if (!slot) slot = marks.push({ mark: freeMark(surface, marks.map(({ mark }) => mark)), surface, part: BODY });
    slots.set(index, slot);
  }
  const grid = new VoxelGrid([wide, high, deep]);
  // Its y runs away from who looks at the front, which is our north.
  for (let at = 0; at < model.cubes.length; at += 4) grid.set(model.cubes[at], model.cubes[at + 2], deep - 1 - model.cubes[at + 1], slots.get(model.cubes[at + 3])!);
  const body = trimmed({ id, cube: options.cube ?? DEFAULT_CUBE, corner: [0, 0, 0], grid, marks, parts: {}, clips: {} });
  const [x, z] = defaultMin([body.grid.size[0], body.grid.size[2], body.grid.size[1]]);
  return { body: { ...body, corner: [x, 0, z] }, colors: colors.map(({ color, surface, cubes }) => ({ color, surface, cubes })) };
}
