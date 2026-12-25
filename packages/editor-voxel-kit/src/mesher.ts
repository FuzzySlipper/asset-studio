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
 * `origin` in cells. Pictures start at the corner of the grid, or at `origin` with `centred`.
 */
export function meshFaces(grid: VoxelGrid, cellMetres: number, tileScale: number, origin: readonly [number, number, number], centred = false): FaceMesh {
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
    for (let i = 0; i < faces.length; i += 4, face += 1) writeFace(mesh, face, grid, faces, i, cellMetres, tileScale, origin, centred);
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
  centred: boolean,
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
    const [x, y, z] = centred ? point.map((edge, k) => edge - origin[k]) : point;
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
