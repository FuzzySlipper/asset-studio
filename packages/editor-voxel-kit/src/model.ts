/** What a Rusty Tales `voxel_kit` and its `surface_set` say, read from the text of the files that hold them. */
import type { JsonPath } from './json-text.js';
import type { BoxSpec, PlacedShape, VoxelModelSpec } from './voxel-model.js';

/** Metres across a cell of an area; a kit's `resolution` is how many cubes that is. */
export const CELL_METRES = 1;
export const DEFAULT_RESOLUTION = 16;
/** Cubes across a cell of an area that does not say. */
const AREA_RESOLUTION = 8;

export interface ReliefSpec {
  /** Rows of half cubes, the top one first: `.` is cut, anything else stays. */
  picture: string[];
  /** Half cubes at each side kept to a flat patch's edges, 0 to 8. */
  border?: number;
  /** Share of a patch's outer edges that is chipped, 0 to 1. */
  wear?: number;
}

export interface TonesSpec {
  cube?: number;
  patch?: number;
  patch_size?: [number, number];
  stretch?: number;
  stretch_size?: number;
  dark?: string;
  light?: string;
  grime?: string;
  grime_amount?: number;
  odd?: string;
  odd_share?: number;
  odd_clump?: number;
  grain?: number;
}

export interface SurfaceSpec {
  texture?: string;
  size?: [number, number];
  color?: string;
  roughness?: number;
  metalness?: number;
  glow?: string;
  glow_strength?: number;
  glow_picture?: boolean;
  tones?: TonesSpec;
  worn?: string;
  relief?: string | ReliefSpec;
}

export interface SurfaceSetSpec {
  type: 'surface_set';
  id: string;
  extends?: string | string[];
  reliefs?: Record<string, ReliefSpec>;
  surfaces: Record<string, SurfaceSpec>;
}

/** Cubes `from` up to `to` out of the face; without a surface they are cut away. */
export interface LayerSpec {
  from: number;
  to: number;
  surface?: string;
}

export interface PieceLightSpec {
  at?: [number, number];
  out?: number;
  color?: string;
  intensity?: number;
  range?: number;
  spent?: Record<string, string>;
}

export interface PieceSpec {
  rows: string[];
  legend: Record<string, LayerSpec[]>;
  repeat?: { columns?: [number, number]; rows?: [number, number] };
  size?: [number, number];
  light?: PieceLightSpec;
}

export interface TilesSpec {
  rows: string[];
  tiles: Record<string, { piece: string; weight?: number }[]>;
}

export interface StyleSpec {
  materials?: Record<string, string>;
  bands?: { id: string; piece: string; at?: number }[];
  bay?: number;
  rib?: string;
  post?: string;
  edge?: string;
  panels?: { piece: string; weight?: number; over?: string; under?: string }[];
  panel_width?: number;
  inserts?: { piece: string; every: number; over?: string; under?: string; stand?: 'middle' | 'bottom' | 'top' }[];
  doorway?: { frame?: string; lip?: string; leaf?: string };
  floor?: TilesSpec;
  ceiling?: TilesSpec;
}

export interface VoxelKitSpec {
  type: 'voxel_kit';
  id: string;
  extends?: string | string[];
  name?: string;
  surfaces: string;
  resolution?: number;
  materials?: Record<string, string>;
  pieces: Record<string, PieceSpec>;
  styles: Record<string, StyleSpec>;
  themes?: Record<string, ThemeSpec>;
}

/** A look for whole levels: which style each kind of room and hall has. */
export interface ThemeSpec {
  name?: string;
  /** What props fit it, besides its own name. */
  tags?: string[];
  surfaces?: { walls?: string; floors?: string; ceilings?: string; doors?: string };
  /** What a place is for, such as `hall`, to the style it wears. */
  roles: Record<string, string>;
}

export interface PieceChoice {
  piece: string;
  weight?: number;
}

export type DoorMotion = 'swing' | 'slide' | 'lift' | 'none';

/** All that a map drawn cell by cell needs to be built of voxels. It stands for a style and the surfaces with it. */
export interface TilesetSpec {
  type: 'voxel_tileset';
  id: string;
  name?: string;
  extends?: string | string[];
  kit?: string;
  /** The kit's own where it is not said. */
  surface_set?: string;
  tags?: string[];
  resolution?: number;
  /** In metres, as are `height` and `door_height`. */
  cell_size?: number;
  height?: number;
  /** In cubes. */
  wall_thickness?: number;
  door_height?: number;
  door_motion?: DoorMotion;
  surfaces?: { wall?: string; floor?: string; ceiling?: string; door?: string; jamb?: string; inside?: string };
  wall?: string | PieceChoice[];
  floor?: string | PieceChoice[];
  ceiling?: string | PieceChoice[];
  door?: { frame?: string; leaf?: string; lip?: string; motion?: DoorMotion; surface?: string; jamb_surface?: string };
  corner?: string;
  edge?: string;
  pillar?: string;
  /** In cells. */
  bay?: number;
  base?: string;
  top?: string;
  lamp?: { piece: string; every?: number };
}

export type Anchor = 'floor' | 'wall' | 'corner' | 'alcove' | 'ceiling';
export type PropYaw = 'any' | 'quarter' | 'wall';

/** A prop that generators place: what it is made of, and where it goes. */
export interface PropSpec {
  name?: string;
  /** Themes and kinds of rooms it goes with; `universal`, which is all of them, where it has none. */
  tags?: string[];
  breakable?: boolean;
  anchor?: Anchor;
  /** Cells from west to east and from north to south. */
  footprint?: [number, number];
  /** Free cells about it, and cells to the next of its kind. */
  clearance?: number;
  spacing?: number;
  weight?: number;
  yaw?: PropYaw;
  on_break?: string;
  /** One of these three. */
  shapes?: BoxSpec[];
  /** An asset of cubes that break one by one. */
  object?: string;
  /** An asset that is a mesh. */
  mesh?: string;
  light?: Record<string, unknown>;
  materials?: Record<string, string>;
  scale?: number;
  offset?: number[];
}

export interface PropSetSpec {
  type: 'prop_set';
  id: string;
  name?: string;
  extends?: string | string[];
  surfaces?: string;
  props: Record<string, PropSpec>;
}

export interface KitFile {
  /** How the host names the file; what is saved goes back under it. */
  path: string;
  text: string;
  /** Here to be read only, such as the surface set of another module. */
  readonly?: boolean;
  /** The id of the module it is in, where the host knows. That of the first file tells which names with a module are its own. */
  module?: string;
}

/** A definition with where it stands: which file, and the path to it in that. */
export interface Placed<T> {
  /** As the game reads it: with what it has from others by `extends`. */
  spec: T;
  file: number;
  path: JsonPath;
  /** As it is written, where that is not all of it. */
  own?: Partial<T>;
  /** What it extends, of what is here, the ones that win last. */
  parents?: Placed<T>[];
  /** Ids it extends that are not here. */
  missing?: string[];
}

/** The fields that a definition shares with what it extends name by name. Any other replaces the other's whole. */
const SHARED: Record<string, readonly string[]> = {
  surface_set: ['reliefs', 'surfaces'],
  voxel_kit: ['materials', 'pieces', 'styles', 'themes'],
  voxel_tileset: ['surfaces', 'door'],
  prop_set: ['props'],
};

export interface TextureAsset {
  id: string;
  /** Relative to the folder of the file that defines it. */
  file: string;
  definedIn: string;
  nearest: boolean;
}

export interface KitDocument {
  files: KitFile[];
  kits: Placed<VoxelKitSpec>[];
  /** With those of the other files, for tilesets and props to be seen with. */
  allKits: Placed<VoxelKitSpec>[];
  sets: Placed<SurfaceSetSpec>[];
  tilesets: Placed<TilesetSpec>[];
  /** With those of the other files. */
  allTilesets: Placed<TilesetSpec>[];
  propSets: Placed<PropSetSpec>[];
  models: Placed<VoxelModelSpec>[];
  /** With those of the other files. */
  allModels: Placed<VoxelModelSpec>[];
  /** The `prop_shapes` of areas, wherever in a file they are. */
  shapes: PlacedShape[];
  textures: Map<string, TextureAsset>;
  /** The file with what pieces are drawn after, and that by `<kit>/<piece>`. Null where the host has none. */
  references: { file: number; pieces: Record<string, unknown> } | null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** The `prop_shapes` in a definition, with what the area about them says of its cubes. */
function shapesIn(value: unknown, owner: string, file: number, path: JsonPath, out: PlacedShape[]): void {
  if (!value || typeof value !== 'object') return;
  if (isObject(value) && isObject(value.prop_shapes)) {
    const [resolution, detail, cell] = [value.resolution ?? (value.walls === undefined ? DEFAULT_RESOLUTION : AREA_RESOLUTION), value.detail ?? 1, value.cell_size ?? CELL_METRES].map(Number);
    for (const [name, boxes] of Object.entries(value.prop_shapes)) {
      if (!Array.isArray(boxes) || !boxes.every(isBox)) continue;
      out.push({
        key: owner ? `${owner}/${name}` : name,
        name,
        boxes,
        file,
        path: [...path, 'prop_shapes', name],
        surfaces: typeof value.surfaces === 'string' ? value.surfaces : null,
        resolution: resolution * detail > 0 ? resolution * detail : DEFAULT_RESOLUTION,
        cellMetres: cell > 0 ? cell : CELL_METRES,
      });
    }
  }
  if (isObject(value) && value.type === 'prop_set' && isObject(value.props)) {
    for (const [name, prop] of Object.entries(value.props)) {
      if (!isObject(prop) || !Array.isArray(prop.shapes) || !prop.shapes.every(isBox)) continue;
      out.push({
        key: owner ? `${owner}/${name}` : name,
        name,
        boxes: prop.shapes,
        file,
        path: [...path, 'props', name, 'shapes'],
        surfaces: typeof value.surfaces === 'string' ? value.surfaces : null,
        resolution: DEFAULT_RESOLUTION,
        cellMetres: CELL_METRES,
        ofSet: true,
      });
    }
  }
  for (const [key, item] of Object.entries(value)) {
    if (item && typeof item === 'object') shapesIn(item, owner, file, [...path, Array.isArray(value) ? Number(key) : key], out);
  }
}

function isBox(box: unknown): box is BoxSpec {
  const isCorner = (corner: unknown) => Array.isArray(corner) && corner.length === 3 && corner.every((edge) => typeof edge === 'number');
  return isObject(box) && isCorner(box.min) && isCorner(box.max) && (box.repeat === undefined || (isObject(box.repeat) && isCorner(box.repeat.by) && typeof box.repeat.times === 'number'));
}

function isModel(spec: Record<string, unknown>): boolean {
  const { size, legend, layers } = spec;
  return (
    Array.isArray(size) &&
    size.length === 3 &&
    size.every((edge) => Number.isInteger(edge) && (edge as number) > 0 && (edge as number) <= MAX_EDGE) &&
    isObject(legend) &&
    Array.isArray(layers) &&
    layers.every((layer) => isObject(layer) && Array.isArray(layer.rows) && layer.rows.every((row) => typeof row === 'string'))
  );
}

/** More than the lab makes, less than hangs a browser. */
const MAX_EDGE = 512;

/**
 * Reads the definitions of some files, each a list of definitions or a single one. The first is the one to work on; the
 * others have what it uses. Throws where one is not JSON.
 */
export function readKitDocument(files: KitFile[]): KitDocument {
  const document: KitDocument = { files, kits: [], allKits: [], sets: [], tilesets: [], allTilesets: [], propSets: [], models: [], allModels: [], shapes: [], textures: new Map(), references: null };
  const tilesets: Placed<TilesetSpec>[] = [];
  const propSets: Placed<PropSetSpec>[] = [];
  files.forEach(({ path: definedIn, text }, file) => {
    let root: unknown;
    try {
      root = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new Error(`${definedIn}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const listed = Array.isArray(root);
    (listed ? (root as unknown[]) : [root]).forEach((spec, index) => {
      if (!isObject(spec)) return;
      if (spec.type === 'voxel_references') document.references ??= { file, pieces: isObject(spec.pieces) ? spec.pieces : {} };
      const path = listed ? [index] : [];
      if (file === 0) shapesIn(spec, typeof spec.id === 'string' ? spec.id : '', file, path, document.shapes);
      if (typeof spec.id !== 'string') return;
      const placed = <T>() => ({ spec: spec as T, file, path });
      const heir = spec.extends !== undefined;
      const has = (field: string) => isObject(spec[field]) || (heir && spec[field] === undefined);
      if (spec.type === 'voxel_kit' && has('pieces') && has('styles')) document.allKits.push(placed());
      else if (spec.type === 'surface_set' && has('surfaces')) document.sets.push(placed());
      else if (spec.type === 'voxel_tileset') tilesets.push(placed());
      else if (spec.type === 'prop_set' && has('props')) propSets.push(placed());
      else if (spec.type === 'voxel_model' && isModel(spec)) document.allModels.push(placed());
      else if (spec.type === 'asset' && typeof spec.file === 'string') {
        document.textures.set(spec.id, { id: spec.id, file: spec.file, definedIn, nearest: spec.sampling === 'nearest' });
      }
    });
  });
  document.sets = extended(document.sets);
  document.allKits = extended(document.allKits).map((kit) => ({ ...kit, spec: { ...kit.spec, pieces: kit.spec.pieces ?? {}, styles: kit.spec.styles ?? {} } }));
  const main = <T>(all: Placed<T>[]) => all.filter((one) => one.file === 0);
  document.kits = main(document.allKits);
  document.allTilesets = extended(tilesets);
  document.tilesets = main(document.allTilesets);
  document.propSets = main(extended(propSets));
  document.models = main(document.allModels);
  return document;
}

/** Definitions of a kind with what they have from those they extend. */
function extended<T extends { type: string; id: string; extends?: string | string[] }>(all: Placed<T>[]): Placed<T>[] {
  const done = new Map<Placed<T>, Placed<T>>();
  const read = (one: Placed<T>, heirs: Placed<T>[]): Placed<T> => {
    const known = done.get(one);
    if (known) return known;
    let whole = one;
    const names = [one.spec.extends ?? []].flat().filter((name) => typeof name === 'string');
    if (names.length) {
      const found = names.map((name) => all.find((other) => other !== one && !heirs.includes(other) && other.spec.id === localId(name)));
      const parents = found.filter((other): other is Placed<T> => other !== undefined).map((other) => read(other, [...heirs, one]));
      const spec: Record<string, unknown> = {};
      for (const from of [...parents.map((parent) => parent.spec), one.spec] as Record<string, unknown>[]) {
        for (const [field, value] of Object.entries(from)) {
          const [there, shared] = [spec[field], SHARED[one.spec.type]?.includes(field)];
          spec[field] = shared && isObject(there) && isObject(value) ? { ...there, ...value } : value;
        }
      }
      whole = { ...one, spec: { ...spec, extends: one.spec.extends } as T, own: one.spec, parents, missing: names.filter((_, at) => !found[at]) };
    }
    // One that is read on the way round a circle lacks what closes it.
    if (!heirs.length) done.set(one, whole);
    return whole;
  };
  return all.map((one) => read(one, []));
}

/** Which definition an entry of one is written in: itself, or one it extends. Itself where none has it, as a new one goes there. */
export function writtenIn<T>(placed: Placed<T>, field: keyof T, name: string): Placed<T> {
  const search = (one: Placed<T>): Placed<T> | null => {
    const entries = (one.own ?? one.spec)[field];
    if (isObject(entries) && entries[name] !== undefined) return one;
    for (const parent of [...(one.parents ?? [])].reverse()) {
      const found = search(parent);
      if (found) return found;
    }
    return null;
  };
  return search(placed) ?? placed;
}

/** What a definition says itself. */
export function writtenOf<T>(placed: Placed<T>): Partial<T> {
  return placed.own ?? placed.spec;
}

/** An id without the module it may be written with. */
export function localId(reference: string): string {
  return reference.slice(moduleEnd(reference) + 1);
}

const moduleEnd = (reference: string): number => Math.max(reference.lastIndexOf(':'), reference.lastIndexOf('/'));

/** Whether a name is of the module that a document is in: it says no module, or that one. */
export function isLocal(document: KitDocument, reference: string): boolean {
  const end = moduleEnd(reference);
  return end < 0 || reference.slice(0, end) === document.files[0]?.module;
}

export function setOfKit(document: KitDocument, kit: VoxelKitSpec): Placed<SurfaceSetSpec> | null {
  return document.sets.find((set) => set.spec.id === localId(kit.surfaces)) ?? null;
}

/** The relief a surface has, by name or its own; null for plain cubes. */
export function reliefOf(set: SurfaceSetSpec, surface: SurfaceSpec | undefined): ReliefSpec | null {
  const relief = surface?.relief;
  if (relief === undefined) return null;
  const named = typeof relief === 'string' ? set.reliefs?.[relief] : relief;
  return named && Array.isArray(named.picture) ? named : null;
}

/** The surface a role of a style wears: the style's own names, then the kit's; `main` is what the wall is made of. */
export function surfaceOfRole(kit: VoxelKitSpec, style: StyleSpec | null, role: string, main: string): string {
  return style?.materials?.[role] ?? kit.materials?.[role] ?? (role === 'main' ? main : role);
}

/** A surface to stand for `main` where nothing says which: the first the set has that is not a worn one. */
export function firstSurface(set: SurfaceSetSpec): string {
  const names = Object.keys(set.surfaces);
  const worn = new Set(names.map((name) => set.surfaces[name].worn));
  return names.find((name) => !worn.has(name)) ?? names[0] ?? 'main';
}

/** Tilesets matching `kit` and `set` consistently (kit-bound first, then unbound set-matching). */
export function matchingTilesets(document: KitDocument | null, kit: VoxelKitSpec | null, set: SurfaceSetSpec): TilesetSpec[] {
  if (!document) return [];
  const matchesSet = (ts: TilesetSpec): boolean => !ts.surface_set || localId(ts.surface_set) === set.id;
  const bound = kit
    ? document.allTilesets
        .filter((one) => one.spec.kit && localId(one.spec.kit) === kit.id && matchesSet(one.spec))
        .map((one) => one.spec)
    : [];
  const unbound = document.allTilesets
    .filter((one) => !one.spec.kit && one.spec.surface_set && localId(one.spec.surface_set) === set.id)
    .map((one) => one.spec);
  return [...bound, ...unbound];
}

/**
 * Default wall/`main` surface for a kit/style preview: checks `style.materials.main`, then `kit.materials.main`,
 * then a matching tileset's `surfaces.wall`, before falling back to the surface set's first surface.
 */
export function defaultWallSurface(
  document: KitDocument | null,
  kit: VoxelKitSpec | null,
  set: SurfaceSetSpec,
  style?: StyleSpec | null,
): string {
  const valid = (name: string | undefined): string | null => (name && Object.hasOwn(set.surfaces, name) ? name : null);
  const fromStyle = valid(style?.materials?.main);
  if (fromStyle) return fromStyle;
  const fromKit = valid(kit?.materials?.main);
  if (fromKit) return fromKit;
  for (const ts of matchingTilesets(document, kit, set)) {
    const fromTileset = valid(ts.surfaces?.wall);
    if (fromTileset) return fromTileset;
  }
  return firstSurface(set);
}

/**
 * Default floor surface for a kit/style preview: checks matching tileset's `surfaces.floor` (or `floors`),
 * then a theme on `kit` referencing `styleId` with `surfaces.floors`, returning `null` when none is declared
 * so previews can fall back to a neutral matte ground rather than tiling wall masonry onto the floor.
 */
export function defaultFloorSurface(
  document: KitDocument | null,
  kit: VoxelKitSpec | null,
  set: SurfaceSetSpec,
  styleId?: string | null,
): string | null {
  const valid = (name: string | undefined): string | null => (name && Object.hasOwn(set.surfaces, name) ? name : null);
  for (const ts of matchingTilesets(document, kit, set)) {
    const surfaces = ts.surfaces as (TilesetSpec['surfaces'] & { floors?: string }) | undefined;
    const fromTileset = valid(surfaces?.floor ?? surfaces?.floors);
    if (fromTileset) return fromTileset;
  }
  if (kit?.themes) {
    const themes = Object.values(kit.themes);
    const matching = styleId
      ? themes.filter((t) => Object.values(t.roles ?? {}).includes(styleId))
      : themes;
    for (const theme of [...matching, ...themes]) {
      const fromTheme = valid(theme.surfaces?.floors);
      if (fromTheme) return fromTheme;
    }
  }
  return null;
}

export interface KitScale {
  /** World-space cube edge length in metres (e.g. 0.0625 for 6.25 cm, 0.0375 for 3.75 cm). */
  cubeMetres: number;
  /** World-space cell edge length in metres (1 for 1 m kits, 3 for grid tilesets unless cell_size overrides). */
  cellMetres: number;
  /** Cubes across one cell. */
  resolution: number;
}

/**
 * Resolves the physical voxel size (`cubeMetres`) from explicit `--voxel-cm`, companion `voxel_tileset` `cell_size`
 * and `resolution`, or `kit.resolution` (grid kits >16 default to 3 m cells; classic <=16 kits default to 1 m cells),
 * falling back to 6.25 cm (`0.0625 m`).
 */
export function resolveKitScale(
  document: KitDocument | null,
  kit: VoxelKitSpec | null,
  set: SurfaceSetSpec | null,
  options: { voxelCm?: number; cellSize?: number } = {},
): KitScale {
  const tileset = set ? matchingTilesets(document, kit, set)[0] ?? null : null;
  const inferredCell =
    options.cellSize && options.cellSize > 0
      ? options.cellSize
      : tileset
        ? (tileset.cell_size ?? 3)
        : kit?.resolution && kit.resolution > DEFAULT_RESOLUTION
          ? 3
          : CELL_METRES;
  if (options.voxelCm && options.voxelCm > 0) {
    const cubeMetres = options.voxelCm / 100;
    const resolution = Math.max(1, Math.round(inferredCell / cubeMetres));
    return { cubeMetres, cellMetres: inferredCell, resolution };
  }
  if (tileset) {
    const resolution = tileset.resolution ?? kit?.resolution ?? DEFAULT_RESOLUTION;
    return { cubeMetres: inferredCell / resolution, cellMetres: inferredCell, resolution };
  }
  if (kit?.resolution && kit.resolution > 0) {
    return { cubeMetres: inferredCell / kit.resolution, cellMetres: inferredCell, resolution: kit.resolution };
  }
  return { cubeMetres: CELL_METRES / DEFAULT_RESOLUTION, cellMetres: CELL_METRES, resolution: DEFAULT_RESOLUTION };
}

/** What a style is made up of, part by part. */
export function partsOf(style: StyleSpec): { part: string; pieces: { piece: string; note: string }[] }[] {
  const one = (piece: string | undefined, note = '') => (piece ? [{ piece, note }] : []);
  const beside = ({ over, under }: { over?: string; under?: string }) => `${over ? ` over ${over}` : ''}${under ? ` under ${under}` : ''}`;
  const tiles = (spec: TilesSpec | undefined) =>
    Object.entries(spec?.tiles ?? {}).flatMap(([mark, choices]) => choices.map(({ piece, weight }) => ({ piece, note: `${mark}${weight ? ` × ${weight}` : ''}` })));
  return [
    { part: 'Bands', pieces: (style.bands ?? []).map(({ id, piece, at }) => ({ piece, note: `${id} at ${at ?? 0}` })) },
    { part: 'Uprights', pieces: [...one(style.rib, 'rib'), ...one(style.post, 'post'), ...one(style.edge, 'edge')] },
    { part: 'Panels', pieces: (style.panels ?? []).map((panel) => ({ piece: panel.piece, note: `weight ${panel.weight ?? 1}${beside(panel)}` })) },
    { part: 'Inserts', pieces: (style.inserts ?? []).map((insert) => ({ piece: insert.piece, note: `one in ${insert.every} m${beside(insert)}` })) },
    { part: 'Doorway', pieces: [...one(style.doorway?.frame, 'frame'), ...one(style.doorway?.lip, 'lip'), ...one(style.doorway?.leaf, 'leaf')] },
    { part: 'Floor', pieces: tiles(style.floor) },
    { part: 'Ceiling', pieces: tiles(style.ceiling) },
  ].filter(({ pieces }) => pieces.length);
}

/** The styles a piece is part of. */
export function stylesOf(kit: VoxelKitSpec, piece: string): string[] {
  return Object.keys(kit.styles).filter((id) => partsOf(kit.styles[id]).some(({ pieces }) => pieces.some((one) => one.piece === piece)));
}

/** A style to take a piece's materials from: the first it is part of. */
export function firstStyleOf(kit: VoxelKitSpec, piece: string): StyleSpec | null {
  return kit.styles[stylesOf(kit, piece)[0]] ?? null;
}
