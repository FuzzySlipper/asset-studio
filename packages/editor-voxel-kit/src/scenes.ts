/** What the lab and the proofs show: walls of one surface for a relief, one piece on its wall, and a dressed bay. */
import { dressTiles, dressWall, type Laid, type Way } from './dressing.js';
import { Palette, VoxelGrid, type Size3 } from './grid.js';
import {
  CELL_METRES,
  DEFAULT_RESOLUTION,
  defaultWallSurface,
  reliefOf,
  surfaceOfRole,
  type StyleSpec,
  type SurfaceSetSpec,
  type VoxelKitSpec,
} from './model.js';
import type { OverlayLayer } from './overlays.js';
import { VoxelPiece } from './piece.js';
import type { Region } from './pixels.js';
import { Reliefs, carveReliefWithShapes, cubeRelief } from './relief.js';
import { resolveSlopes } from './slopes.js';
import { FACES, besideFile, placeOf, trimmed, type ModelBody, type PicturePlace, type Side, type Stands } from './voxel-model.js';

export interface SceneLamp {
  /** In cubes from the grid's corner. */
  at: Size3;
  color: string;
  intensity: number;
  /** In metres. */
  range: number;
}

/** A picture over the cubes of its place that nothing covers. */
export interface ScenePicture extends PicturePlace {
  side: Side;
  /** Where the image is, by the paths of the files; a plain panel where none is said. */
  image?: string;
  /** The part of the image that it is, in pixels, and whether that is mirrored. */
  region?: Region;
  flip?: boolean;
}

export interface VoxelScene {
  grid: VoxelGrid;
  /** The surface of each slot, from 1. */
  surfaces: string[];
  /** Per-cell shape ids (0 = cube, 1..28 = slope/corner), present only when any cell is cut. */
  shapes?: Uint8Array;
  cubeMetres: number;
  lamps: SceneLamp[];
  pictures?: ScenePicture[];
  /** What the camera looks at, in cubes from the grid's corner. */
  focus: Size3;
  /** Stands by itself on the ground, with `focus` the middle of its cell at the floor, and is seen from the side. */
  free?: boolean;
  /** What that ground is, if not the floor. */
  stands?: Stands;
  /** Where textures count from, in cubes from the grid's corner; the corner itself, or `focus` for what stands free, where it is not said. */
  tilesFrom?: Size3;
  /** The game never cuts relief into it, as in a GLB. */
  uncut?: boolean;
  /** Other scenes that stand in this one, each of its own cubes. */
  things?: SceneThing[];
  /** Prefabs of the game that are seen with it, from its `focus`. */
  overlays?: OverlayLayer[];
  /** As large as rooms: drawn in whole cubes at once, and with relief as soon as that is cut. */
  large?: boolean;
  /** From where it is looked at first; straight ahead, or from the side for what stands free, where it is not said. */
  view?: { azimuthDeg: number; pitchDeg: number };
}

export interface SceneThing {
  scene: VoxelScene;
  /** What its surfaces are of, if not of the set of the scene about it. */
  set?: SurfaceSetSpec | null;
  /** Where its focus is, in cubes of the scene it stands in from that one's corner. */
  at: Size3;
  /** Clockwise, seen from above. */
  turnDeg?: number;
}

/** A model or a prop on the ground. Props of an area wear at their edges as its walls do. `file` is the model's, for its images. */
export function modelScene(body: ModelBody, set: SurfaceSetSpec | null, options: { worn?: boolean; uncut?: boolean; file?: string; overlays?: OverlayLayer[] } = {}): VoxelScene {
  const { grid, corner, marks } = trimmed(body);
  const shapes = resolveSlopes({ grid, marks });
  const palette = new Palette();
  const slots = marks.map(({ surface }) => palette.slot(surface));
  const shown = new VoxelGrid(grid.size, grid.cells.map((slot) => (slot ? slots[slot - 1] : 0)));
  if (options.worn && set) wearEdges(shown, palette, set, (body.stands ?? 'floor') === 'floor' && corner[1] <= 0);
  const pictures = Object.values(body.pictures ?? {}).flatMap((picture): ScenePicture[] => {
    const place = placeOf({ grid, marks }, picture);
    if (!place) return [];
    const { axis, high } = FACES[picture.side];
    const covered = (cube: Size3) => {
      const [x, y, z] = cube.map((edge, one) => edge + (one === axis ? (high ? 1 : -1) : 0));
      return grid.get(x, y, z) > 0;
    };
    return [{ ...place, cubes: place.cubes.filter((cube) => !covered(cube)), side: picture.side, image: picture.image && besideFile(options.file ?? '', picture.image), region: picture.region, flip: picture.flip }];
  });
  return { grid: shown, surfaces: palette.names, ...(shapes ? { shapes } : {}), cubeMetres: body.cube, lamps: [], pictures, focus: corner.map((edge) => -edge) as Size3, free: true, stands: body.stands, uncut: options.uncut, overlays: options.overlays };
}

export type ReliefWall = 'wide' | 'strip' | 'blast';

export const RELIEF_WALLS: { id: ReliefWall; label: string; note: string }[] = [
  { id: 'wide', label: 'Wide wall', note: '2 × 3 m: how the middle repeats' },
  { id: 'strip', label: 'Pillar', note: '0.5 × 3 m: whether both borders fit' },
  { id: 'blast', label: 'Blast hole', note: 'shot open: how the border frames a ragged edge' },
];

/** The share of the voxels on outer edges that wear, and how they gather: as `VoxelRelief.Wear` and `VoxelPatches`. */
const WORN_SHARE = 0.23;
const WORN_RIM = 0.273 - 0.133 * Math.log(WORN_SHARE / (1 - WORN_SHARE));

function placeChance(x: number, y: number, z: number): number {
  let h = Math.imul(x, 0x9e3779b1) ^ Math.imul(y, 0x85ebca77) ^ Math.imul(z, 0xc2b2ae3d);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 8) / 16777216;
}

function swell(x: number, y: number, z: number): number {
  const low = [x, y, z].map(Math.floor);
  const [u, v, w] = [x, y, z].map((at, axis) => {
    const t = at - low[axis];
    return t * t * (3 - 2 * t);
  });
  const corner = (dx: number, dy: number, dz: number) => placeChance(low[0] + dx, low[1] + dy, low[2] + dz);
  const mix = (a: number, b: number, t: number) => a + (b - a) * t;
  const layer = (dz: number) =>
    mix(mix(corner(0, 0, dz), corner(1, 0, dz), u), mix(corner(0, 1, dz), corner(1, 1, dz), u), v);
  return mix(layer(0), layer(1), w);
}

/** Outer edges take the surface theirs wears to, here and there, where a cube is open on two sides that meet. */
export function wearEdges(grid: VoxelGrid, palette: Palette, set: SurfaceSetSpec, onFloor?: boolean): void {
  const worn = palette.names.slice().map((name) => {
    const to = set.surfaces[name]?.worn;
    return to && set.surfaces[to] ? palette.slot(to) : 0;
  });
  if (!worn.some(Boolean)) return;
  const was = new VoxelGrid(grid.size, grid.cells.slice());
  const [width, height, depth] = grid.size;
  // The box's own back and foot are where the preview ends, not edges; what stands free has only a floor.
  const open = (x: number, y: number, z: number) => (onFloor === undefined ? z >= 0 && y >= 0 : y >= 0 || !onFloor) && was.get(x, y, z) === 0;
  for (let z = 0; z < depth; z += 1) {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const to = worn[was.get(x, y, z) - 1];
        if (!to) continue;
        const ways =
          Number(open(x - 1, y, z) || open(x + 1, y, z)) +
          Number(open(x, y - 1, z) || open(x, y + 1, z)) +
          Number(open(x, y, z - 1) || open(x, y, z + 1));
        if (ways >= 2 && placeChance(x, y, z) < (swell(x * 0.13, y * 0.13, z * 0.13) - WORN_RIM) * 2.2) grid.set(x, y, z, to);
      }
    }
  }
}

/** The scene's grid in half cubes, its materials' relief cut, or only halved when `relief` is off. */
export function sceneHalves(scene: VoxelScene, set: SurfaceSetSpec | null, relief: boolean): VoxelGrid {
  return sceneHalvesWithShapes(scene, set, relief).grid;
}

/** Like {@link sceneHalves}, also returning subdivided half-cell slope shapes when the scene has cut cells. */
export function sceneHalvesWithShapes(
  scene: VoxelScene,
  set: SurfaceSetSpec | null,
  relief: boolean,
): { grid: VoxelGrid; shapes?: Uint8Array } {
  const reliefs = new Reliefs();
  if (relief && set) {
    scene.surfaces.forEach((name, index) => {
      const spec = reliefOf(set, set.surfaces[name]);
      const cut = spec && cubeRelief(spec);
      if (cut) reliefs.add(index + 1, cut);
    });
  }
  return carveReliefWithShapes(scene.grid, reliefs, scene.shapes);
}

/** Whether a cube of the blast wall is shot out: a ragged crater, deepest in its middle and through there. */
function shotOut(x: number, y: number, inward: number, width: number, height: number): boolean {
  const [dx, dy] = [((x + 0.5) / width - 0.49) * 2, ((y + 0.5) / height - 0.54) * 3];
  const around = Math.atan2(dy, dx);
  const ragged = 0.09 * Math.sin(3 * around + 0.7) + 0.06 * Math.sin(7 * around + 2.1) + 0.05 * (placeChance(x >> 1, y >> 1, 5) - 0.5);
  return Math.hypot(dx, dy * 0.92) < 0.62 + ragged - 0.055 * inward;
}

const MAX_RELIEF_WALL_WIDE = 100;
const MAX_RELIEF_STRIP_WIDE = 32;
const MAX_RELIEF_WALL_TALL = 150;
const MAX_RELIEF_WALL_DEEP = 20;

/** A free-standing wall of one surface to judge its relief on. */
export function reliefWall(
  set: SurfaceSetSpec,
  surface: string,
  wall: ReliefWall,
  options: { resolution?: number; cubeMetres?: number; worn?: boolean } = {},
): VoxelScene {
  const cubeMetres =
    options.cubeMetres && options.cubeMetres > 0
      ? options.cubeMetres
      : CELL_METRES / (options.resolution ?? DEFAULT_RESOLUTION);
  const scale = 1 / cubeMetres;
  const palette = new Palette();
  const slot = palette.slot(surface);
  const rawWide = (wall === 'strip' ? 0.5 : 2) * scale;
  const rawTall = 3 * scale;
  const rawDeep = wall === 'strip' ? rawWide : 0.375 * scale;
  // Preserve exact physical cubeMetres for small scales; bound sampled wall extent in cubes instead.
  const maxWide = wall === 'strip' ? MAX_RELIEF_STRIP_WIDE : MAX_RELIEF_WALL_WIDE;
  const maxDeep = wall === 'strip' ? MAX_RELIEF_STRIP_WIDE : MAX_RELIEF_WALL_DEEP;
  const extent = Math.min(1, maxWide / Math.max(1, rawWide), MAX_RELIEF_WALL_TALL / Math.max(1, rawTall), maxDeep / Math.max(1, rawDeep));
  const wide = Math.max(3, Math.round(rawWide * extent));
  const tall = Math.max(4, Math.round(rawTall * extent));
  const deep = wall === 'strip' ? wide : Math.max(4, Math.round(rawDeep * extent));
  const size: Size3 = [wide, tall, deep];
  const grid = new VoxelGrid(size);
  for (let z = 0; z < size[2]; z += 1) {
    for (let y = 0; y < size[1]; y += 1) {
      for (let x = 0; x < size[0]; x += 1) {
        if (wall !== 'blast' || !shotOut(x, y, ((size[2] - 1 - z) * 6) / size[2], size[0], size[1])) grid.set(x, y, z, slot);
      }
    }
  }
  if (options.worn ?? true) wearEdges(grid, palette, set);
  return {
    grid,
    surfaces: palette.names,
    cubeMetres,
    lamps: [],
    focus: [size[0] / 2, size[1] / 2, size[2]],
  };
}

/** Where the pieces of one face go, and what they are made of there. */
export interface LayOn {
  grid: VoxelGrid;
  palette: Palette;
  surfaceOf: (role: string) => string;
  /** From the piece's right, up and out to the grid's cubes; `out` 0 is the first cube in the open. */
  place: (right: number, up: number, out: number) => Size3;
  /** How many cubes may be cut out of the face at a column; as many as the piece likes where it is not said. */
  backing?: (column: number) => number;
}

export function layPiece(laid: Laid, on: LayOn, ways: Way[] = []): void {
  const { piece } = laid;
  // Lays rows of one of the piece's columns. Past an end of it only what stands out far enough to reach there goes round the corner.
  const layRows = (low: number, high: number, column: number, source: number, past: number) => {
    const across = laid.mirrored ? laid.width - 1 - source : source;
    const deepest = past > 0 ? 0 : -(on.backing?.(laid.left + column) ?? Infinity);
    for (let row = low; row < high; row += 1) {
      for (const layer of piece.at(across, row, laid.width, laid.height)) {
        if (past > 0 && layer.to < past) continue;
        const slot = layer.surface === undefined ? 0 : on.palette.slot(on.surfaceOf(layer.surface));
        // What is coloured reaches one cube farther in than what is cut, so that a cut has a back.
        for (let out = Math.max(layer.from, deepest - (slot && past <= 0 ? 1 : 0)); out < layer.to; out += 1) {
          const [x, y, z] = on.place(laid.left + column, laid.low + row, out);
          on.grid.set(x, y, z, slot);
        }
      }
    }
  };
  const wayAt = (column: number) => (laid.stopsAtWays ? ways.find((one) => laid.left + column >= one.from && laid.left + column < one.to) : undefined);
  for (let column = laid.turnsLeft ? -piece.proud : 0; column < laid.width + (laid.turnsRight ? piece.proud : 0); column += 1) {
    const inside = Math.max(0, Math.min(laid.width - 1, column));
    const past = Math.abs(column - inside);
    const way = wayAt(past ? inside : column);
    if (!way || laid.low >= way.head) {
      layRows(0, laid.height, column, inside, past);
      continue;
    }
    // Over the way it goes on. Beside a door it ends; beside an open way it goes round the corner.
    const split = Math.min(laid.height, way.head - laid.low);
    layRows(split, laid.height, column, inside, past);
    if (way.door !== false || past) continue;
    const at = laid.left + column;
    const [left, right] = [way.from > 0 ? at - way.from + 1 : Infinity, way.to < laid.left + laid.width ? way.to - at : Infinity];
    if (Math.min(left, right) <= piece.proud) layRows(0, split, column, (left <= right ? way.from - 1 : way.to) - laid.left, Math.min(left, right));
  }
}

export function lampsOf(laid: Laid, place: LayOn['place'], cellMetres = CELL_METRES): SceneLamp[] {
  const at = laid.piece.lightAt(laid.width, laid.height);
  const light = laid.piece.light;
  if (!at || !light) return [];
  const right = laid.mirrored ? laid.width - at[0] : at[0];
  const cube = place(Math.floor(laid.left + right), Math.floor(laid.low + at[1]), Math.floor(at[2]));
  return [
    {
      at: cube.map((edge) => edge + 0.5) as Size3,
      color: light.color ?? '#ffbb77',
      intensity: light.intensity ?? 1.5,
      range: (light.range ?? 3.5) * cellMetres,
    },
  ];
}

export interface PieceOptions {
  style?: StyleSpec | null;
  /** What `main` is made of. */
  main?: string;
  /** How wide and high a piece that repeats is laid; as large as is good to look at otherwise. */
  width?: number;
  height?: number;
  worn?: boolean;
  /** Cubes from the floor to its foot, for textures to lie as in the game. */
  foot?: number;
  /** Optional physical cube size override in metres (default derived from kit resolution / cellMetres). */
  cubeMetres?: number;
  /** Optional world-space cell edge length in metres (default 1 m). */
  cellMetres?: number;
}

/** One piece laid on a plain wall a little larger than it. */
export function pieceScene(kit: VoxelKitSpec, set: SurfaceSetSpec, id: string, options: PieceOptions = {}): VoxelScene | null {
  const spec = kit.pieces[id];
  if (!spec?.rows.length || !spec.rows[0].length) return null;
  const piece = new VoxelPiece(id, spec);
  const resolution = kit.resolution ?? DEFAULT_RESOLUTION;
  const cellMetres = options.cellMetres ?? CELL_METRES;
  const styles = Object.values(kit.styles);
  // A band's piece runs along the wall and a rib or a post from floor to ceiling, which says more than the one drawn.
  const runs = styles.some((style) => style.bands?.some((band) => band.piece === id));
  const stands = styles.some((style) => [style.rib, style.post, style.edge].includes(id));
  const [wide, high] = [piece.size?.[0] ?? resolution, piece.size?.[1] ?? resolution * (stands ? 2 : 1)];
  const width = Math.max(1, options.width ?? (piece.columns.count ? Math.max(wide, piece.width) : runs ? Math.max(piece.width, 2 * resolution) : piece.width));
  const height = Math.max(1, options.height ?? (piece.rows.count ? Math.max(high, piece.height) : piece.height));
  const [margin, back] = [3, Math.max(piece.deep, 1) + 2];
  const main = options.main ?? defaultWallSurface(null, kit, set, options.style ?? null);
  const palette = new Palette();
  const grid = new VoxelGrid([width + 2 * margin, height + 2 * margin, back + piece.proud + 1]);
  grid.fill([0, 0, 0], [grid.size[0], grid.size[1], back], palette.slot(main));
  const place: LayOn['place'] = (right, up, out) => [margin + right, margin + up, back + out];
  const laid: Laid = { piece, left: 0, low: 0, width, height };
  layPiece(laid, { grid, palette, surfaceOf: (role) => surfaceOfRole(kit, options.style ?? null, role, main), place });
  if (options.worn ?? true) wearEdges(grid, palette, set);
  const cubeMetres = options.cubeMetres ?? cellMetres / resolution;
  return {
    grid,
    surfaces: palette.names,
    cubeMetres,
    lamps: lampsOf(laid, place, cellMetres),
    focus: [grid.size[0] / 2, grid.size[1] / 2, back + piece.proud / 2],
    // As where it is placed by hand: in the middle of a cell, whose edge textures count from.
    tilesFrom: [margin - (Math.floor(resolution / 2) - Math.floor(width / 2)), margin - (options.foot ?? 0), 0],
  };
}

export interface BayOptions {
  /** In cells. */
  length?: number;
  height?: number;
  depth?: number;
  doorway?: boolean;
  ceiling?: boolean;
  wall?: string;
  floor?: string;
  seed?: number;
  worn?: boolean;
  /** Optional world-space cell edge length in metres (default 1 m). */
  cellMetres?: number;
  /** Optional physical cube size override in metres (default cellMetres / resolution). */
  cubeMetres?: number;
}

/** A wall dressed by a style, with the floor and the ceiling before it. */
export function bayScene(kit: VoxelKitSpec, set: SurfaceSetSpec, styleId: string, options: BayOptions = {}): VoxelScene | null {
  const style = kit.styles[styleId];
  if (!style) return null;
  const r = kit.resolution ?? DEFAULT_RESOLUTION;
  const cellMetres = options.cellMetres ?? CELL_METRES;
  const cubeMetres = options.cubeMetres ?? cellMetres / r;
  const cells = options.length ?? Math.max(2, Math.round(6 / cellMetres));
  const tall = options.height ?? 3 / cellMetres;
  const away = options.depth ?? 2 / cellMetres;
  const wallSurface = options.wall ?? defaultWallSurface(null, kit, set, style);
  const floorSurface = options.floor ?? wallSurface;
  const [length, height] = [cells * r, Math.max(4, Math.round(tall * r))];
  const depthCubes = Math.max(4, Math.round(away * r));
  // Room behind the face and under the floor for whatever the kit cuts into them.
  const deepest = Math.max(1, ...Object.entries(kit.pieces).map(([id, spec]) => (spec.rows.length ? new VoxelPiece(id, spec).deep : 0)));
  const back = deepest + 2;
  const palette = new Palette();
  const grid = new VoxelGrid([length, back + height + (options.ceiling ? back : 0), back + depthCubes]);
  const [wallSlot, floorSlot] = [palette.slot(wallSurface), palette.slot(floorSurface)];
  grid.fill([0, 0, 0], [length, back, grid.size[2]], floorSlot);
  grid.fill([0, back, 0], [length, back + height, back], wallSlot);
  if (options.ceiling) grid.fill([0, back + height, 0], [length, grid.size[1], grid.size[2]], wallSlot);

  const leafId = style.doorway?.leaf;
  const leaf = leafId && kit.pieces[leafId]?.rows.length ? new VoxelPiece(leafId, kit.pieces[leafId]) : null;
  const ways: Way[] = [];
  if (options.doorway ?? Boolean(style.doorway)) {
    const wide = Math.min(length - 2, Math.max(Math.round((0.875 / cellMetres) * r), leaf?.width ?? 0));
    const from = Math.round(length * 0.68 - wide / 2);
    const head = Math.min(height - 2, Math.max(Math.round((2.125 / cellMetres) * r), leaf?.height ?? 0));
    ways.push({ from, to: from + wide, head });
    // The leaf stands a little inside, so the way reads as one that is shut.
    grid.fill([from, back, 2], [from + wide, back + head, back], 0);
  }
  const lamps: SceneLamp[] = [];
  const surfaceOf = (main: string) => (role: string) => surfaceOfRole(kit, style, role, main);

  const awayCells = Math.max(1, Math.ceil(away));
  const tileUnder = (tiles: StyleSpec['floor'], main: string, place: (x: number, y: number) => LayOn['place']) => {
    dressTiles(kit, tiles, cells, awayCells, options.seed ?? 0).forEach((row, y) =>
      row.forEach((piece, x) => {
        if (!piece) return;
        const laid: Laid = { piece, left: 0, low: 0, width: r, height: r };
        layPiece(laid, { grid, palette, surfaceOf: surfaceOf(main), place: place(x, y) });
        lamps.push(...lampsOf(laid, place(x, y), cellMetres));
      }),
    );
  };
  // The top row of a tile lies to the north, which is toward the wall.
  tileUnder(style.floor, floorSurface, (x, y) => (right, up, out) => [x * r + right, back + out, back + (y + 1) * r - 1 - up]);
  if (options.ceiling) {
    tileUnder(style.ceiling, wallSurface, (x, y) => (right, up, out) => [x * r + right, back + height - 1 - out, back + (y + 1) * r - 1 - up]);
  }

  const place: LayOn['place'] = (right, up, out) => [right, back + up, back + out];
  for (const laid of dressWall(kit, style, { length, height, ways, seed: options.seed })) {
    layPiece(laid, { grid, palette, surfaceOf: surfaceOf(wallSurface), place }, ways);
    lamps.push(...lampsOf(laid, place, cellMetres));
  }
  for (const way of ways) {
    const shut = Math.max(2, back - 6);
    grid.fill([way.from, back, shut - 2], [way.to, back + way.head, shut], wallSlot);
    if (leaf?.fits(way.to - way.from, way.head)) {
      const onLeaf: LayOn['place'] = (right, up, out) => [right, back + up, shut + out];
      const laid: Laid = { piece: leaf, left: way.from, low: 0, width: way.to - way.from, height: way.head };
      layPiece(laid, { grid, palette, surfaceOf: surfaceOf(wallSurface), place: onLeaf });
    }
  }
  if (options.worn ?? true) wearEdges(grid, palette, set);
  return { grid, surfaces: palette.names, cubeMetres, lamps, focus: [length / 2, back + height / 2, back] };
}
