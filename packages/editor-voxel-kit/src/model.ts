/** What a Rusty Tales `voxel_kit` and its `surface_set` say, read from the text of the files that hold them. */
import type { JsonPath } from './json-text.js';

/** Metres across a cell of an area; a kit's `resolution` is how many cubes that is. */
export const CELL_METRES = 1;
export const DEFAULT_RESOLUTION = 16;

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
  name?: string;
  surfaces: string;
  resolution?: number;
  materials?: Record<string, string>;
  pieces: Record<string, PieceSpec>;
  styles: Record<string, StyleSpec>;
}

export interface KitFile {
  /** How the host names the file; what is saved goes back under it. */
  path: string;
  text: string;
}

/** A definition with where it stands: which file, and the path to it in that. */
export interface Placed<T> {
  spec: T;
  file: number;
  path: JsonPath;
}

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
  sets: Placed<SurfaceSetSpec>[];
  textures: Map<string, TextureAsset>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Reads the definitions of some files. Each is a list of definitions or a single one. Throws where one is not JSON. */
export function readKitDocument(files: KitFile[]): KitDocument {
  const document: KitDocument = { files, kits: [], sets: [], textures: new Map() };
  files.forEach(({ path: definedIn, text }, file) => {
    let root: unknown;
    try {
      root = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new Error(`${definedIn}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const listed = Array.isArray(root);
    (listed ? (root as unknown[]) : [root]).forEach((spec, index) => {
      if (!isObject(spec) || typeof spec.id !== 'string') return;
      const path = listed ? [index] : [];
      if (spec.type === 'voxel_kit' && isObject(spec.pieces) && isObject(spec.styles)) {
        document.kits.push({ spec: spec as unknown as VoxelKitSpec, file, path });
      } else if (spec.type === 'surface_set' && isObject(spec.surfaces)) {
        document.sets.push({ spec: spec as unknown as SurfaceSetSpec, file, path });
      } else if (spec.type === 'asset' && typeof spec.file === 'string') {
        document.textures.set(spec.id, { id: spec.id, file: spec.file, definedIn, nearest: spec.sampling === 'nearest' });
      }
    });
  });
  return document;
}

/** An id without the module it may be written with. */
export function localId(reference: string): string {
  return reference.slice(Math.max(reference.lastIndexOf(':'), reference.lastIndexOf('/')) + 1);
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
