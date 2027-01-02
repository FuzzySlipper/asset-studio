/**
 * Free-standing things made of cubes: a `voxel_model` drawn layer by layer, and the `prop_shapes` of a Rusty Tales area,
 * which are boxes laid over each other. Both are read into one kind of grid, x to the east, y up and z to the south.
 */
import { VoxelGrid, type Size3 } from './grid.js';
import type { JsonPath } from './json-text.js';
import { CELL_METRES, DEFAULT_RESOLUTION } from './model.js';
import type { Region } from './pixels.js';
import type { OverlaySpec } from './overlays.js';
import type { ReferencesSpec } from './references.js';
import type { FoliageLayerSpec, GroundSkirtSpec, WoodExportSpec } from './tree-foliage.js';
import type { SlopeSpec } from './slopes.js';

export type { SlopeSpec } from './slopes.js';

/** [east, south, up], as `prop_shapes` have it. */
export type East = [number, number, number];

export interface LegendEntry {
  surface: string;
  /** What moves together; `body` where it is not said. */
  part?: string;
  /** These cubes hold the thing: where they lie against the floor, the wall or the ceiling it is fixed. */
  held?: boolean;
  /** Clockwise quarter turns of its picture, seen from above. */
  turn?: number;
  /** Which of the looks that a game gives the surface. */
  variant?: number;
  /** How its cubes are cut at 45 degrees (drawing only), matching upstream `rusty-engine`. */
  slope?: SlopeSpec;
}

/** What a thing's origin lies on: the floor, a wall to its north, or the ceiling above it. */
export type Stands = 'floor' | 'wall' | 'ceiling';

export interface HingeSpec {
  /** The way its axis goes. Angles are by the right hand about it, with x to the east, y up and z to the south. */
  hinge: 'east' | 'south' | 'up';
  /** How far it opens, in degrees from how it is drawn. */
  from?: number;
  to: number;
  /** What slows it, in newton metre seconds. */
  drag?: number;
}

/** What joins a part to its parent: glue as strong as what it is of, or of a share of that, a hinge, or nothing. */
export type JointSpec = 'glued' | 'loose' | { glue: number } | HingeSpec;

export interface LampSpec {
  /** Where its light is, in cubes from the origin; amid its cubes where it is not said. */
  at?: East;
  /** `#rrggbb` */
  color?: string;
  candela?: number;
  /** Metres. */
  reach?: number;
  /** The way it shines, if not every way. */
  aim?: East;
  /** Degrees across its cone. */
  angle?: number;
  /** The marks of the cubes that shine. With all of those gone it is out. */
  marks: string[];
  /** What cubes of a mark become when it goes out. */
  spent?: Record<string, string>;
}

export interface ModelLayer {
  /** From north to south, each from west to east; `.` and a space are empty. */
  rows: string[];
  /** How many layers are like this one, counted up. */
  times?: number;
}

export type MotionName = 'bob' | 'pulse' | 'spin' | 'wobble' | 'burst' | 'shatter';

export interface MotionSpec {
  motion: MotionName;
  /** The part that moves; all of the model where it is not said. */
  part?: string;
  /** Times what the motion does by itself. */
  amount?: number;
}

export interface ClipSpec {
  seconds?: number;
  motions: MotionSpec[];
}

export interface PartSpec {
  /** What it turns and grows about, in cubes from the middle of the model at its floor. */
  pivot?: East;
  parent?: string;
  /** What joins it to its parent in the game; `glued` where it is not said. */
  joint?: JointSpec;
}

export type Side = 'north' | 'east' | 'south' | 'west' | 'top' | 'under';

/** A picture over one side of some cubes, in the game: a label, a painting, a screen. */
export interface PictureSpec {
  side: Side;
  /** Those that show it, the first of them on each line of sight. It is stretched to the box about these. */
  marks: string[];
  /** What the game calls the picture; the name of its place where it is not said. */
  shows?: string;
  /** Quarter turns by the clock, for whoever looks at the side, of one on the top or under it, which has its upper edge to the north. */
  turn?: number;
  /** An image to show here, from the folder of the model's file. Baked into meshes; cubes that break show what the game gives them. */
  image?: string;
  /** The part of the image that it is, left, top, width and height in pixels, where it is not all of it. */
  region?: Region;
  /** Mirrored. */
  flip?: boolean;
}

export interface VoxelModelSpec {
  type: 'voxel_model';
  id: string;
  name?: string;
  /** The surface set its marks name surfaces of. */
  surfaces: string;
  /** Where that set is, from the folder of the model's file, if it is not beside it. */
  surfaces_file?: string;
  /** Metres across a cube. */
  cube?: number;
  size: East;
  /** What its origin lies on; the floor where it is not said. */
  stands?: Stands;
  /** The low corner in cubes from the origin; half of the size to the north-west, at the floor, where it is not said. */
  min?: East;
  legend: Record<string, string | LegendEntry>;
  /** From the floor up. */
  layers: ModelLayer[];
  parts?: Record<string, PartSpec>;
  clips?: Record<string, ClipSpec>;
  /** Lights that go with cubes, in the game. */
  lamps?: Record<string, LampSpec>;
  pictures?: Record<string, PictureSpec>;
  /** What it is drawn after. For the lab only. */
  references?: ReferencesSpec;
  /** Prefabs of the game that are seen with it. For the lab only. */
  overlays?: OverlaySpec[];
  /** Micro-voxel wood export options (floating-voxel pruning, blended outward normals, root/canopy AO). */
  wood?: WoodExportSpec;
  /** Pixel-art foliage-card canopy layer exported as Primitive 1 in hybrid multi-primitive GLBs. */
  foliage?: FoliageLayerSpec;
  /** Optional organic radial root-shadow / wildflower-tuft ground skirt exported as Primitive 2. */
  ground_skirt?: GroundSkirtSpec;
}

/** One box of a prop, in cells from the middle of its cell at the floor. Without a surface it cuts. */
export interface BoxSpec {
  min: number[];
  max: number[];
  surface?: string;
  repeat?: { by: number[]; times: number };
}

/** A prop of an area: where its boxes stand in the files, and what the area says of its cubes. */
export interface PlacedShape {
  /** `<definition>/<name>`, or the name alone where no definition is about it. */
  key: string;
  name: string;
  boxes: BoxSpec[];
  file: number;
  path: JsonPath;
  surfaces: string | null;
  /** Cubes across a cell. */
  resolution: number;
  cellMetres: number;
  /** One of a `prop_set`, which has more to say of it than its boxes. */
  ofSet?: boolean;
}

export const DEFAULT_CUBE = CELL_METRES / DEFAULT_RESOLUTION;
export const HALF_CUBE = DEFAULT_CUBE / 2;
/** The most cubes along a side of a model. */
export const MAX_MODEL = 256;
export const BODY = 'body';
export const MOTIONS: readonly MotionName[] = ['bob', 'pulse', 'spin', 'wobble', 'burst', 'shatter'];

/** What a mark of a model stands for. Slots of its grid count from 1 into these. */
export interface Mark extends LegendEntry {
  mark: string;
  part: string;
}

/** A model or a prop as cubes. */
export interface ModelBody {
  id: string;
  cube: number;
  /** The floor where it is not said. */
  stands?: Stands;
  /** The grid's low corner, in cubes from the origin: [east, up, south], as the grid has its axes. */
  corner: Size3;
  grid: VoxelGrid;
  marks: Mark[];
  parts: Record<string, PartSpec>;
  clips: Record<string, ClipSpec>;
  lamps?: Record<string, LampSpec>;
  pictures?: Record<string, PictureSpec>;
  wood?: WoodExportSpec;
  foliage?: FoliageLayerSpec;
  groundSkirt?: GroundSkirtSpec;
}

const isEmpty = (mark: string | undefined): boolean => mark === undefined || mark === '.' || mark === ' ';

export function legendEntry(entry: string | LegendEntry): LegendEntry {
  return typeof entry === 'string' ? { surface: entry } : isObject(entry) ? entry : { surface: '' };
}

function soundSlope(value: unknown): SlopeSpec | undefined {
  if (typeof value === 'string') return value.trim() ? value : undefined;
  if (Array.isArray(value) && value.length > 0 && value.every((one) => typeof one === 'string')) {
    return value.length === 1 ? (value[0].trim() ? value[0] : undefined) : value.slice();
  }
  return undefined;
}

/** What the legend says of a mark, in as few words as it takes. */
export function entryOf({ surface, part, held, turn, variant, slope }: LegendEntry): string | LegendEntry {
  const cleanSlope = soundSlope(slope);
  const more = {
    ...(part && part !== BODY ? { part } : {}),
    ...(held ? { held } : {}),
    ...(turn ? { turn } : {}),
    ...(variant ? { variant } : {}),
    ...(cleanSlope !== undefined ? { slope: cleanSlope } : {}),
  };
  return Object.keys(more).length ? { surface, ...more } : surface;
}

export function defaultMin([east, south]: readonly number[]): East {
  return [-Math.floor(east / 2), -Math.floor(south / 2), 0];
}

type Loose = Record<string, unknown>;
export const isObject = (value: unknown): value is Loose => typeof value === 'object' && value !== null && !Array.isArray(value);
const place = (value: unknown): East | undefined => (Array.isArray(value) && value.length === 3 && value.every(Number.isFinite) ? (value as East) : undefined);
const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const count = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

/** An object with these fields for its own, and without those that come to nothing. */
function mended<T>(from: Loose, fields: Partial<Record<keyof T, unknown>>): T {
  return Object.fromEntries(Object.entries({ ...from, ...fields }).filter(([, value]) => value !== undefined)) as T;
}

function soundJoint(joint: unknown): JointSpec | undefined {
  if (joint === 'glued' || joint === 'loose') return joint;
  if (!isObject(joint)) return undefined;
  if ('hinge' in joint) return mended<HingeSpec>(joint, { hinge: ['east', 'south', 'up'].includes(joint.hinge as string) ? joint.hinge : 'up', from: count(joint.from), to: count(joint.to) ?? 0, drag: count(joint.drag) });
  return 'glue' in joint ? { glue: count(joint.glue) ?? 1 } : undefined;
}

/**
 * The parts of a file, which may say anything of them: what is not as it should be is left out, for the lab to open the model
 * all the same. The validator tells of it, and the file keeps it until the part is changed.
 */
function soundParts(parts: unknown): Record<string, PartSpec> {
  if (!isObject(parts)) return {};
  return Object.fromEntries(
    Object.entries(parts).map(([name, part]) => [name, isObject(part) ? mended<PartSpec>(part, { parent: text(part.parent), pivot: place(part.pivot), joint: soundJoint(part.joint) }) : {}]),
  );
}

/** The lamps of a file, as {@link soundParts}. */
function soundLamps(lamps: unknown): Record<string, LampSpec> | undefined {
  if (!isObject(lamps)) return undefined;
  const sound = (lamp: Loose): LampSpec => {
    const spent = isObject(lamp.spent) ? Object.fromEntries(Object.entries(lamp.spent).filter(([, to]) => typeof to === 'string')) : undefined;
    return mended<LampSpec>(lamp, {
      at: place(lamp.at), color: text(lamp.color), candela: count(lamp.candela), reach: count(lamp.reach), aim: place(lamp.aim), angle: count(lamp.angle),
      marks: Array.isArray(lamp.marks) ? lamp.marks.filter((mark) => typeof mark === 'string') : [], spent,
    });
  };
  return Object.fromEntries(Object.entries(lamps).map(([name, lamp]) => [name, sound(isObject(lamp) ? lamp : {})]));
}

/** The pictures of a file, as {@link soundParts}. */
function soundPictures(pictures: unknown): Record<string, PictureSpec> | undefined {
  if (!isObject(pictures)) return undefined;
  const sound = (picture: Loose): PictureSpec =>
    mended<PictureSpec>(picture, {
      side: Object.hasOwn(FACES, picture.side as string) ? picture.side : 'south', turn: count(picture.turn), shows: text(picture.shows), image: text(picture.image),
      region: Array.isArray(picture.region) && picture.region.length === 4 && picture.region.every(Number.isFinite) ? picture.region : undefined, flip: picture.flip === true || undefined,
      marks: Array.isArray(picture.marks) ? picture.marks.filter((mark) => typeof mark === 'string') : [],
    });
  return Object.fromEntries(Object.entries(pictures).map(([name, picture]) => [name, sound(isObject(picture) ? picture : {})]));
}

/** The clips of a file, as {@link soundParts}, with the motions that there are. */
function soundClips(clips: unknown): Record<string, ClipSpec> {
  if (!isObject(clips)) return {};
  const sound = ({ seconds, motions, ...clip }: Loose): ClipSpec => {
    const known = Array.isArray(motions) ? motions.filter((one): one is Loose => isObject(one) && MOTIONS.includes(one.motion as MotionName)) : [];
    const runs = count(seconds);
    return mended<ClipSpec>(clip, { seconds: runs && runs > 0 ? runs : undefined, motions: known.map((one) => mended<MotionSpec>(one, { part: text(one.part), amount: count(one.amount) })) });
  };
  return Object.fromEntries(Object.entries(clips).map(([name, clip]) => [name, sound(isObject(clip) ? clip : {})]));
}

/** A model's cubes. Rows that are short or missing are empty there; the validator tells of them. */
export function readModel(spec: VoxelModelSpec, cube = spec.cube ?? DEFAULT_CUBE): ModelBody {
  const [east, south, up] = spec.size;
  const marks = Object.entries(spec.legend).map(([mark, entry]) => {
    const { surface, part, held, turn, variant, slope } = legendEntry(entry);
    const cleanSlope = soundSlope(slope);
    return {
      mark,
      surface: text(surface) ?? '',
      part: text(part) ?? BODY,
      ...(held ? { held } : {}),
      ...(turn ? { turn } : {}),
      ...(variant ? { variant } : {}),
      ...(cleanSlope !== undefined ? { slope: cleanSlope } : {}),
    };
  });
  const slots = new Map(marks.map(({ mark }, at) => [mark, at + 1]));
  const grid = new VoxelGrid([east, up, south]);
  let level = 0;
  for (const { rows, times } of spec.layers) {
    for (let copy = 0; copy < (times ?? 1); copy += 1, level += 1) {
      rows.forEach((row, z) => [...row].forEach((mark, x) => isEmpty(mark) || grid.set(x, level, z, slots.get(mark) ?? 0)));
    }
  }
  const [x, z, y] = place(spec.min) ?? defaultMin(spec.size);
  return {
    id: spec.id,
    cube,
    stands: spec.stands,
    corner: [x, y, z],
    grid,
    marks,
    parts: soundParts(spec.parts),
    clips: soundClips(spec.clips),
    lamps: soundLamps(spec.lamps),
    pictures: soundPictures(spec.pictures),
    ...(isObject(spec.wood) ? { wood: spec.wood as WoodExportSpec } : {}),
    ...(isObject(spec.foliage) ? { foliage: spec.foliage as FoliageLayerSpec } : {}),
    ...(isObject(spec.ground_skirt) ? { groundSkirt: spec.ground_skirt as GroundSkirtSpec } : {}),
  };
}

/** The layers that draw a grid, equal ones above each other as one. */
export function writeLayers(grid: VoxelGrid, marks: readonly Mark[]): ModelLayer[] {
  const [width, height, depth] = grid.size;
  const layers: ModelLayer[] = [];
  let before = '';
  for (let y = 0; y < height; y += 1) {
    const rows = Array.from({ length: depth }, (_, z) => {
      let row = '';
      for (let x = 0; x < width; x += 1) row += marks[grid.get(x, y, z) - 1]?.mark ?? '.';
      return row;
    });
    const text = rows.join('\n');
    const last = layers[layers.length - 1];
    if (last && text === before) last.times = (last.times ?? 1) + 1;
    else layers.push({ rows });
    before = text;
  }
  // How often stands before what, so that it is seen without reading past the rows.
  return layers.map(({ rows, times }) => (times ? { times, rows } : { rows }));
}

const MARKS = '#=oxabcdefghijklmnpqrstuvwyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+*%&@$!?:;~^|/-_<>()[]{}';

/** A mark for a surface that none of `taken` is: a letter of its name if one is free. */
export function freeMark(surface: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const wanted = [...surface.toLowerCase(), ...surface.toUpperCase()].filter((letter) => /[a-z]/i.test(letter));
  const free = [...wanted, ...MARKS].find((mark) => !used.has(mark));
  if (free) return free;
  for (let code = 0xa1; ; code += 1) if (!used.has(String.fromCharCode(code))) return String.fromCharCode(code);
}

// ---- boxes ----

/** The first cube whose middle is not below a place, as the game takes boxes to its cubes. */
export function firstCube(at: number, resolution: number): number {
  return Math.ceil(at * resolution - 0.5) + 0; // no -0
}

export interface CubeBox {
  /** [east, up, south], from the first cube up to `to`, which is not in it. */
  from: Size3;
  to: Size3;
}

/** The boxes a box stands for, with its repeats, in cubes. */
export function cubesOfBox(box: BoxSpec, resolution: number): CubeBox[] {
  const by = box.repeat?.by ?? [0, 0, 0];
  const place = (corner: readonly number[], copy: number): Size3 =>
    [0, 2, 1].map((axis) => firstCube(corner[axis] + copy * by[axis], resolution)) as Size3;
  return Array.from({ length: Math.max(1, box.repeat?.times ?? 1) }, (_, copy) => ({ from: place(box.min, copy), to: place(box.max, copy) }));
}

/** What the boxes of a prop make, with `room` cubes of free space about it at the least. */
export function readBoxes(id: string, boxes: readonly BoxSpec[], resolution: number, cellMetres = CELL_METRES, room = 0): ModelBody & { owner: Int32Array } {
  const laid = boxes.map((box) => cubesOfBox(box, resolution));
  const [low, high]: [Size3, Size3] = [
    [Infinity, Infinity, Infinity],
    [-Infinity, -Infinity, -Infinity],
  ];
  boxes.forEach((box, at) => {
    if (!box.surface) return;
    for (const { from, to } of laid[at]) {
      for (let axis = 0; axis < 3; axis += 1) {
        low[axis] = Math.min(low[axis], from[axis]);
        high[axis] = Math.max(high[axis], to[axis]);
      }
    }
  });
  if (low[0] === Infinity) [low[0], low[1], low[2], high[0], high[1], high[2]] = [0, 0, 0, 1, 1, 1];
  if (room) {
    // The whole cell, so that a prop can grow in it, and free cubes past that.
    const half = Math.ceil(resolution / 2);
    for (const axis of [0, 2]) {
      // As far on both sides, so that the middle of the cell is the middle of the grid.
      const reach = Math.max(room - low[axis], high[axis] + room, half);
      [low[axis], high[axis]] = [-reach, reach];
    }
    low[1] = Math.min(low[1], 0);
    high[1] = Math.max(high[1] + room, resolution);
  }
  const grid = new VoxelGrid(high.map((edge, axis) => edge - low[axis]) as Size3);
  const owner = new Int32Array(grid.cells.length).fill(-1);
  const marks: Mark[] = [];
  boxes.forEach((box, at) => {
    let slot = 0;
    if (box.surface) {
      slot = marks.findIndex((one) => one.surface === box.surface) + 1;
      if (!slot) slot = marks.push({ mark: freeMark(box.surface, marks.map((one) => one.mark)), surface: box.surface, part: BODY });
    }
    for (const { from, to } of laid[at]) {
      const [a, b] = [from.map((edge, axis) => Math.max(0, edge - low[axis])), to.map((edge, axis) => Math.min(grid.size[axis], edge - low[axis]))];
      for (let z = a[2]; z < b[2]; z += 1) {
        for (let y = a[1]; y < b[1]; y += 1) {
          for (let x = a[0]; x < b[0]; x += 1) {
            const cell = indexOf(grid, x, y, z);
            grid.cells[cell] = slot;
            owner[cell] = at;
          }
        }
      }
    }
  });
  return { id, cube: cellMetres / resolution, corner: low, grid, marks, parts: {}, clips: {}, owner };
}

export const indexOf = (grid: VoxelGrid, x: number, y: number, z: number): number => x + grid.size[0] * (y + grid.size[1] * z);

/** A cube edge in cells, without the dust of a cube that is no binary fraction. */
const inCells = (cubes: number, cubesPerCell: number): number => {
  const at = cubes / cubesPerCell;
  return Number.isInteger(cubesPerCell) && Number.isInteger(Math.log2(cubesPerCell)) ? at : Math.round(at * 1e6) / 1e6;
};

/** Boxes as `prop_shapes` write them. */
export function boxSpec({ from, to }: CubeBox, surface: string | undefined, corner: Size3, cubesPerCell: number): BoxSpec {
  const at = (edge: Size3): East => [0, 2, 1].map((axis) => inCells(edge[axis] + corner[axis], cubesPerCell)) as East;
  return { min: at(from), max: at(to), ...(surface ? { surface } : {}) };
}

interface Laid extends CubeBox {
  slot: number;
}

const ORDERS: readonly Size3[] = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
];
/** Beyond so many looks at cubes a model is taken apart in one pass instead. */
const PATIENCE = 1.2e8;

/**
 * Takes a grid apart into boxes from the last one laid to the first: whatever a later box covers, an earlier one may run
 * under, so a frame with panels let in is one box and not twelve. `cuts` is what a cut cube counts against one that
 * stands; 0 makes no cuts. Null when it takes too long.
 */
function peel(grid: VoxelGrid, cuts: number): Laid[] | null {
  const [width, height, depth] = grid.size;
  const { cells } = grid;
  const steps = [1, width, width * height];
  const open = new Uint8Array(cells.length).fill(1);
  let left = cells.reduce((sum, slot) => sum + (slot ? 1 : 0), 0);
  let looks = 0;
  const out: Laid[] = [];

  /** The cubes of a slab that are this slot's and not covered yet, or -1 where something else is in the way. */
  const slab = (from: number[], to: number[], slot: number): number => {
    let own = 0;
    for (let z = from[2]; z < to[2]; z += 1) {
      for (let y = from[1]; y < to[1]; y += 1) {
        let at = from[0] + width * (y + height * z);
        for (let x = from[0]; x < to[0]; x += 1, at += 1) {
          looks += 1;
          if (!open[at]) continue;
          if (cells[at] !== slot) return -1;
          own += 1;
        }
      }
    }
    return own;
  };

  const grow = (seed: number[], slot: number, order: Size3): { from: number[]; to: number[]; own: number } => {
    const [from, to] = [seed.slice(), seed.map((edge) => edge + 1)];
    let own = 1;
    for (const axis of order) {
      for (const up of [true, false]) {
        for (;;) {
          const [a, b] = [from.slice(), to.slice()];
          if (up) [a[axis], b[axis]] = [to[axis], to[axis] + 1];
          else [a[axis], b[axis]] = [from[axis] - 1, from[axis]];
          if (a[axis] < 0 || b[axis] > grid.size[axis]) break;
          const more = slab(a, b, slot);
          if (more < 0) break;
          own += more;
          if (up) to[axis] += 1;
          else from[axis] -= 1;
        }
      }
    }
    return { from, to, own };
  };

  while (left > 0) {
    let best: { from: number[]; to: number[]; slot: number; worth: number } | null = null;
    for (let z = 0; z < depth; z += 1) {
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const at = x + width * (y + height * z);
          const slot = cells[at];
          if (!open[at] || (!slot && !cuts)) continue;
          // Only from corners of what is left: every region has one.
          const goesOn = (axis: number, edge: number) => edge > 0 && open[at - steps[axis]] === 1 && cells[at - steps[axis]] === slot;
          if (goesOn(0, x) || goesOn(1, y) || goesOn(2, z)) continue;
          for (const order of ORDERS) {
            const { from, to, own } = grow([x, y, z], slot, order);
            const worth = slot ? own : own * cuts;
            if (!best || worth > best.worth) best = { from, to, slot, worth };
          }
          if (looks > PATIENCE) return null;
        }
      }
    }
    if (!best) return null;
    // No farther than the last cube of its own on every side.
    const [low, high] = [best.to.slice(), best.from.slice()];
    for (let z = best.from[2]; z < best.to[2]; z += 1) {
      for (let y = best.from[1]; y < best.to[1]; y += 1) {
        for (let x = best.from[0]; x < best.to[0]; x += 1) {
          const at = x + width * (y + height * z);
          if (!open[at]) continue;
          open[at] = 0;
          if (cells[at]) left -= 1;
          [x, y, z].forEach((edge, axis) => {
            low[axis] = Math.min(low[axis], edge);
            high[axis] = Math.max(high[axis], edge + 1);
          });
        }
      }
    }
    out.push({ from: low as Size3, to: high as Size3, slot: best.slot });
  }
  return needed(grid, out.reverse());
}

/** Boxes that change nothing left out, cuts of what is empty above all. */
function needed(grid: VoxelGrid, boxes: Laid[]): Laid[] {
  const [slots, owner] = [new Uint16Array(grid.cells.length), new Int32Array(grid.cells.length).fill(-1)];
  boxes.forEach(({ from, to, slot }, at) => {
    for (let z = from[2]; z < to[2]; z += 1) {
      for (let y = from[1]; y < to[1]; y += 1) {
        for (let x = from[0]; x < to[0]; x += 1) {
          const cell = indexOf(grid, x, y, z);
          if (slots[cell] === slot) continue;
          slots[cell] = slot;
          owner[cell] = at;
        }
      }
    }
  });
  const used = new Set(owner);
  return boxes.filter((_, at) => used.has(at));
}

/** Boxes beside each other, none over another, in one pass. */
function partition(grid: VoxelGrid): Laid[] {
  const [width, height, depth] = grid.size;
  const done = new Uint8Array(grid.cells.length);
  const out: Laid[] = [];
  for (let y = 0; y < height; y += 1) {
    for (let z = 0; z < depth; z += 1) {
      for (let x = 0; x < width; x += 1) {
        const slot = grid.get(x, y, z);
        if (!slot || done[indexOf(grid, x, y, z)]) continue;
        const free = (from: Size3, to: Size3): boolean => {
          for (let c = from[2]; c < to[2]; c += 1) {
            for (let b = from[1]; b < to[1]; b += 1) {
              for (let a = from[0]; a < to[0]; a += 1) if (grid.get(a, b, c) !== slot || done[indexOf(grid, a, b, c)]) return false;
            }
          }
          return true;
        };
        const to: Size3 = [x + 1, y + 1, z + 1];
        while (to[0] < width && free([to[0], y, z], [to[0] + 1, y + 1, z + 1])) to[0] += 1;
        while (to[2] < depth && free([x, y, to[2]], [to[0], y + 1, to[2] + 1])) to[2] += 1;
        while (to[1] < height && free([x, to[1], z], [to[0], to[1] + 1, to[2]])) to[1] += 1;
        for (let c = z; c < to[2]; c += 1) for (let b = y; b < to[1]; b += 1) done.fill(1, indexOf(grid, x, b, c), indexOf(grid, to[0], b, c));
        out.push({ from: [x, y, z], to, slot });
      }
    }
  }
  return out;
}

/** The fewest boxes found that make the grid when they are laid in order. */
export function decompose(grid: VoxelGrid, options: { cuts?: boolean } = {}): Laid[] {
  const plain = partition(grid);
  let best = plain;
  for (const weight of (options.cuts ?? true) ? [0, 0.35, 1] : [0]) {
    const found = peel(grid, weight);
    if (!found) break;
    if (found.length < best.length) best = found;
  }
  return best;
}

/** A model as the boxes of a prop, in cells of `cellMetres`. Marks of one surface are one here. */
export function writeBoxes(body: ModelBody, cellMetres = CELL_METRES, options: { cuts?: boolean } = {}): BoxSpec[] {
  const names = [...new Set(body.marks.map((mark) => mark.surface))];
  const slots = body.marks.map((mark) => names.indexOf(mark.surface) + 1);
  const grid = new VoxelGrid(body.grid.size, body.grid.cells.map((slot) => (slot ? slots[slot - 1] : 0)));
  return decompose(grid, options).map((box) => boxSpec(box, names[box.slot - 1], body.corner, cellMetres / body.cube));
}

/** Boxes that turn one grid into another when they are laid over what makes the first. */
export function boxesForChange(was: VoxelGrid, now: VoxelGrid, marks: readonly Mark[], corner: Size3, cubesPerCell: number): BoxSpec[] {
  const [put, cut] = [new VoxelGrid(was.size), new VoxelGrid(was.size)];
  now.cells.forEach((slot, at) => {
    if (slot === was.cells[at]) return;
    if (slot) put.cells[at] = slot;
    else cut.cells[at] = 1;
  });
  return [
    ...decompose(cut, { cuts: false }).map((box) => boxSpec(box, undefined, corner, cubesPerCell)),
    ...decompose(put, { cuts: false }).map((box) => boxSpec(box, marks[box.slot - 1].surface, corner, cubesPerCell)),
  ];
}

/** Whether every edge of the boxes is on a cube of an area with so many to a cell. */
export function onCubes(boxes: readonly BoxSpec[], resolution: number): boolean {
  const whole = (at: number) => Math.abs(at * resolution - Math.round(at * resolution)) < 1e-4;
  return boxes.every((box) => [...box.min, ...box.max, ...(box.repeat?.by ?? [])].every(whole));
}

/** Cubes to a cell that have every edge of the boxes on one: those wanted if they do, else the model's own, else the fewest. */
export function resolutionFor(boxes: readonly BoxSpec[], own: number, wanted?: number): number {
  const tries = [wanted ?? 0, Math.round(own), ...Array.from({ length: 256 }, (_, at) => at + 1)];
  return tries.find((one) => one >= 1 && onCubes(boxes, one)) ?? Math.max(1, Math.round(own));
}

/** A prop in a file of its own, which says what an area about it would, so that it is read again as the same cubes. */
export function propsFile(name: string, boxes: BoxSpec[], resolution: number, cellMetres: number) {
  return { resolution, cell_size: cellMetres, prop_shapes: { [name]: boxes } };
}

// ---- symmetry and filling ----

export type ModelSymmetry = 'none' | 'x' | 'z' | 'xz' | 'radial';

/** The cubes one stands for under a symmetry about the middle of the grid; `radial` is quarter turns about the upright. */
export function mirroredCubes([x, y, z]: Size3, [width, , depth]: Size3, symmetry: ModelSymmetry): Size3[] {
  const out: Size3[] = [[x, y, z]];
  if (symmetry === 'x' || symmetry === 'xz') out.push([width - 1 - x, y, z]);
  if (symmetry === 'z' || symmetry === 'xz') out.push([x, y, depth - 1 - z]);
  if (symmetry === 'xz') out.push([width - 1 - x, y, depth - 1 - z]);
  // A quarter turn takes cubes to cubes only where both sides are even or both are odd.
  if (symmetry === 'radial' && (width - depth) % 2 === 0) {
    let [a, b] = [2 * x - (width - 1), 2 * z - (depth - 1)];
    for (let turn = 0; turn < 3; turn += 1) {
      [a, b] = [-b, a];
      const at: Size3 = [(a + width - 1) / 2, y, (b + depth - 1) / 2];
      if (at[0] >= 0 && at[0] < width && at[2] >= 0 && at[2] < depth) out.push(at);
    }
  }
  return out;
}

const SIX: readonly Size3[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

/** The cubes of one mark that hang together with a cube. */
export function connected(grid: VoxelGrid, from: Size3): Size3[] {
  const slot = grid.get(...from);
  return spread(from, grid, SIX, (at) => grid.get(...at) === slot);
}

/** The flat patch a side of a cube is on: cubes of its mark beside it with the same side free. `side` is as in `FACE_AXES`. */
export function flatPatch(grid: VoxelGrid, from: Size3, side: number): Size3[] {
  const slot = grid.get(...from);
  const out = SIX[side];
  const free = ([x, y, z]: Size3) => grid.get(x + out[0], y + out[1], z + out[2]) === 0;
  return spread(from, grid, SIX.filter((_, at) => at >> 1 !== side >> 1), (at) => grid.get(...at) === slot && free(at));
}

function spread(from: Size3, grid: VoxelGrid, ways: readonly Size3[], belongs: (at: Size3) => boolean): Size3[] {
  if (!grid.contains(...from) || !belongs(from)) return [];
  const seen = new Uint8Array(grid.cells.length);
  seen[indexOf(grid, ...from)] = 1;
  const out: Size3[] = [from];
  for (let next = 0; next < out.length; next += 1) {
    for (const [dx, dy, dz] of ways) {
      const at: Size3 = [out[next][0] + dx, out[next][1] + dy, out[next][2] + dz];
      if (!grid.contains(...at) || seen[indexOf(grid, ...at)] || !belongs(at)) continue;
      seen[indexOf(grid, ...at)] = 1;
      out.push(at);
    }
  }
  return out;
}

export interface CubeHit {
  cube: Size3;
  /** The side it was met on, by direction (+x, -x, +y, -y, +z, -z). */
  side: number;
}

/** The first cube along a ray, in cubes from the grid's corner. */
export function castRay(grid: VoxelGrid, origin: Size3, direction: Size3): CubeHit | null {
  let [near, far, side] = [0, Infinity, 0];
  for (let axis = 0; axis < 3; axis += 1) {
    if (Math.abs(direction[axis]) < 1e-12) {
      if (origin[axis] < 0 || origin[axis] > grid.size[axis]) return null;
      continue;
    }
    const up = direction[axis] > 0;
    const [enter, leave] = [((up ? 0 : grid.size[axis]) - origin[axis]) / direction[axis], ((up ? grid.size[axis] : 0) - origin[axis]) / direction[axis]];
    if (enter > near) [near, side] = [enter, axis * 2 + (up ? 1 : 0)];
    far = Math.min(far, leave);
  }
  if (near > far) return null;
  const at = origin.map((edge, axis) => Math.min(grid.size[axis] - 1, Math.max(0, Math.floor(edge + direction[axis] * (near + 1e-9))))) as Size3;
  const next = at.map((edge, axis) => (direction[axis] === 0 ? Infinity : (edge + (direction[axis] > 0 ? 1 : 0) - origin[axis]) / direction[axis]));
  while (grid.contains(...at)) {
    if (grid.get(...at)) return { cube: at, side };
    const axis = next[0] <= next[1] && next[0] <= next[2] ? 0 : next[1] <= next[2] ? 1 : 2;
    const up = direction[axis] > 0;
    at[axis] += up ? 1 : -1;
    next[axis] += Math.abs(1 / direction[axis]);
    side = axis * 2 + (up ? 1 : 0);
  }
  return null;
}

/** A body in a box of another size, its low corner moved by so many cubes. */
export function resizeBody(body: ModelBody, size: Size3, shift: Size3 = [0, 0, 0]): VoxelGrid {
  const grid = new VoxelGrid(size);
  const [width, height, depth] = body.grid.size;
  for (let z = 0; z < depth; z += 1) {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) grid.set(x + shift[0], y + shift[1], z + shift[2], body.grid.get(x, y, z));
    }
  }
  return grid;
}

/** The box about the cubes that stand; null where none do. */
export function boundsOf(grid: VoxelGrid): CubeBox | null {
  const [from, to]: [Size3, Size3] = [[...grid.size], [0, 0, 0]];
  for (let z = 0; z < grid.size[2]; z += 1) {
    for (let y = 0; y < grid.size[1]; y += 1) {
      for (let x = 0; x < grid.size[0]; x += 1) {
        if (!grid.get(x, y, z)) continue;
        [x, y, z].forEach((edge, axis) => {
          from[axis] = Math.min(from[axis], edge);
          to[axis] = Math.max(to[axis], edge + 1);
        });
      }
    }
  }
  return to[0] ? { from, to } : null;
}

/** The marks that lamps and pictures name. Nothing is drawn with some of them before a lamp is out. */
export function namedMarks({ lamps, pictures }: Pick<ModelBody, 'lamps' | 'pictures'>): Set<string> {
  return new Set([
    ...Object.values(lamps ?? {}).flatMap(({ marks, spent }) => [...(marks ?? []), ...Object.entries(spent ?? {}).flat()]),
    ...Object.values(pictures ?? {}).flatMap(({ marks }) => marks),
  ]);
}

/** Along which axis of a grid whoever looks at a side sees it, whether that is the high side, and which ways are to their right and down for a picture on it. */
export const FACES: Record<Side, { axis: 0 | 1 | 2; high: boolean; right: Size3; down: Size3 }> = {
  north: { axis: 2, high: false, right: [-1, 0, 0], down: [0, -1, 0] },
  east: { axis: 0, high: true, right: [0, 0, -1], down: [0, -1, 0] },
  south: { axis: 2, high: true, right: [1, 0, 0], down: [0, -1, 0] },
  west: { axis: 0, high: false, right: [0, 0, 1], down: [0, -1, 0] },
  top: { axis: 1, high: true, right: [1, 0, 0], down: [0, 0, 1] },
  under: { axis: 1, high: false, right: [-1, 0, 0], down: [0, 0, 1] },
};

/** Where a picture is on a body. */
export interface PicturePlace {
  /** The cubes that show it, and the box about them that it is stretched to. */
  cubes: Size3[];
  from: Size3;
  to: Size3;
  right: Size3;
  down: Size3;
}

export function placeOf({ grid, marks }: Pick<ModelBody, 'grid' | 'marks'>, { side, marks: shown, turn }: PictureSpec): PicturePlace | null {
  const { axis, high, right, down } = FACES[side];
  const shows = [false, ...marks.map(({ mark }) => shown.includes(mark))];
  const [across, along] = [0, 1, 2].filter((one) => one !== axis);
  // On each line of sight, how far in the nearest is: the last that is met going up, or the first.
  const nearest = new Int32Array(grid.size[across] * grid.size[along]).fill(-1);
  let cell = 0;
  for (let z = 0; z < grid.size[2]; z += 1) {
    for (let y = 0; y < grid.size[1]; y += 1) {
      for (let x = 0; x < grid.size[0]; x += 1, cell += 1) {
        if (!shows[grid.cells[cell]]) continue;
        const line = (axis === 0 ? y : x) + grid.size[across] * (axis === 2 ? y : z);
        if (high || nearest[line] < 0) nearest[line] = axis === 0 ? x : axis === 1 ? y : z;
      }
    }
  }
  const cubes: Size3[] = [];
  nearest.forEach((depth, line) => {
    if (depth < 0) return;
    const cube: Size3 = [depth, depth, depth];
    cube[across] = line % grid.size[across];
    cube[along] = Math.floor(line / grid.size[across]);
    cubes.push(cube);
  });
  if (!cubes.length) return null;
  const edges = (pick: (...all: number[]) => number, more: number) => [0, 1, 2].map((one) => cubes.reduce((edge, cube) => pick(edge, cube[one] + more), cubes[0][one] + more)) as Size3;
  let ways: [Size3, Size3] = [right, down];
  // By the clock for whoever looks: what was to the right goes down.
  for (let quarter = 0; axis === 1 && quarter < ((turn ?? 0) & 3); quarter += 1) ways = [ways[1], ways[0].map((way) => -way || 0) as Size3];
  return { cubes, from: edges(Math.min, 0), to: edges(Math.max, 1), right: ways[0], down: ways[1] };
}

/** How many cubes a picture's place is across and high. */
export function shapeOf({ from, to, right, down }: PicturePlace): [number, number] {
  return [right, down].map((way) => way.reduce((sum, one, axis) => sum + Math.abs(one) * (to[axis] - from[axis]), 0)) as [number, number];
}

/** The path of a file that is named from the folder of another, which may be a URL. */
export function besideFile(file: string, path: string): string {
  const parts = file.split('/').slice(0, -1);
  for (const part of path.split('/')) {
    if (part === '..' && parts.length && parts[parts.length - 1] !== '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return parts.join('/');
}

/** What is placed in a body, its pivots and lights, taken elsewhere. */
function placed({ parts, lamps }: ModelBody, move: (at: East) => East): Pick<ModelBody, 'parts' | 'lamps'> {
  const each = <T>(all: Record<string, T>, change: (one: T) => T) => Object.fromEntries(Object.entries(all).map(([name, one]) => [name, change(one)]));
  return {
    parts: each(parts, (part) => (part.pivot ? { ...part, pivot: move(part.pivot) } : part)),
    lamps: lamps && each(lamps, (lamp) => (lamp.at ? { ...lamp, at: move(lamp.at) } : lamp)),
  };
}

/** The same cubes with the origin on something else: at the middle of their foot, of their back, or of their top. */
export function standing(body: ModelBody, stands: Stands): ModelBody {
  const [width, height, depth] = body.grid.size;
  const [x, z] = [-Math.floor(width / 2), -Math.floor(depth / 2)];
  const corner: Size3 = stands === 'wall' ? [x, -Math.floor(height / 2), 0] : [x, stands === 'ceiling' ? -height : 0, z];
  const by = corner.map((edge, axis) => edge - body.corner[axis]);
  return { ...body, stands, corner, ...placed(body, ([east, south, up]) => [east + by[0], south + by[2], up + by[1]]) };
}

/** The plane a thing's origin lies in: its axis, the edge of the grid's cubes it is at, and the side of it that shows. */
export interface Ground {
  axis: 0 | 1 | 2;
  at: number;
  side: number;
}

export function groundOf({ stands, corner }: Pick<ModelBody, 'stands' | 'corner'>): Ground {
  if (stands === 'wall') return { axis: 2, at: -corner[2], side: 4 };
  return { axis: 1, at: -corner[1], side: stands === 'ceiling' ? 3 : 2 };
}

/** A symmetry as far as it makes sense: what hangs on a wall has no other half behind that. */
export function symmetryFor(symmetry: ModelSymmetry, stands: Stands | undefined): ModelSymmetry {
  if (stands !== 'wall') return symmetry;
  return symmetry === 'x' || symmetry === 'xz' ? 'x' : 'none';
}

/** A model that says what a body is. */
export function modelOfBody(body: ModelBody, surfaces: string, extra: Partial<VoxelModelSpec> = {}): VoxelModelSpec {
  const [width, height, depth] = body.grid.size;
  const { corner } = body;
  const size: East = [width, depth, height];
  const min: East = [corner[0], corner[2], corner[1]];
  const plain = defaultMin(size).every((edge, axis) => edge === min[axis]);
  const named = namedMarks(body);
  const used = body.marks.filter(({ mark }, at) => body.grid.cells.includes(at + 1) || named.has(mark));
  const some = <T extends object>(field: string, value: T | undefined) => (value && Object.keys(value).length ? { [field]: value } : {});
  return {
    type: 'voxel_model',
    id: body.id,
    ...extra,
    surfaces,
    cube: body.cube,
    size,
    ...(body.stands && body.stands !== 'floor' ? { stands: body.stands } : {}),
    ...(plain ? {} : { min }),
    legend: Object.fromEntries((used.length ? used : body.marks).map((mark) => [mark.mark, entryOf(mark)])),
    layers: writeLayers(body.grid, body.marks),
    ...some('parts', body.parts),
    ...some('clips', body.clips),
    ...some('lamps', body.lamps),
    ...some('pictures', body.pictures),
  };
}

/** A body without the empty cubes about it. */
export function trimmed(body: ModelBody): ModelBody {
  const bounds = boundsOf(body.grid);
  if (!bounds) return body;
  const size = bounds.to.map((edge, axis) => edge - bounds.from[axis]) as Size3;
  const grid = resizeBody(body, size, bounds.from.map((edge) => -edge) as Size3);
  return { ...body, grid, corner: body.corner.map((edge, axis) => edge + bounds.from[axis]) as Size3 };
}

/** The same model of cubes half as wide, for detail as fine as the half cubes of reliefs. */
export function halved(body: ModelBody): ModelBody {
  const grid = new VoxelGrid(body.grid.size.map((edge) => edge * 2) as Size3);
  const [width, height, depth] = grid.size;
  for (let z = 0; z < depth; z += 1) {
    for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) grid.set(x, y, z, body.grid.get(x >> 1, y >> 1, z >> 1));
  }
  return { ...body, cube: body.cube / 2, corner: body.corner.map((edge) => edge * 2) as Size3, grid, ...placed(body, (at) => at.map((edge) => edge * 2) as East) };
}

/** On which sides of a body there may be more of it, not through what it stands on: low and high along each axis. */
function open(stands: Stands | undefined): [Size3, Size3] {
  if (stands === 'wall') return [[1, 1, 0], [1, 1, 1]];
  return stands === 'ceiling' ? [[1, 1, 1], [1, 0, 1]] : [[1, 0, 1], [1, 1, 1]];
}

/** How many free cubes a body may have about it, up to so many, and be no larger than a model may. */
export function roomFor({ grid, stands }: ModelBody, wanted: number): number {
  const [low, high] = open(stands);
  return Math.max(0, Math.min(wanted, ...grid.size.map((edge, axis) => Math.floor((MAX_MODEL - edge) / (low[axis] + high[axis])))));
}

/** A body in a larger grid, as far on both sides, so that its middle stays the middle. */
export function padded(body: ModelBody, room: number): ModelBody {
  const [low, high] = open(body.stands);
  const size = body.grid.size.map((edge, axis) => edge + room * (low[axis] + high[axis])) as Size3;
  const shift = low.map((side) => side * room) as Size3;
  return { ...body, corner: body.corner.map((edge, axis) => edge - shift[axis]) as Size3, grid: resizeBody(body, size, shift) };
}

/** The part of a padded body that was there before, larger where cubes were put about it, and on both sides where it has a middle. */
export function unpadded(body: ModelBody, room: number): ModelBody {
  const [low, high] = open(body.stands);
  const bounds = boundsOf(body.grid);
  const off = [0, 1, 2].map((axis) => {
    const [from, to] = [low[axis] * room, high[axis] * room];
    const [a, b] = bounds ? [Math.min(from, bounds.from[axis]), Math.min(to, body.grid.size[axis] - bounds.to[axis])] : [from, to];
    const middle = axis === 0 || (axis === 2 && body.stands !== 'wall');
    return middle ? [Math.min(a, b), Math.min(a, b)] : [a, b];
  });
  const size = body.grid.size.map((edge, axis) => edge - off[axis][0] - off[axis][1]) as Size3;
  return { ...body, corner: body.corner.map((edge, axis) => edge + off[axis][0]) as Size3, grid: resizeBody(body, size, off.map(([from]) => -from) as Size3) };
}

/** A body in a box of another size, about its middle, and from what it stands on. */
export function resized(body: ModelBody, size: Size3): ModelBody {
  const was = body.grid.size;
  const half = (axis: number) => Math.floor(size[axis] / 2) - Math.floor(was[axis] / 2);
  const shift: Size3 = [half(0), body.stands === 'ceiling' ? size[1] - was[1] : 0, body.stands === 'wall' ? 0 : half(2)];
  return { ...body, grid: resizeBody(body, size, shift), corner: body.corner.map((edge, axis) => edge - shift[axis]) as Size3 };
}
