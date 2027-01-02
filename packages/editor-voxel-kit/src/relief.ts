/**
 * The Engine's relief of half cubes, cut as `svc_mesh::relief` cuts it: a picture is laid on each flat patch of a
 * material as a frame is on a window, its corners on the patch's corners, its edges along the patch's edges and its
 * middle over and over between them. `test/fixtures/engine-relief.json` holds what the Engine's own code cuts.
 */
import { VoxelGrid, type Size3 } from './grid.js';
import type { ReliefSpec } from './model.js';
import { MAX_BORDER, effectiveBorder, readPicture } from './picture.js';
import { isCube, shapeHalf } from './slopes.js';

/** How many cubes about the box a patch is followed into. */
const REACH = MAX_BORDER / 2 + 2;
/** A chip runs for so many half cubes, and some of those stay. */
const CHIP_LENGTH = 3;
const CHIPPED_IN_A_CHIP = Math.fround(0.8);

export interface CubeRelief {
  width: number;
  height: number;
  cut: Uint8Array;
  border: number;
  wear: number;
}

export function cubeRelief(spec: ReliefSpec): CubeRelief | null {
  const picture = readPicture(spec.picture);
  if (!picture) return null;
  return {
    ...picture,
    border: effectiveBorder(spec.border ?? 0, picture.width, picture.height),
    wear: Math.fround(Math.min(1, Math.max(0, spec.wear ?? 0))),
  };
}

/** The relief of material slots, those with equal ones sharing it. */
export class Reliefs {
  readonly pictures: CubeRelief[] = [];
  /** By slot, one more than its picture. */
  private readonly slots = new Map<number, number>();

  add(slot: number, relief: CubeRelief): void {
    const same = (known: CubeRelief) =>
      known.width === relief.width &&
      known.height === relief.height &&
      known.border === relief.border &&
      known.wear === relief.wear &&
      known.cut.every((cut, at) => cut === relief.cut[at]);
    let at = this.pictures.findIndex(same);
    if (at < 0) at = this.pictures.push(relief) - 1;
    this.slots.set(slot, at + 1);
  }

  of(slot: number): number {
    return this.slots.get(slot) ?? 0;
  }
}

export function chance(x: number, y: number, z: number, seed: number): number {
  let h = Math.imul(x, 0x9e3779b1) ^ Math.imul(y, 0x85ebca77) ^ Math.imul(z, 0xc2b2ae3d) ^ Math.imul(seed, 0x27d4eb2f);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return Math.fround(Math.fround((h ^ (h >>> 15)) >>> 0) / Math.fround(0xffffffff));
}

const wrap = (at: number, size: number): number => ((at % size) + size) % size;

/** By direction (+x, -x, +y, -y, +z, -z), the axes along its faces. */
export const FACE_AXES: readonly (readonly [number, number])[] = [
  [1, 2],
  [1, 2],
  [2, 0],
  [2, 0],
  [0, 1],
  [0, 1],
];

/**
 * A grid in cubes half as wide with the relief of its materials cut from the sides that show. `first` is the address of
 * its first cube in the world, by which a middle repeats.
 */
export function carveRelief(grid: VoxelGrid, reliefs: Reliefs, first: Size3 = [0, 0, 0]): VoxelGrid {
  return carveReliefWithShapes(grid, reliefs, undefined, first).grid;
}

/**
 * Like {@link carveRelief}, but also subdivides sloped cells using `shapeHalf` matching `svc_mesh::relief`.
 * Cut cells receive no relief and keep their `open` flag 0 so adjacent whole cubes keep their sides intact.
 */
export function carveReliefWithShapes(
  grid: VoxelGrid,
  reliefs: Reliefs,
  shapes?: Uint8Array,
  first: Size3 = [0, 0, 0],
): { grid: VoxelGrid; shapes?: Uint8Array } {
  const [width, height, depth] = grid.size;
  const halves = new VoxelGrid([2 * width, 2 * height, 2 * depth]);
  const hasShapes = Boolean(shapes && shapes.some((s) => s !== 0));
  const halfShapes = hasShapes ? new Uint8Array(halves.cells.length) : undefined;
  for (let z = 0; z < depth; z += 1) {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const cellIdx = x + width * (y + height * z);
        const slot = grid.cells[cellIdx];
        if (!slot) continue;
        const shape = hasShapes ? shapes![cellIdx] : 0;
        if (!isCube(shape)) {
          for (let part = 0; part < 8; part += 1) {
            const sub = shapeHalf(shape, part);
            if (sub === null) continue;
            const hx = 2 * x + (part & 1);
            const hy = 2 * y + ((part >> 1) & 1);
            const hz = 2 * z + ((part >> 2) & 1);
            const hIdx = hx + 2 * width * (hy + 2 * height * hz);
            halves.cells[hIdx] = slot;
            if (sub !== 0) halfShapes![hIdx] = sub;
          }
          continue;
        }
        for (let part = 0; part < 8; part += 1) {
          const hx = 2 * x + (part & 1);
          const hy = 2 * y + ((part >> 1) & 1);
          const hz = 2 * z + ((part >> 2) & 1);
          halves.cells[hx + 2 * width * (hy + 2 * height * hz)] = slot;
        }
      }
    }
  }
  if (!reliefs.pictures.length) return { grid: halves, shapes: halfShapes };

  // The box with room about it, so that no step along a patch leaves it.
  const edges = grid.size.map((edge) => edge + 2 * REACH);
  const steps = [1, edges[0], edges[0] * edges[1]];
  const picture = new Uint8Array(edges[0] * edges[1] * edges[2]);
  const open = new Uint8Array(picture.length).fill(1);
  const index = (x: number, y: number, z: number) => x + REACH + edges[0] * (y + REACH + edges[1] * (z + REACH));
  for (let z = 0; z < depth; z += 1) {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const cellIdx = x + width * (y + height * z);
        const slot = grid.cells[cellIdx];
        if (!slot) continue;
        const shape = hasShapes ? shapes![cellIdx] : 0;
        const at = index(x, y, z);
        // Sloped cells get no relief cut, and remain solid (`open = 0`) so neighbours keep their sides whole.
        picture[at] = isCube(shape) ? reliefs.of(slot) : 0;
        open[at] = 0;
      }
    }
  }
  const outward = (side: number) => (side & 1 ? -steps[side >> 1] : steps[side >> 1]);

  /** How many cubes the patch goes on from a cube, as far as its picture's border reads. */
  function goesOn(at: number, step: number, out: number): number {
    const most = Math.ceil(reliefs.pictures[picture[at] - 1].border / 2);
    let by = 0;
    while (by < most && picture[at + step * (by + 1)] === picture[at] && open[at + step * (by + 1) + out]) by += 1;
    return by;
  }

  /** Whether the patch turns about a corner of the cube, as it does on both sides of a diagonal line of cubes. */
  function turns(at: number, side: number): boolean {
    const [u, v] = FACE_AXES[side].map((axis) => steps[axis]);
    const out = outward(side);
    const isPatch = (step: number) => picture[at + step] === picture[at] && Boolean(open[at + step + out]);
    for (const du of [-u, u]) {
      if (!isPatch(du)) continue;
      for (const dv of [-v, v]) if (isPatch(dv) && !isPatch(du + dv)) return true;
    }
    return false;
  }

  /** Which half cubes of a side its picture cuts, by `u + 2 * v` along the side. */
  function cutOf(cube: Size3, at: number, side: number): boolean[] {
    const relief = reliefs.pictures[picture[at] - 1];
    const [uAxis, vAxis] = FACE_AXES[side];
    const out = outward(side);
    // The picture stands upright on the sides.
    const [across, up] = uAxis === 1 ? [vAxis, uAxis] : [uAxis, vAxis];
    const along = (axis: number, length: number): [number, number] => {
      const lows = 2 * goesOn(at, -steps[axis], out);
      const highs = 2 * goesOn(at, steps[axis], out);
      const place = (half: number) => {
        const [low, high] = [lows + half, highs + 1 - half];
        if (low < relief.border && low <= high) return low;
        if (high < relief.border) return length - 1 - high;
        return relief.border + wrap(2 * (first[axis] + cube[axis]) + half, length - 2 * relief.border);
      };
      return [place(0), place(1)];
    };
    const columns = along(across, relief.width);
    const rows = along(up, relief.height);
    return [0, 1, 2, 3].map((part) => {
      const [u, v] = [part & 1, part >> 1];
      const [column, row] = uAxis === 1 ? [v, u] : [u, v];
      return relief.cut[columns[column] + relief.width * (relief.height - 1 - rows[row])] === 1;
    });
  }

  for (let z = 0; z < depth; z += 1) {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const at = index(x, y, z);
        if (!picture[at]) continue;
        const shows = [0, 1, 2, 3, 4, 5].map((side) => open[at + outward(side)] === 1);
        if (!shows.includes(true)) continue;
        const cube: Size3 = [x, y, z];
        const cuts = shows.map((shown, side) => {
          // A side whose other side shows too is left: it would be cut through.
          if (!shown || shows[side ^ 1]) return null;
          const cut = cutOf(cube, at, side);
          return cut.includes(true) && turns(at, side) ? [false, false, false, false] : cut;
        });
        const wear = reliefs.pictures[picture[at] - 1].wear;
        for (let part = 0; part < 8; part += 1) {
          const half = [part & 1, (part >> 1) & 1, part >> 2];
          let [seen, pictured, cut] = [0, 0, 0];
          for (let side = 0; side < 6; side += 1) {
            if (!shows[side] || (half[side >> 1] === 1) !== ((side & 1) === 0)) continue;
            seen += 1;
            const sideCut = cuts[side];
            if (!sideCut) continue;
            pictured += 1;
            const [u, v] = FACE_AXES[side];
            if (sideCut[half[u] + 2 * half[v]]) cut += 1;
          }
          // An edge stays where only one of its sides is cut.
          let gone = seen > 0 && cut === seen;
          if (!gone && seen === 2 && pictured === 2 && wear > 0) {
            const place = half.map((by, axis) => 2 * (first[axis] + cube[axis]) + by);
            const chip = place.map((edge) => Math.floor(edge / CHIP_LENGTH));
            gone =
              chance(chip[0], chip[1], chip[2], 7) < wear && chance(place[0], place[1], place[2], 11) < CHIPPED_IN_A_CHIP;
          }
          if (gone) halves.set(2 * x + half[0], 2 * y + half[1], 2 * z + half[2], 0);
        }
      }
    }
  }
  return { grid: halves, shapes: halfShapes };
}

/** Each cube as eight, for drawing a grid without relief beside one with. */
export function doubled(grid: VoxelGrid): VoxelGrid {
  return carveRelief(grid, new Reliefs());
}

/**
 * How far away the Engine draws relief: while a half cube is at least `pixels` pixels wide (default 2 px).
 * Examples at 60° vertical FOV:
 * - 6.25 cm cubes (3.125 cm half-cubes): ~14.6 m at 1080p, ~21.7 m at 1600p, ~29.2 m at 2160p.
 * - 3.75 cm cubes (1.875 cm half-cubes): ~8.8 m at 1080p, ~13.0 m at 1600p, ~17.5 m at 2160p.
 */
export function reliefReach(cubeMetres: number, screenHeight = 1080, fovDegrees = 60, pixels = 2): number {
  return ((cubeMetres / 2) * screenHeight) / (pixels * 2 * Math.tan((fovDegrees * Math.PI) / 360));
}

export interface ReliefDistanceStops {
  /** Exact SmallestCube = 2 px cutoff distance in metres. */
  reach: number;
  /** Close-up inspection stop in metres. */
  near: number;
  /** Mid-distance inspection stop in metres. */
  mid: number;
  /** Stop just inside `reach` where relief is still active. */
  justInside: number;
  /** Stop just past `reach` where whole-cube LOD takes over. */
  justPast: number;
}

/** Computes representative near, mid, just-inside-cutoff, and past-cutoff distances for a voxel scale and display height. */
export function reliefDistances(cubeMetres: number, screenHeight = 1080, fovDegrees = 60, pixels = 2): ReliefDistanceStops {
  const reach = reliefReach(cubeMetres, screenHeight, fovDegrees, pixels);
  if (reach < 1) {
    const justInside = Math.max(0.05, Math.floor(reach * 0.92 * 100) / 100);
    const justPast = Math.max(justInside + 0.05, Math.ceil(reach * 1.12 * 100) / 100);
    const near = Math.max(0.05, Math.round(reach * 0.35 * 100) / 100);
    const mid = Math.max(near + 0.02, Math.min(justInside - 0.02, Math.round(reach * 0.65 * 100) / 100));
    return { reach, near, mid, justInside, justPast };
  }
  const justInside = Math.max(0.5, Math.floor(reach * 0.955 * 10) / 10);
  const justPast = Math.max(justInside + 0.5, Math.ceil(reach * 1.095 * 10) / 10);
  const near = reach >= 5 ? 2 : Math.max(0.5, Math.round(reach * 0.25 * 10) / 10);
  const mid = Math.max(near + 0.5, Math.min(justInside - 0.5, Math.round(reach * 0.42 * 2) / 2));
  return { reach, near, mid, justInside, justPast };
}
