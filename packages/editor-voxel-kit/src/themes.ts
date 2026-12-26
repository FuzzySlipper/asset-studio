/** Themes and tilesets as the game reads them (`VoxelTheme`, `VoxelTileset`), and which props go with one. */
import type { ZoneLook } from './rooms.js';
import {
  DEFAULT_RESOLUTION,
  firstSurface,
  localId,
  type KitDocument,
  type PieceChoice,
  type Placed,
  type PropSpec,
  type StyleSpec,
  type SurfaceSetSpec,
  type ThemeSpec,
  type TilesSpec,
  type TilesetSpec,
  type VoxelKitSpec,
} from './model.js';

/** What the parts of a level are called, for a theme to give styles to. Any other name may be one too. */
export const ROLES = ['hall', 'atrium', 'passage', 'duct', 'pillar', 'doorway', 'floor', 'ceiling'];
export const DEFAULT_CELL_SIZE = 3;
export const DEFAULT_LAMP_EVERY = 3;
export const UNIVERSAL = 'universal';

/** The style of a role: where none is asked for, that of halls, or of pillars for rock. A role that a theme lacks has none. */
export function styleForRole(theme: ThemeSpec, role?: string, solid = false): string | null {
  if (role !== undefined) return theme.roles[role] ?? null;
  return (solid ? theme.roles.pillar : undefined) ?? theme.roles.hall ?? Object.values(theme.roles)[0] ?? null;
}

/** A theme or a tileset goes by its own name too. */
export function tagsOf(id: string, tags: readonly string[] | undefined): string[] {
  return [...new Set([id, ...(tags ?? [])])];
}

export function fits(prop: PropSpec, tags: readonly string[]): boolean {
  const own = prop.tags?.length ? prop.tags : [UNIVERSAL];
  return own.includes(UNIVERSAL) || own.some((tag) => tags.includes(tag));
}

/** What the zones of a plan wear in a theme. `roles` are what a zone is there for, the likeliest first. */
export function themeLook(kit: VoxelKitSpec, set: SurfaceSetSpec, theme: ThemeSpec, roles: readonly string[], solid: boolean, height: number): ZoneLook {
  const { walls, floors, ceilings, doors } = theme.surfaces ?? {};
  const wall = walls ?? firstSurface(set);
  const role = roles.find((one) => theme.roles[one] !== undefined);
  const style = role ? theme.roles[role] : styleForRole(theme, undefined, solid);
  return { style: (style && kit.styles[style]) || null, wall, floor: floors ?? wall, ceiling: ceilings ?? wall, door: doors ?? wall, height };
}

/** The sizes of a tileset, with what it does not say. */
export interface TilesetSizes {
  resolution: number;
  cellSize: number;
  /** In metres. */
  height: number;
  /** In cubes. */
  ceiling: number;
  thickness: number;
  doorHeight: number;
}

export function sizesOf(tileset: TilesetSpec, kit: VoxelKitSpec | null): TilesetSizes {
  const resolution = tileset.resolution ?? (kit ? (kit.resolution ?? DEFAULT_RESOLUTION) : DEFAULT_RESOLUTION);
  const cellSize = tileset.cell_size ?? DEFAULT_CELL_SIZE;
  const height = tileset.height ?? cellSize;
  const ceiling = Math.max(1, Math.round((height * resolution) / cellSize));
  return {
    resolution,
    cellSize,
    height,
    ceiling,
    thickness: tileset.wall_thickness ?? Math.max(1, Math.floor(resolution / 8)),
    doorHeight: tileset.door_height ? Math.min(ceiling, Math.max(1, Math.round((tileset.door_height * resolution) / cellSize))) : Math.max(1, Math.floor((ceiling * 3) / 4)),
  };
}

export function choicesOf(choices: string | PieceChoice[] | undefined): PieceChoice[] {
  if (typeof choices === 'string') return choices ? [{ piece: choices }] : [];
  return Array.isArray(choices) ? choices.filter((one) => one && typeof one.piece === 'string') : [];
}

const PIECE_FIELDS = ['wall', 'floor', 'ceiling', 'corner', 'edge', 'pillar', 'base', 'top', 'lamp'] as const;

/** The style a tileset stands for; null for one of surfaces alone. */
export function styleOfTileset(tileset: TilesetSpec, kit: VoxelKitSpec | null): StyleSpec | null {
  const { frame, leaf, lip } = tileset.door ?? {};
  if (!kit || !(PIECE_FIELDS.some((field) => tileset[field] !== undefined) || frame || leaf || lip)) return null;
  const known = (piece: string | undefined) => (piece && kit.pieces[piece] ? piece : undefined);
  const chosen = (choices: string | PieceChoice[] | undefined) => choicesOf(choices).filter(({ piece }) => known(piece));
  const style: StyleSpec = {};
  const [base, top] = [known(tileset.base), known(tileset.top)];
  if (base || top) {
    style.bands = [...(base ? [{ id: 'base', piece: base, at: 0 }] : []), ...(top ? [{ id: 'top', piece: top, at: -kit.pieces[top].rows.length }] : [])];
  }
  if (tileset.bay) style.bay = tileset.bay;
  const uprights = { rib: known(tileset.pillar), post: known(tileset.corner), edge: known(tileset.edge) };
  for (const [part, piece] of Object.entries(uprights)) if (piece) style[part as keyof typeof uprights] = piece;
  const panels = chosen(tileset.wall);
  if (panels.length) {
    style.panels = panels;
    style.panel_width = kit.pieces[panels[0].piece].rows[0]?.length;
  }
  const doorway = { frame: known(frame), lip: known(lip), leaf: known(leaf) };
  if (doorway.frame || doorway.lip || doorway.leaf) style.doorway = JSON.parse(JSON.stringify(doorway)) as typeof doorway;
  const floor = chosen(tileset.floor);
  if (floor.length) style.floor = { rows: ['.'], tiles: { '.': floor } };
  const ceiling = ceilingOf(chosen(tileset.ceiling), known(tileset.lamp?.piece), tileset.lamp?.every);
  if (ceiling) style.ceiling = ceiling;
  return style;
}

/** One lamp in the middle of so many cells each way. */
function ceilingOf(tiles: PieceChoice[], lamp: string | undefined, every = DEFAULT_LAMP_EVERY): TilesSpec | null {
  if (!lamp) return tiles.length ? { rows: ['.'], tiles: { '.': tiles } } : null;
  const size = Math.max(1, Math.floor(every));
  const middle = Math.floor(size / 2);
  const blank = (tiles.length ? '.' : ' ').repeat(size);
  const rows = Array.from({ length: size }, (_, row) => (row === middle ? `${blank.slice(0, middle)}L${blank.slice(middle + 1)}` : blank));
  return { rows, tiles: { L: [{ piece: lamp }], ...(tiles.length ? { '.': tiles } : {}) } };
}

export function kitOfTileset(document: KitDocument, tileset: TilesetSpec): Placed<VoxelKitSpec> | null {
  return (tileset.kit && document.allKits.find((kit) => kit.spec.id === localId(tileset.kit!))) || null;
}

export function setOfTileset(document: KitDocument, tileset: TilesetSpec): Placed<SurfaceSetSpec> | null {
  const named = tileset.surface_set ?? kitOfTileset(document, tileset)?.spec.surfaces;
  return (named && document.sets.find((set) => set.spec.id === localId(named))) || null;
}

/** What every zone of a plan wears in a tileset; a solid cell is its own rock. */
export function tilesetLook(tileset: TilesetSpec, kit: VoxelKitSpec | null, set: SurfaceSetSpec): ZoneLook {
  const { ceiling, doorHeight } = sizesOf(tileset, kit);
  const { wall = firstSurface(set), floor, ceiling: above, door, jamb } = tileset.surfaces ?? {};
  return {
    style: styleOfTileset(tileset, kit),
    wall,
    floor: floor ?? wall,
    ceiling: above ?? wall,
    door: tileset.door?.surface ?? door ?? wall,
    jamb: tileset.door?.jamb_surface ?? jamb,
    height: ceiling,
    doorHeight,
  };
}

/** A kit for a tileset that has none, so that its surfaces can be seen. */
export function bareKit(set: SurfaceSetSpec, resolution = DEFAULT_RESOLUTION): VoxelKitSpec {
  return { type: 'voxel_kit', id: 'bare', surfaces: set.id, resolution, pieces: {}, styles: {} };
}

/** Which pieces of a kit suit each slot of a tileset: those the game takes there, less some it would take that are drawn for another. */
export function piecesFor(kit: VoxelKitSpec, slot: 'panel' | 'tile' | 'lamp' | 'upright' | 'frame' | 'leaf' | 'band' | 'any'): string[] {
  const resolution = kit.resolution ?? DEFAULT_RESOLUTION;
  return Object.entries(kit.pieces)
    .filter(([, { rows, repeat, light, legend }]) => {
      const cell = rows.length === resolution && rows[0]?.length === resolution;
      if (slot === 'panel') return Boolean(repeat?.columns && repeat.rows);
      if (slot === 'tile') return cell;
      if (slot === 'lamp') return cell && light !== undefined;
      if (slot === 'upright') return Boolean(repeat?.rows && !repeat.columns);
      if (slot === 'leaf') return Boolean(repeat?.columns && repeat.rows) && rows.length > resolution;
      if (slot === 'band') return !repeat?.rows && rows.length < resolution;
      if (slot === 'frame') return Boolean(repeat?.columns && repeat.rows) && opensFree(rows, legend, repeat!.columns!, repeat!.rows!);
      return true;
    })
    .map(([id]) => id);
}

/** A frame leaves its opening free: its repeating columns, from its last row up to the highest that repeats. */
function opensFree(rows: string[], legend: Record<string, unknown[]>, columns: [number, number], up: [number, number]): boolean {
  return rows.slice(up[0]).every((row) => [...row].slice(columns[0], columns[1] + 1).every((mark) => !legend[mark]?.length));
}
