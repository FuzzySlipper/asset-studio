/**
 * Prefabs and effects of the game that are seen on a model in the lab: a quill on a desk, leaves on a trunk. A model has
 * them in its own definition like its references, as the game reads neither. What is here says where each picture and mesh
 * of them goes and how it is drawn, as `PrefabRenderer` and `FxBuilder` of Tales do; the stage draws it.
 */
import type { Size3 } from './grid.js';
import { localId, type KitFile } from './model.js';
import { besideFile, type Stands } from './voxel-model.js';

export type OverlayFacing = 'north' | 'east' | 'south' | 'west';
export const OVERLAY_FACINGS: readonly OverlayFacing[] = ['north', 'east', 'south', 'west'];

export interface OverlaySpec {
  /** The id of a prefab, or of an effect alone. */
  prefab?: string;
  fx?: string;
  /** The file it is in, from the folder of the model's. */
  file: string;
  /** From the origin of the model, east, up and south: as an area says it of a feature in the same cell. */
  offset?: number[];
  scale?: number;
  /** Metres across a cell of the area, which offsets and heights count in; 1 where it is not said, and all is in metres. */
  cell_size?: number;
  /** A state of the prefab by its id. */
  state?: string;
  /** Turns meshes. */
  facing?: OverlayFacing;
  /** Quarter turns clockwise that the area turns the model by. The overlay is seen as it is to the model there. */
  turn?: number;
}

/** A file of prefabs, with whatever these show. `folder` is where the module of each is, among the paths of the files. */
export interface PrefabFile {
  definitions: { folder: string; spec: Record<string, unknown> }[];
}

export interface OverlayClip {
  frames: number[];
  /** How long each shows. */
  ms: number[];
  loop: boolean;
  /** Where it starts again from. */
  loopFrom: number;
}

/** A picture that turns to the camera. */
export interface OverlaySprite {
  kind: 'sprite';
  /** Where it stands, in metres from the origin of the model. */
  at: Size3;
  /** In metres. It is as wide as a frame is for it. */
  height: number;
  /** What of a frame is at that place, from its lower left, where it is not the middle of its foot; in pixels from the upper left. */
  anchor: [number, number] | null;
  image: string;
  nearest: boolean;
  /** Pixels of a frame, where the image has several. */
  frame: [number, number] | null;
  clip: OverlayClip | null;
  billboard: 'cylindrical' | 'spherical';
  blend: 'opaque' | 'mask' | 'alpha' | 'additive';
  cutoff: number;
  tint: string;
  /** Light of its own, added to every pixel of it that shows. */
  glow: { color: string; strength: number } | null;
}

export interface OverlayMaterial {
  texture: { image: string; nearest: boolean } | null;
  normal: { image: string; nearest: boolean } | null;
  normalScale: number;
  color: string;
  glow: string | null;
  roughness: number;
  metalness: number;
  alpha: 'opaque' | 'mask' | 'blend';
  cutoff: number;
  doubleSided: boolean;
  /** The share of its own picture it shines with where no light falls. */
  lift: number;
  /** Whether the material uses foliage lighting (enabling optional grazing-angle Bayer dissolve in preview). */
  foliageLighting: boolean;
}

export interface OverlayMesh {
  kind: 'mesh';
  at: Size3;
  scale: number;
  /** About the vertical, as three.js turns. */
  turnDeg: number;
  file: string;
  tint: string;
  /** What takes the place of its materials, by their names or `*`. */
  materials: Record<string, OverlayMaterial>;
}

export type OverlayLayer = OverlaySprite | OverlayMesh;

export interface OverlayLayers {
  layers: OverlayLayer[];
  /** What cannot be shown. */
  notes: string[];
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const objects = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const number = (value: unknown, otherwise: number): number => (typeof value === 'number' && Number.isFinite(value) ? value : otherwise);
const share = (value: unknown, otherwise: number): number => Math.max(0, Math.min(1, number(value, otherwise)));
const triple = (value: unknown): Size3 => (Array.isArray(value) && value.length === 3 ? (value.map((one) => number(one, 0)) as Size3) : [0, 0, 0]);
/** `#rgb`, `#rrggbb` or `#rrggbbaa`. */
const color = (value: unknown, otherwise: string): string => (/^#?([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(text(value)) ? `#${text(value).replace('#', '')}` : otherwise);

/** How high in a cell the game puts a prefab that is anchored there. */
const ANCHORS: Readonly<Record<string, number>> = { floor: 0, wall: 0.45, ceiling: 0.85 };
const TURNS: Readonly<Record<OverlayFacing, number>> = { north: 0, east: -90, south: 180, west: 90 };

/** The overlays a model says it has, each with its place in that list, without what names no prefab and no effect. */
export function soundOverlays(given: unknown): { at: number; spec: OverlaySpec }[] {
  if (!Array.isArray(given)) return [];
  return given.flatMap((one: unknown, at) => {
    if (!isObject(one) || !text(one.file) || !(text(one.prefab) || text(one.fx))) return [];
    const spec: OverlaySpec = { file: text(one.file), ...(text(one.prefab) ? { prefab: text(one.prefab) } : { fx: text(one.fx) }) };
    if (Array.isArray(one.offset)) spec.offset = triple(one.offset);
    if (number(one.scale, 0) > 0) spec.scale = one.scale as number;
    if (number(one.cell_size, 0) > 0) spec.cell_size = one.cell_size as number;
    if (text(one.state)) spec.state = text(one.state);
    if (number(one.turn, 0)) spec.turn = ((Math.round(one.turn as number) % 4) + 4) % 4;
    if (OVERLAY_FACINGS.includes(one.facing as OverlayFacing)) spec.facing = one.facing as OverlayFacing;
    return [{ at, spec }];
  });
}

function find({ definitions }: PrefabFile, type: string, id: string): PrefabFile['definitions'][number] | undefined {
  return definitions.find(({ spec }) => spec.type === type && spec.id === localId(id));
}

/** The prefabs and effects of a file, to choose from. */
export function overlaysIn(file: PrefabFile): { kind: 'prefab' | 'fx'; id: string; name: string; states: string[]; meshes: boolean }[] {
  return file.definitions
    .filter(({ spec }) => spec.type === 'prefab' || spec.type === 'fx')
    .map(({ spec }) => ({ kind: spec.type as 'prefab' | 'fx', id: text(spec.id), name: text(spec.name), states: objects(spec.states).map((state) => text(state.id)), meshes: [spec, ...objects(spec.states)].some((one) => text(one.mesh)) }));
}

/** What is drawn of an overlay. */
export function overlayLayers(overlay: OverlaySpec, file: PrefabFile, stands: Stands = 'floor'): OverlayLayers {
  const [layers, notes]: [OverlayLayer[], string[]] = [[], []];
  const cell = overlay.cell_size ?? 1;
  const offset = overlay.offset ?? [0, 0, 0];
  const turn = overlay.turn ?? 0;
  const from = (...parts: (readonly number[])[]): Size3 => {
    let [x, y, z] = [0, 1, 2].map((axis) => parts.reduce((sum, part) => sum + part[axis], 0) * cell);
    // Back by as much as the area turns the model, which is seen as it is drawn.
    for (let quarter = 0; quarter < turn; quarter += 1) [x, z] = [z, x ? -x : 0];
    return [x, y, z];
  };

  const effect = (id: string, place: readonly number[], scale: number) => {
    const found = find(file, 'fx', id);
    if (!found) return void notes.push(`There is no effect ${id}.`);
    const sprites = objects(found.spec.sprites);
    for (const sprite of sprites) {
      const picture = find(file, 'asset', text(sprite.asset));
      if (!picture) {
        notes.push(`${id} shows ${text(sprite.asset) || 'nothing'}, which is not found.`);
        continue;
      }
      const at = triple(sprite.offset).map((edge) => edge * scale);
      const glows = color(sprite.emission_color, '');
      layers.push({
        kind: 'sprite', at: from(place, at), height: number(sprite.height, 0.75) * scale * cell, anchor: null, ...pictured(picture),
        clip: clipOf(picture.spec, text(sprite.animation)), billboard: sprite.billboard === 'spherical' ? 'spherical' : 'cylindrical',
        blend: sprite.blend === 'additive' ? 'additive' : 'alpha', cutoff: 0, tint: color(sprite.tint, '#ffffff'),
        glow: glows ? { color: glows, strength: number(sprite.emission_intensity, 1) } : null,
      });
    }
    const others = ['particles', 'lights', 'decals'].filter((kind) => objects(found.spec[kind]).length);
    if (others.length) notes.push(`The ${others.join(' and ')} of ${id} show in the game alone.`);
  };

  if (overlay.fx) {
    effect(overlay.fx, offset, overlay.scale ?? 1);
    return { layers, notes };
  }
  const id = overlay.prefab ?? '';
  const found = find(file, 'prefab', id);
  if (!found) return { layers, notes: [`There is no prefab ${id}.`] };
  const { spec, folder } = found;
  const states = objects(spec.states);
  const state = states.find((one) => one.id === (overlay.state ?? spec.default_state)) ?? (overlay.state ? undefined : states.find((one) => !('when' in one)));
  if (overlay.state && !state) notes.push(`${id} has no state ${overlay.state}.`);
  if (state?.hidden === true) return { layers, notes: [...notes, `${id} is hidden while it is ${text(state.id)}.`] };
  // A model that stands on the floor has its origin where the cell has, and others where they are fastened.
  const place = [0, 1, 2].map((axis) => triple(spec.offset)[axis] + offset[axis] + (axis === 1 && stands === 'floor' ? (ANCHORS[text(spec.anchor)] ?? 0) : 0));
  const scale = number(spec.scale, 1) * (overlay.scale ?? 1);
  const tint = color(state?.tint, '#ffffff');
  const own = state && (text(state.sprite) || text(state.mesh)) ? state : spec;
  const sheet = text(own.sprite);
  if (sheet) {
    const picture = find(file, 'asset', sheet);
    if (!picture) notes.push(`${id} shows ${sheet}, which is not found.`);
    else {
      const anchor = picture.spec.anchor;
      const mode = picture.spec.alpha_mode;
      layers.push({
        kind: 'sprite', at: from(place), height: number(picture.spec.height, 1) * scale * cell,
        anchor: Array.isArray(anchor) && anchor.length === 2 ? [number(anchor[0], 0), number(anchor[1], 0)] : null, ...pictured(picture),
        clip: clipOf(picture.spec, text(state?.animation) || text(spec.animation) || 'idle'), billboard: 'cylindrical',
        blend: mode === 'blend' ? 'alpha' : mode === 'opaque' ? 'opaque' : 'mask', cutoff: share(picture.spec.alpha_cutoff, 0.5), tint, glow: null,
      });
    }
  } else if (text(own.mesh)) {
    const materials = isObject(spec.materials) ? spec.materials : {};
    layers.push({
      kind: 'mesh', at: from(place), scale: scale * cell, turnDeg: TURNS[overlay.facing ?? 'north'] + 90 * turn, file: inFolder(folder, text(own.mesh)), tint,
      materials: Object.fromEntries(Object.entries(materials).flatMap(([name, material]) => (isObject(material) ? [[name, materialOf(material, file, notes)]] : []))),
    });
  }
  const effects = state && Array.isArray(state.fx) ? state.fx : spec.fx;
  // The scale of a prefab is not that of its effects; that of the overlay is.
  for (const one of Array.isArray(effects) ? effects : []) effect(text(one), place, overlay.scale ?? 1);
  if (!layers.length && !notes.length) notes.push(`${id} has nothing the lab can show.`);
  return { layers, notes };
}

const inFolder = (folder: string, path: string): string => besideFile(`${folder}/-`.replace(/^\.?\//, ''), path);

function pictured({ folder, spec }: PrefabFile['definitions'][number]): Pick<OverlaySprite, 'image' | 'nearest' | 'frame'> {
  const frame = Array.isArray(spec.frame_size) && spec.frame_size.length === 2 ? ([number(spec.frame_size[0], 0), number(spec.frame_size[1], 0)] as [number, number]) : null;
  // Tales draws whatever is not said to be smooth as it was drawn.
  return { image: inFolder(folder, text(spec.file)), nearest: spec.sampling !== 'linear', frame: frame && frame[0] > 0 && frame[1] > 0 ? frame : null };
}

function materialOf(spec: Json, file: PrefabFile, notes: string[]): OverlayMaterial {
  const picture = (id: string) => {
    const found = id ? find(file, 'asset', id) : undefined;
    if (id && !found) notes.push(`A material has the texture ${id}, which is not found.`);
    return found ? { image: inFolder(found.folder, text(found.spec.file)), nearest: found.spec.sampling !== 'linear' } : null;
  };
  const foliage = spec.foliage_lighting === true;
  return {
    texture: picture(text(spec.texture)),
    normal: picture(text(spec.normal)),
    normalScale: Math.max(0, number(spec.normal_scale, 1)),
    color: color(spec.color, '#ffffff'),
    glow: color(spec.glow, '') || null,
    roughness: share(spec.roughness, 0.9),
    metalness: share(spec.metalness, 0),
    alpha: spec.alpha_mode === 'mask' || spec.alpha_mode === 'blend' ? spec.alpha_mode : 'opaque',
    cutoff: share(spec.alpha_cutoff, 0.5),
    doubleSided: typeof spec.double_sided === 'boolean' ? spec.double_sided : foliage,
    lift: share(spec.ambient_lift, foliage ? 0.28 : 0),
    foliageLighting: foliage,
  };
}

/** An animation of a sheet, or its first where it has none of the name. */
function clipOf(sheet: Json, name: string): OverlayClip | null {
  if (!isObject(sheet.animations)) return null;
  const chosen = isObject(sheet.animations[name]) ? sheet.animations[name] : Object.values(sheet.animations)[0];
  if (!isObject(chosen) || !Array.isArray(chosen.frames) || !chosen.frames.length) return null;
  const frames = chosen.frames.map((frame) => Math.max(0, Math.round(number(frame, 0))));
  const delays = Array.isArray(chosen.frame_delays_ms) && chosen.frame_delays_ms.length === frames.length ? chosen.frame_delays_ms : null;
  const fps = number(chosen.fps, 1);
  return {
    frames,
    ms: frames.map((_, at) => (delays ? Math.max(0.1, number(delays[at], 100)) : 1000 / (fps > 0 ? fps : 1))),
    loop: chosen.loop !== false,
    loopFrom: Math.max(0, Math.min(frames.length - 1, Math.round(number(chosen.loop_from, 0)))),
  };
}

/** The frame a clip shows so long after its start, and how long until the next; never where that is its last. */
export function clipAt({ frames, ms, loop, loopFrom }: OverlayClip, passed: number): { frame: number; next: number } {
  const [whole, intro] = [ms.reduce((sum, one) => sum + one, 0), ms.slice(0, loopFrom).reduce((sum, one) => sum + one, 0)];
  let left = passed;
  if (left >= whole) {
    if (!loop) return { frame: frames[frames.length - 1], next: Infinity };
    left = intro + ((left - intro) % (whole - intro));
  }
  let at = 0;
  while (at < frames.length - 1 && left >= ms[at]) left -= ms[at++];
  return { frame: frames[at], next: frames.length > 1 ? Math.max(1, ms[at] - left) : Infinity };
}

/** The part of an image that is a frame: left, top, right and bottom as shares of it. Smooth ones keep clear of what is beside them. */
export function frameRegion(index: number, frame: [number, number] | null, [width, height]: readonly [number, number], nearest: boolean): [number, number, number, number] {
  if (!frame) return [0, 0, 1, 1];
  const [wide, high] = frame;
  const columns = Math.max(1, Math.floor(width / wide));
  const [left, top] = [(index % columns) * wide, Math.floor(index / columns) * high];
  const [x, y] = [nearest || wide >= width ? 0 : 0.5, nearest || high >= height ? 0 : 0.5];
  return [(left + x) / width, (top + y) / height, (left + wide - x) / width, (top + high - y) / height];
}

/** Gives a prefab file by its path among those of the lab's files, or null where there is none. */
export type PrefabSource = (path: string) => Promise<PrefabFile | null>;

/** Everything that the overlays of a model show. */
export async function overlaysOf(given: unknown, modelFile: string, prefabs: PrefabSource, stands?: Stands): Promise<OverlayLayers> {
  const each = await Promise.all(
    soundOverlays(given).map(async ({ spec }) => {
      const file = await prefabs(besideFile(modelFile, spec.file)).catch(() => null);
      return file ? overlayLayers(spec, file, stands) : { layers: [], notes: [`${spec.file}, with ${spec.prefab ?? spec.fx}, is not found.`] };
    }),
  );
  return { layers: each.flatMap(({ layers }) => layers), notes: [...new Set(each.flatMap(({ notes }) => notes))] };
}

/** The prefabs of a file among others that may have what they show, where nobody else looks for it. */
export function prefabFileOf(path: string, files: readonly KitFile[]): PrefabFile | null {
  const first = files.find((file) => file.path === path);
  if (!first) return null;
  const definitions = [first, ...files.filter((file) => file !== first)].flatMap((file) => {
    let read: unknown;
    try {
      read = JSON.parse(file.text);
    } catch {
      return [];
    }
    const folder = file.path.split('/').slice(0, -1).join('/');
    return (Array.isArray(read) ? read : [read]).filter(isObject).flatMap((spec) => (spec.type === 'asset' || spec.type === 'fx' || (spec.type === 'prefab' && file === first) ? [{ folder, spec }] : []));
  });
  return { definitions };
}
