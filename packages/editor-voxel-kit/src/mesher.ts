/** The faces of a grid that show, by material, with the light its neighbours leave each corner. */
import { FACE_AXES } from './relief.js';
import type { VoxelGrid } from './grid.js';

export interface FaceMesh {
  positions: Float32Array;
  normals: Float32Array;
  /** Where a corner is on its pictures, in whole cubes. */
  tiles: Float32Array;
  /** 0 in a closed corner to 1 in the open. */
  light: Float32Array;
  indices: Uint32Array;
  /** The faces of each slot: where its indices start, and how many. */
  groups: { slot: number; start: number; count: number }[];
}

/** How bright a corner is with three cubes about it, as the Engine bakes it. */
const CLOSED = 0.4;

/**
 * Meshes a grid whose cells are `cellMetres` wide and `tileScale` of a cube on the pictures (half cubes: 0.5), about
 * `origin` in cells. Pictures start at the corner of the grid, or at `tilesFrom`.
 */
export function meshFaces(grid: VoxelGrid, cellMetres: number, tileScale: number, origin: readonly [number, number, number], tilesFrom: readonly [number, number, number] = [0, 0, 0]): FaceMesh {
  const [width, height, depth] = grid.size;
  const bySlot = new Map<number, number[]>();
  for (let z = 0; z < depth; z += 1) {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const slot = grid.cells[x + width * (y + height * z)];
        if (!slot) continue;
        for (let side = 0; side < 6; side += 1) {
          const step = side & 1 ? -1 : 1;
          const beside = [x, y, z];
          beside[side >> 1] += step;
          if (grid.get(beside[0], beside[1], beside[2])) continue;
          let faces = bySlot.get(slot);
          if (!faces) bySlot.set(slot, (faces = []));
          faces.push(x, y, z, side);
        }
      }
    }
  }
  const count = [...bySlot.values()].reduce((sum, faces) => sum + faces.length / 4, 0);
  const mesh: FaceMesh = {
    positions: new Float32Array(count * 12),
    normals: new Float32Array(count * 12),
    tiles: new Float32Array(count * 8),
    light: new Float32Array(count * 4),
    indices: new Uint32Array(count * 6),
    groups: [],
  };
  let face = 0;
  for (const slot of [...bySlot.keys()].sort((a, b) => a - b)) {
    const faces = bySlot.get(slot)!;
    mesh.groups.push({ slot, start: face * 6, count: (faces.length / 4) * 6 });
    for (let i = 0; i < faces.length; i += 4, face += 1) writeFace(mesh, face, grid, faces, i, cellMetres, tileScale, origin, tilesFrom);
  }
  return mesh;
}

function writeFace(
  mesh: FaceMesh,
  face: number,
  grid: VoxelGrid,
  faces: number[],
  i: number,
  cellMetres: number,
  tileScale: number,
  origin: readonly [number, number, number],
  tilesFrom: readonly [number, number, number],
): void {
  const side = faces[i + 3];
  const axis = side >> 1;
  const positive = (side & 1) === 0;
  const [uAxis, vAxis] = FACE_AXES[side];
  const cell = [faces[i], faces[i + 1], faces[i + 2]];
  const open = cell.slice();
  open[axis] += positive ? 1 : -1;
  const solid = (du: number, dv: number) => {
    const at = open.slice();
    at[uAxis] += du;
    at[vAxis] += dv;
    return grid.get(at[0], at[1], at[2]) ? 1 : 0;
  };
  const corners = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  const light: number[] = [];
  corners.forEach(([u, v], corner) => {
    const point = cell.slice();
    point[axis] += positive ? 1 : 0;
    point[uAxis] += u;
    point[vAxis] += v;
    const vertex = face * 4 + corner;
    for (let k = 0; k < 3; k += 1) mesh.positions[vertex * 3 + k] = (point[k] - origin[k]) * cellMetres;
    mesh.normals[vertex * 3 + axis] = positive ? 1 : -1;
    // Pictures stand upright on the sides, and lie with the north up on floors and ceilings.
    const [x, y, z] = point.map((edge, k) => edge - tilesFrom[k]);
    const [across, up] = axis === 0 ? [z, y] : axis === 1 ? [x, -z] : [x, y];
    mesh.tiles[vertex * 2] = across * tileScale;
    mesh.tiles[vertex * 2 + 1] = up * tileScale;
    const [besideU, besideV] = [solid(u ? 1 : -1, 0), solid(0, v ? 1 : -1)];
    const level = besideU && besideV ? 0 : 3 - besideU - besideV - solid(u ? 1 : -1, v ? 1 : -1);
    light[corner] = CLOSED + ((1 - CLOSED) * level) / 3;
    mesh.light[vertex] = light[corner];
  });
  // In-plane axes turn to the right about the outward one on a positive side, and to the left on a negative.
  const winding = positive ? [0, 1, 2, 3] : [0, 3, 2, 1];
  // Split between the brighter pair of corners, so shade does not crease across a flat face.
  const from = light[0] + light[2] >= light[1] + light[3] ? 0 : 1;
  const [a, b, c, d] = [0, 1, 2, 3].map((step) => face * 4 + winding[(from + step) % 4]);
  mesh.indices.set([a, b, c, a, c, d], face * 6);
}

/** The light that the cubes about the open cell before a face leave a corner, from 0 closed to 3 open. */
const LEVELS = [0, 1, 2, 3].map((level) => CLOSED + ((1 - CLOSED) * level) / 3);

/**
 * The same faces as {@link meshFaces}, with flat ones of one surface and one light drawn as few large ones. For what is as
 * large as rooms: a hundred thousand faces in place of a million.
 */
export function meshRooms(grid: VoxelGrid, cellMetres: number, tileScale: number, origin: readonly [number, number, number]): FaceMesh {
  const { size, cells } = grid;
  const steps = [1, size[0], size[0] * size[1]];
  const bySlot = new Map<number, number[]>();
  // For each face: its first cell, the side, how far it goes along u and v, and the levels of its corners.
  const FIELDS = 5;
  for (let side = 0; side < 6; side += 1) {
    const axis = side >> 1;
    const positive = (side & 1) === 0;
    const [uAxis, vAxis] = FACE_AXES[side];
    const [wide, high, deep] = [size[uAxis], size[vAxis], size[axis]];
    const [du, dv, out] = [steps[uAxis], steps[vAxis], positive ? steps[axis] : -steps[axis]];
    const last = positive ? deep - 1 : 0;
    // The cells that show on this side, layer by layer.
    const [starts, shown] = [new Uint32Array(deep + 1), showing(cells, size, axis, last, out)];
    const layerOf = axis === 0 ? (at: number) => at % size[0] : axis === 1 ? (at: number) => Math.floor(at / size[0]) % size[1] : (at: number) => Math.floor(at / steps[2]);
    const layers = new Uint16Array(shown.length);
    for (let i = 0; i < shown.length; i += 1) starts[(layers[i] = layerOf(shown[i])) + 1] += 1;
    for (let n = 0; n < deep; n += 1) starts[n + 1] += starts[n];
    const order = new Uint32Array(shown.length);
    const next = starts.slice();
    for (let i = 0; i < shown.length; i += 1) order[next[layers[i]]++] = shown[i];

    const mask = new Int32Array(wide * high);
    for (let n = 0; n < deep; n += 1) {
      const base = n * steps[axis];
      const places = order.subarray(starts[n], starts[n + 1]);
      const placeOf = (at: number): [number, number] => {
        const [x, y, z] = [at % size[0], Math.floor(at / size[0]) % size[1], Math.floor(at / steps[2])];
        return axis === 0 ? [y, z] : axis === 1 ? [z, x] : [x, y];
      };
      for (const at of places) {
        const [u, v] = placeOf(at);
        let levels = 0xff;
        if (n !== last) {
          const front = at + out;
          const [w, e, s, t] = [u > 0, u < wide - 1, v > 0, v < high - 1];
          const west = w && cells[front - du] ? 1 : 0;
          const east = e && cells[front + du] ? 1 : 0;
          const south = s && cells[front - dv] ? 1 : 0;
          const north = t && cells[front + dv] ? 1 : 0;
          levels =
            level(west, south, w && s ? cells[front - du - dv] : 0) |
            (level(east, south, e && s ? cells[front + du - dv] : 0) << 2) |
            (level(east, north, e && t ? cells[front + du + dv] : 0) << 4) |
            (level(west, north, w && t ? cells[front - du + dv] : 0) << 6);
        }
        mask[u + wide * v] = (cells[at] << 8) | levels;
      }
      for (const at of places) {
        const [u, v] = placeOf(at);
        const key = mask[u + wide * v];
        if (!key) continue;
        const levels = key & 0xff;
        let [across, up] = [1, 1];
        // Only what is lit alike in all corners can be drawn as one.
        if (levels === (levels & 3) * 0x55) {
          while (u + across < wide && mask[u + across + wide * v] === key) across += 1;
          grow: for (; v + up < high; up += 1) {
            for (let k = 0; k < across; k += 1) if (mask[u + k + wide * (v + up)] !== key) break grow;
          }
        }
        for (let j = 0; j < up; j += 1) mask.fill(0, u + wide * (v + j), u + across + wide * (v + j));
        let faces = bySlot.get(key >> 8);
        if (!faces) bySlot.set(key >> 8, (faces = []));
        faces.push(u * du + v * dv + base, side, across, up, levels);
      }
    }
  }
  const count = [...bySlot.values()].reduce((sum, faces) => sum + faces.length / FIELDS, 0);
  const mesh: FaceMesh = {
    positions: new Float32Array(count * 12), normals: new Float32Array(count * 12), tiles: new Float32Array(count * 8),
    light: new Float32Array(count * 4), indices: new Uint32Array(count * 6), groups: [],
  };
  let face = 0;
  for (const slot of [...bySlot.keys()].sort((a, b) => a - b)) {
    const faces = bySlot.get(slot)!;
    mesh.groups.push({ slot, start: face * 6, count: (faces.length / FIELDS) * 6 });
    for (let i = 0; i < faces.length; i += FIELDS, face += 1) {
      const [at, side, across, up, levels] = [faces[i], faces[i + 1], faces[i + 2], faces[i + 3], faces[i + 4]];
      const axis = side >> 1;
      const positive = (side & 1) === 0;
      const [uAxis, vAxis] = FACE_AXES[side];
      const cell = [at % size[0], Math.floor(at / size[0]) % size[1], Math.floor(at / steps[2])];
      for (let corner = 0; corner < 4; corner += 1) {
        const vertex = face * 4 + corner;
        const point = [cell[0], cell[1], cell[2]];
        if (positive) point[axis] += 1;
        if (corner === 1 || corner === 2) point[uAxis] += across;
        if (corner > 1) point[vAxis] += up;
        for (let k = 0; k < 3; k += 1) mesh.positions[vertex * 3 + k] = (point[k] - origin[k]) * cellMetres;
        mesh.normals[vertex * 3 + axis] = positive ? 1 : -1;
        mesh.tiles[vertex * 2] = (axis === 0 ? point[2] : point[0]) * tileScale;
        mesh.tiles[vertex * 2 + 1] = (axis === 1 ? -point[2] : point[1]) * tileScale;
        mesh.light[vertex] = LEVELS[(levels >> (corner * 2)) & 3];
      }
      const lit = (corner: number) => mesh.light[face * 4 + corner];
      const from = lit(0) + lit(2) >= lit(1) + lit(3) ? 0 : 1;
      const [a, b, c, d] = [0, 1, 2, 3].map((step) => face * 4 + (positive ? [0, 1, 2, 3] : [0, 3, 2, 1])[(from + step) % 4]);
      mesh.indices.set([a, b, c, a, c, d], face * 6);
    }
  }
  return mesh;
}

/** How open a corner is between two cells beside it and the one between those. */
function level(a: number, b: number, corner: number): number {
  return a && b ? 0 : 3 - a - b - (corner ? 1 : 0);
}

/** The solid cells with nothing before them on a side, in the order of the grid. */
function showing(cells: ArrayLike<number>, size: readonly number[], axis: number, last: number, out: number): Uint32Array {
  let found = new Uint32Array(1 << 16);
  let count = 0;
  const [width, height, depth] = size;
  let at = 0;
  for (let z = 0; z < depth; z += 1) {
    for (let y = 0; y < height; y += 1) {
      const edge = (axis === 1 && y === last) || (axis === 2 && z === last);
      for (let x = 0; x < width; x += 1, at += 1) {
        if (!cells[at] || !(edge || (axis === 0 && x === last) || !cells[at + out])) continue;
        if (count === found.length) {
          const more = new Uint32Array(count * 2);
          more.set(found);
          found = more;
        }
        found[count++] = at;
      }
    }
  }
  return found.subarray(0, count);
}
