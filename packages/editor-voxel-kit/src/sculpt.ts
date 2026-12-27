/** What a stroke on a model changes: which cubes a tool reaches from the side it is laid on, and what becomes of them. */
import type { Size3, VoxelGrid } from './grid.js';
import { castRay, connected, flatPatch, indexOf, mirroredCubes, type CubeHit, type Ground, type ModelSymmetry } from './voxel-model.js';

export type SculptAction = 'add' | 'remove' | 'paint' | 'pick' | 'select';
export type SculptReach = 'cube' | 'box' | 'fill';

export interface SculptTool {
  action: SculptAction;
  reach: SculptReach;
  /** How many cubes out from the side, or into it. */
  depth: number;
  symmetry: ModelSymmetry;
}

/** What a line of sight meets: a cube, or the ground of the grid where cubes are added. */
export function pick(grid: VoxelGrid, { axis, at, side }: Ground, origin: Size3, direction: Size3, onGround: boolean): CubeHit | null {
  const hit = castRay(grid, origin, direction);
  const out = side & 1 ? -1 : 1;
  if (hit || !onGround || direction[axis] * out >= -1e-9) return hit;
  const far = (at - origin[axis]) / direction[axis];
  if (far <= 0) return null;
  const cube = origin.map((edge, one) => Math.floor(edge + direction[one] * far)) as Size3;
  cube[axis] = out > 0 ? at : at - 1; // the first cube that stands on it
  if (!grid.contains(...cube)) return null;
  cube[axis] -= out;
  return { cube, side };
}

/** The cube of the plane a side lies in that a line of sight meets, no farther out than the grid. */
export function alongSide(grid: VoxelGrid, { cube, side }: CubeHit, origin: Size3, direction: Size3): Size3 | null {
  const axis = side >> 1;
  if (Math.abs(direction[axis]) < 1e-9) return null;
  const far = (cube[axis] + (side & 1 ? 0 : 1) - origin[axis]) / direction[axis];
  if (far <= 0) return null;
  return cube.map((edge, at) => (at === axis ? edge : Math.min(grid.size[at] - 1, Math.max(0, Math.floor(origin[at] + direction[at] * far))))) as Size3;
}

/** The cubes a tool reaches. `path` is where a freehand stroke went, or the first and the last place of a box. */
export function reached(grid: VoxelGrid, tool: SculptTool, path: readonly CubeHit[]): Size3[] {
  if (!path.length || tool.action === 'select' || tool.action === 'pick') return [];
  const [first, last] = [path[0], path[path.length - 1]];
  if (tool.reach === 'fill' && tool.action === 'paint') return connected(grid, first.cube);
  const laid: CubeHit[] = [];
  if (tool.reach === 'cube') laid.push(...path);
  else if (tool.reach === 'fill') laid.push(...flatPatch(grid, first.cube, first.side).map((cube) => ({ cube, side: first.side })));
  else {
    const [low, high] = [0, 1, 2].map((axis) => [first.cube[axis], last.cube[axis]].sort((a, b) => a - b)).reduce<[number[], number[]]>(([a, b], [from, to]) => [[...a, from], [...b, to]], [[], []]);
    for (let z = low[2]; z <= high[2]; z += 1) for (let y = low[1]; y <= high[1]; y += 1) for (let x = low[0]; x <= high[0]; x += 1) laid.push({ cube: [x, y, z], side: first.side });
  }
  const out: Size3[] = [];
  for (const { cube, side } of laid) {
    const step = side & 1 ? -1 : 1;
    for (let deep = 0; deep < tool.depth; deep += 1) {
      const at: Size3 = [...cube];
      at[side >> 1] += tool.action === 'add' ? step * (deep + 1) : -step * deep;
      out.push(at);
    }
  }
  return out;
}

/** The grid after a stroke. Adding fills only what is free, and painting changes only what stands. */
export function sculpted(grid: VoxelGrid, cubes: readonly Size3[], action: SculptAction, slot: number, symmetry: ModelSymmetry): VoxelGrid {
  const out = grid.clone();
  for (const cube of cubes) {
    for (const at of mirroredCubes(cube, grid.size, symmetry)) {
      if (!grid.contains(...at)) continue;
      const cell = indexOf(grid, ...at);
      if (action === 'add' ? !grid.cells[cell] : grid.cells[cell]) out.cells[cell] = action === 'remove' ? 0 : slot;
    }
  }
  return out;
}

export function sameCells(one: VoxelGrid, other: VoxelGrid): boolean {
  return one.cells.length === other.cells.length && one.cells.every((slot, at) => slot === other.cells[at]);
}

// ---- layers ----

export type SliceAxis = 'up' | 'south' | 'east';

export const SLICE_AXES: { id: SliceAxis; label: string; axis: number; title: string }[] = [
  { id: 'up', label: 'From above', axis: 1, title: 'Layers from the floor up, with the north at the top' },
  { id: 'south', label: 'From the front', axis: 2, title: 'Slices from north to south, with the top at the top' },
  { id: 'east', label: 'From the side', axis: 0, title: 'Slices from west to east, with the south to the right' },
];

/** The part of a grid a slice shows, from one cube up to another that is not in it. */
export interface CubeRange {
  from: Size3;
  to: Size3;
}

/** The cube of a column and a row of a slice. */
export function sliceCube(range: CubeRange, axis: SliceAxis, level: number, column: number, row: number): Size3 {
  const { from, to } = range;
  if (axis === 'up') return [from[0] + column, level, from[2] + row];
  if (axis === 'south') return [from[0] + column, to[1] - 1 - row, level];
  return [level, to[1] - 1 - row, from[2] + column];
}

export function sliceSize({ from, to }: CubeRange, axis: SliceAxis): [number, number] {
  const size = to.map((edge, at) => edge - from[at]);
  return axis === 'up' ? [size[0], size[2]] : axis === 'south' ? [size[0], size[1]] : [size[2], size[1]];
}

/** The grid without what lies before a slice, so that one sees into it. */
export function cutAway(grid: VoxelGrid, axis: SliceAxis, level: number): VoxelGrid {
  const out = grid.clone();
  const at = SLICE_AXES.find((one) => one.id === axis)!.axis;
  const [width, height] = grid.size;
  for (let cell = 0; cell < out.cells.length; cell += 1) {
    const edge = at === 0 ? cell % width : at === 1 ? Math.floor(cell / width) % height : Math.floor(cell / (width * height));
    if (edge > level) out.cells[cell] = 0;
  }
  return out;
}
