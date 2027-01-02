/**
 * 45-degree voxel slopes, outer corners, and inner corners matching upstream `rusty-engine`
 * (`core-voxel/src/shape.rs`, `voxel-asset/src/cube_object/source.rs`, and `svc-mesh/src/binary.rs`).
 *
 * Axes match both `rusty-engine` and `VoxelGrid`: `[x, y, z] = [east, up, south]`.
 */
import type { VoxelGrid } from './grid.js';

/** A slope spec as written on a `voxel_model` legend entry: one rule or a first-match list. */
export type SlopeSpec = string | string[];

/** Shape id: 0 for a whole cube, 1..12 for slopes, 13..20 for outer corners, 21..28 for inner corners. */
export type VoxelShape = number;

export type SideCover =
  | { kind: 'whole' }
  | { kind: 'half'; corners: readonly [number, number, number] }
  | { kind: 'open' };

export const CUBE: VoxelShape = 0;
export const SLOPES_START = 1;
export const OUTER_START = 13;
export const INNER_START = 21;
export const SHAPE_END = 29;

export const FIRST_CUT_VARIANT = 2048;
export const LAST_CUT_VARIANT = 4095;
export const MOST_CUT_VARIANT = 63;
export const FIRST_PICTURED_VARIANT = 4096;

/** Side names mapped to `[dx, dy, dz]` in `[east, up, south]`. */
export const ALL_SLOPE_SIDES: readonly (readonly [string, readonly [number, number, number]])[] = [
  ['north', [0, 0, -1]],
  ['east', [1, 0, 0]],
  ['south', [0, 0, 1]],
  ['west', [-1, 0, 0]],
  ['top', [0, 1, 0]],
  ['under', [0, -1, 0]],
];

export const SLOPE_GROUPS: readonly { label: string; options: readonly { value: string; label: string }[] }[] = [
  {
    label: 'Auto by neighbours',
    options: [
      { value: 'top', label: 'top (auto)' },
      { value: 'under', label: 'under (auto)' },
      { value: 'sides', label: 'sides (auto)' },
      { value: 'north', label: 'north (auto)' },
      { value: 'east', label: 'east (auto)' },
      { value: 'south', label: 'south (auto)' },
      { value: 'west', label: 'west (auto)' },
    ],
  },
  {
    label: 'Slope (45°)',
    options: [
      { value: 'top north', label: 'top north' },
      { value: 'top east', label: 'top east' },
      { value: 'top south', label: 'top south' },
      { value: 'top west', label: 'top west' },
      { value: 'under north', label: 'under north' },
      { value: 'under east', label: 'under east' },
      { value: 'under south', label: 'under south' },
      { value: 'under west', label: 'under west' },
      { value: 'north east', label: 'north east' },
      { value: 'north west', label: 'north west' },
      { value: 'south east', label: 'south east' },
      { value: 'south west', label: 'south west' },
    ],
  },
  {
    label: 'Outer corner',
    options: [
      { value: 'top north east', label: 'top north east' },
      { value: 'top north west', label: 'top north west' },
      { value: 'top south east', label: 'top south east' },
      { value: 'top south west', label: 'top south west' },
      { value: 'under north east', label: 'under north east' },
      { value: 'under north west', label: 'under north west' },
      { value: 'under south east', label: 'under south east' },
      { value: 'under south west', label: 'under south west' },
    ],
  },
  {
    label: 'Inner corner',
    options: [
      { value: 'inner top north east', label: 'inner top north east' },
      { value: 'inner top north west', label: 'inner top north west' },
      { value: 'inner top south east', label: 'inner top south east' },
      { value: 'inner top south west', label: 'inner top south west' },
      { value: 'inner under north east', label: 'inner under north east' },
      { value: 'inner under north west', label: 'inner under north west' },
      { value: 'inner under south east', label: 'inner under south east' },
      { value: 'inner under south west', label: 'inner under south west' },
    ],
  },
];

/** Returns all 28 non-cube shape IDs (1..28). */
export function allShapes(): VoxelShape[] {
  return Array.from({ length: SHAPE_END - SLOPES_START }, (_, i) => SLOPES_START + i);
}

/** Whether `shape` is a whole cube (0 or out of range). */
export function isCube(shape: VoxelShape): boolean {
  return shape === 0 || shape >= SHAPE_END;
}

/** Whether `shape` is an inner corner (21..28). */
export function isInner(shape: VoxelShape): boolean {
  return shape >= INNER_START && shape < SHAPE_END;
}

/**
 * The slope or outer corner looking along `faces` (`[fx, fy, fz]`, each -1, 0, or 1),
 * or inner corner when `inner` is true. Returns `null` for invalid axis counts.
 */
export function shapeToward(faces: readonly [number, number, number], inner = false): VoxelShape | null {
  const sign = (axis: number) => (faces[axis % 3] > 0 ? 1 : 0);
  const level = (faces[0] === 0 ? 1 : 0) + (faces[1] === 0 ? 1 : 0) + (faces[2] === 0 ? 1 : 0);
  if (level === 0) {
    const corner = sign(0) | (sign(1) << 1) | (sign(2) << 2);
    return (inner ? INNER_START : OUTER_START) + corner;
  }
  if (level === 1 && !inner) {
    const along = faces[0] === 0 ? 0 : faces[1] === 0 ? 1 : 2;
    return SLOPES_START + 4 * along + (sign(along + 1) | (sign(along + 2) << 1));
  }
  return null;
}

/** Where the cut looks by axis `[x, y, z]`; `[0, 0, 0]` for a cube. */
export function shapeFaces(shape: VoxelShape): [number, number, number] {
  const step = (bits: number, at: number) => (((bits >> at) & 1) !== 0 ? 1 : -1);
  if (shape >= SLOPES_START && shape < OUTER_START) {
    const offset = shape - SLOPES_START;
    const along = Math.floor(offset / 4);
    const bits = offset % 4;
    const faces: [number, number, number] = [0, 0, 0];
    faces[(along + 1) % 3] = step(bits, 0);
    faces[(along + 2) % 3] = step(bits, 1);
    return faces;
  }
  if (shape >= OUTER_START && shape < SHAPE_END) {
    const bits = (shape - OUTER_START) % 8;
    return [step(bits, 0), step(bits, 1), step(bits, 2)];
  }
  return [0, 0, 0];
}

/** Human-readable canonical name for a shape (e.g. `"top south"`, `"inner top south east"`, `"cube"`). */
export function shapeName(shape: VoxelShape): string {
  if (isCube(shape)) return 'cube';
  const [fx, fy, fz] = shapeFaces(shape);
  const words: string[] = [];
  if (isInner(shape)) words.push('inner');
  if (fy > 0) words.push('top');
  else if (fy < 0) words.push('under');
  if (fz < 0) words.push('north');
  else if (fz > 0) words.push('south');
  if (fx > 0) words.push('east');
  else if (fx < 0) words.push('west');
  return words.join(' ');
}

/** Along how many of the shape's active axes `corner` (bits x=0, y=1, z=2) lies on the cut side. */
export function shapeOutward(shape: VoxelShape, corner: number): number {
  const faces = shapeFaces(shape);
  let count = 0;
  for (let axis = 0; axis < 3; axis += 1) {
    if (faces[axis] !== 0 && (faces[axis] > 0) === (((corner >> axis) & 1) !== 0)) count += 1;
  }
  return count;
}

/** The outward step count at which the cut plane passes (1 for slopes/outer corners, 2 for inner corners). */
export function shapeCutAt(shape: VoxelShape): number {
  return 1 + (isInner(shape) ? 1 : 0);
}

/** How much of a cell's side across `axis` (at `far` end or near end) a shape covers. */
export function shapeSide(shape: VoxelShape, axis: number, far: boolean): SideCover {
  if (isCube(shape)) return { kind: 'whole' };
  const cut = shapeCutAt(shape);
  const left: number[] = [];
  for (let corner = 0; corner < 8; corner += 1) {
    if ((((corner >> axis) & 1) !== 0) !== far) continue;
    if (shapeOutward(shape, corner) <= cut) left.push(corner);
  }
  if (left.length === 4) return { kind: 'whole' };
  if (left.length === 3) return { kind: 'half', corners: [left[0], left[1], left[2]] };
  return { kind: 'open' };
}

/** The corners of the cut plane: 4 corners for a slope, 3 for an outer/inner corner. */
export function shapeCutCorners(shape: VoxelShape): number[] {
  if (isCube(shape)) return [];
  const cut = shapeCutAt(shape);
  const corners: number[] = [];
  for (let corner = 0; corner < 8; corner += 1) {
    if (shapeOutward(shape, corner) === cut) corners.push(corner);
  }
  return corners;
}

/**
 * The shape in one of the 8 half-wide subcells (`part` bits x=0, y=1, z=2).
 * Returns `null` where that octant is completely cut away.
 */
export function shapeHalf(shape: VoxelShape, part: number): VoxelShape | null {
  if (isCube(shape)) return shape;
  const faces = shapeFaces(shape);
  const isSlope = faces[0] === 0 || faces[1] === 0 || faces[2] === 0;
  const inner = isInner(shape);
  const out = shapeOutward(shape, part);
  if ((isSlope && out === 0) || (!isSlope && inner && (out === 0 || out === 1))) return CUBE;
  if (isSlope && out === 1) return shape;
  if ((!isSlope && !inner && out === 0) || (!isSlope && inner && out === 2)) return shapeToward(faces, true);
  if ((!isSlope && !inner && out === 1) || (!isSlope && inner && out === 3)) return shapeToward(faces, false);
  return null;
}

/** Precomputed per-shape side coverage and cut corners (indexed by shape id 0..28). */
const SIDE_TABLE: readonly (readonly SideCover[])[] = Array.from({ length: SHAPE_END }, (_, shape) =>
  [0, 1, 2, 3, 4, 5].map((side) => shapeSide(shape, side >> 1, (side & 1) === 0)),
);

/** Lookup cached side cover for `side` in `FACE_AXES` order (`+x, -x, +y, -y, +z, -z`). */
export function cachedSideCover(shape: VoxelShape, side: number): SideCover {
  return SIDE_TABLE[shape]?.[side] ?? { kind: 'whole' };
}

/**
 * Parses one slope phrase matching `source.rs::shapes_named`.
 * Returns `{ shapes, exact }`, or `null` when invalid.
 */
export function shapesNamed(words: string): { shapes: VoxelShape[]; exact: boolean } | null {
  const ofCorners = (faces: readonly [number, number, number]): VoxelShape[] => {
    const out: VoxelShape[] = [];
    const outer = shapeToward(faces, false);
    const inner = shapeToward(faces, true);
    if (outer !== null) out.push(outer);
    if (inner !== null) out.push(inner);
    return out;
  };
  const steps = [-1, 1] as const;
  if (words === 'sides') {
    const shapes: VoxelShape[] = [];
    for (const x of steps) for (const z of steps) shapes.push(...ofCorners([x, 0, z]));
    return { shapes, exact: false };
  }
  const inner = words.startsWith('inner ');
  const sidesText = inner ? words.slice(6) : words;
  const parts = sidesText.trim() ? sidesText.trim().split(/\s+/) : [];
  if (parts.length === 0) return null;
  const faces: [number, number, number] = [0, 0, 0];
  for (const side of parts) {
    const entry = ALL_SLOPE_SIDES.find(([name]) => name === side);
    if (!entry) return null;
    const step = entry[1];
    const axis = step[0] !== 0 ? 0 : step[1] !== 0 ? 1 : 2;
    if (faces[axis] !== 0) return null;
    faces[axis] = step[axis];
  }
  const nonzero = (faces[0] !== 0 ? 1 : 0) + (faces[1] !== 0 ? 1 : 0) + (faces[2] !== 0 ? 1 : 0);
  if (nonzero > 1) {
    const shape = shapeToward(faces, inner);
    return shape === null ? null : { shapes: [shape], exact: true };
  }
  if (inner || nonzero === 0) return null;
  const axis = faces[0] !== 0 ? 0 : faces[1] !== 0 ? 1 : 2;
  const withUV = (u: number, v: number): [number, number, number] => {
    const next: [number, number, number] = [faces[0], faces[1], faces[2]];
    next[(axis + 1) % 3] = u;
    next[(axis + 2) % 3] = v;
    return next;
  };
  const shapes: VoxelShape[] = [];
  for (const u of steps) for (const v of steps) shapes.push(...ofCorners(withUV(u, v)));
  for (const [u, v] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) shapes.push(...ofCorners(withUV(u, v)));
  return { shapes, exact: false };
}

/**
 * Parses a `SlopeSpec` (`string | string[]`) into its candidate shapes and whether it applies unconditionally.
 * Returns `null` if invalid or empty.
 */
export function parseSlopeSpec(spec: SlopeSpec): { shapes: VoxelShape[]; exact: boolean } | null {
  const words = typeof spec === 'string' ? [spec] : Array.isArray(spec) ? spec : null;
  if (!words || words.length === 0) return null;
  const shapes: VoxelShape[] = [];
  let exact = words.length === 1;
  for (const phrase of words) {
    if (typeof phrase !== 'string') return null;
    const parsed = shapesNamed(phrase);
    if (!parsed) return null;
    shapes.push(...parsed.shapes);
    exact = exact && parsed.exact;
  }
  return { shapes, exact };
}

/** Normalizes a comma-separated slope input string. Blank -> `undefined`, invalid -> `null`. */
export function canonicalSlopeInput(text: string): SlopeSpec | undefined | null {
  const parts = text
    .split(',')
    .map((one) => one.trim().replace(/\s+/g, ' '))
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  const spec: SlopeSpec = parts.length === 1 ? parts[0] : parts;
  return parseSlopeSpec(spec) ? spec : null;
}

/** Exact port of `source.rs::Packing::is_edge`: whether a cell ends where `shape` looks and continues behind it. */
export function isEdge(grid: VoxelGrid, x: number, y: number, z: number, shape: VoxelShape): boolean {
  const faces = shapeFaces(shape);
  const stands = (dx: number, dy: number, dz: number) => grid.get(x + dx, y + dy, z + dz) > 0;
  if (isInner(shape)) {
    return !stands(0, faces[1], 0) && stands(faces[0], 0, 0) && stands(0, 0, faces[2]) && !stands(faces[0], 0, faces[2]);
  }
  for (let axis = 0; axis < 3; axis += 1) {
    const f = faces[axis];
    if (f === 0) continue;
    const dOut: [number, number, number] = [0, 0, 0];
    dOut[axis] = f;
    if (stands(dOut[0], dOut[1], dOut[2])) return false;
    if (axis !== 1 && stands(-dOut[0], -dOut[1], -dOut[2])) continue;
    if (axis !== 1) return false;
  }
  return true;
}

/**
 * Resolves the shape of every cell in a body from its marks' `slope` rules.
 * Returns `undefined` when no cell resolves to a non-cube shape.
 */
export function resolveSlopes(body: { grid: VoxelGrid; marks: readonly { slope?: SlopeSpec }[] }): Uint8Array | undefined {
  const parsed = body.marks.map((mark) => (mark.slope !== undefined ? parseSlopeSpec(mark.slope) : null));
  if (!parsed.some(Boolean)) return undefined;
  const { size, cells } = body.grid;
  const [width, height, depth] = size;
  let out: Uint8Array | undefined;
  let at = 0;
  for (let z = 0; z < depth; z += 1) {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1, at += 1) {
        const slot = cells[at];
        if (!slot) continue;
        const rule = parsed[slot - 1];
        if (!rule) continue;
        let shape: VoxelShape | undefined;
        if (rule.exact) {
          shape = rule.shapes[0];
        } else {
          for (const candidate of rule.shapes) {
            if (isEdge(body.grid, x, y, z, candidate)) {
              shape = candidate;
              break;
            }
          }
        }
        if (shape && !isCube(shape)) {
          out ??= new Uint8Array(cells.length);
          out[at] = shape;
        }
      }
    }
  }
  return out;
}

// ---- winding, closure, AO & projection helpers for mesher.ts and bake.ts ----

/** Whether 3 cell corners `[a, b, c]` (bit 0=x, 1=y, 2=z) are wound to face `out`. */
export function facesOut(corners: readonly [number, number, number], out: readonly [number, number, number]): boolean {
  const at = (corner: number, axis: number) => (corner >> axis) & 1;
  const [a, b, c] = corners;
  let along = 0;
  for (let axis = 0; axis < 3; axis += 1) {
    const u = (axis + 1) % 3;
    const v = (axis + 2) % 3;
    const across = (at(b, u) - at(a, u)) * (at(c, v) - at(a, v)) - (at(b, v) - at(a, v)) * (at(c, u) - at(a, u));
    along += across * out[axis];
  }
  return along > 0;
}

/** Returns `[a, b, c]` wound to face `out`. */
export function wound(corners: readonly [number, number, number], out: readonly [number, number, number]): [number, number, number] {
  return facesOut(corners, out) ? [corners[0], corners[1], corners[2]] : [corners[0], corners[2], corners[1]];
}

/** Mirrors a triangle's corners across `axis` (to match the neighbor cell's local corner numbering). */
export function acrossCorners(corners: readonly [number, number, number], axis: number): [number, number, number] {
  const bit = 1 << axis;
  return [corners[0] ^ bit, corners[1] ^ bit, corners[2] ^ bit];
}

/** Order-independent equality of two 3-corner side halves. */
export function sameHalf(a: readonly [number, number, number], b: readonly [number, number, number]): boolean {
  const bit = (c: readonly [number, number, number]) => (1 << c[0]) | (1 << c[1]) | (1 << c[2]);
  return bit(a) === bit(b);
}

/** The 3 corners of the complementary half of a cell's side across `axis`. */
export function restOfSide(half: readonly [number, number, number], axis: number): [number, number, number] {
  const side = half[0] & (1 << axis);
  const u = 1 << ((axis + 1) % 3);
  const v = 1 << ((axis + 2) % 3);
  let missing = side;
  for (const c of [side, side | u, side | v, side | u | v]) {
    if (c !== half[0] && c !== half[1] && c !== half[2]) {
      missing = c;
      break;
    }
  }
  return [missing, missing ^ u, missing ^ v];
}

/**
 * The 4 cell corners `[a, b, c, d]` of a slope's cut quad, matching `svc-mesh/src/binary.rs`:
 * `a` and `b` lie along the running axis `along`, `c` and `d` sit across the slope from `b` and `a`.
 */
export function slopeQuadCorners(shape: VoxelShape): { corners: [number, number, number, number]; along: number } {
  const faces = shapeFaces(shape);
  const out = faces;
  const along = faces[0] === 0 ? 0 : faces[1] === 0 ? 1 : 2;
  const far = 1 << along;
  const cut = shapeCutCorners(shape);
  const near = cut.filter((corner) => (corner & far) === 0);
  let slope: [number, number, number] = [near[0], near[0] | far, near[1] | far];
  if (!facesOut(slope, out)) slope = [near[1], near[1] | far, near[0] | far];
  return { corners: [slope[0], slope[1], slope[2], slope[2] & ~far], along };
}

/** Outward unit normal of a face given its first 3 cell corners (bit 0=x, 1=y, 2=z). */
export function cutNormal(corners: readonly [number, number, number]): [number, number, number] {
  const at = (corner: number, axis: number) => (corner >> axis) & 1;
  const [a, b, c] = corners;
  const ab: [number, number, number] = [at(b, 0) - at(a, 0), at(b, 1) - at(a, 1), at(b, 2) - at(a, 2)];
  const bc: [number, number, number] = [at(c, 0) - at(b, 0), at(c, 1) - at(b, 1), at(c, 2) - at(b, 2)];
  const nx = ab[1] * bc[2] - ab[2] * bc[1];
  const ny = ab[2] * bc[0] - ab[0] * bc[2];
  const nz = ab[0] * bc[1] - ab[1] * bc[0];
  const len = Math.hypot(nx, ny, nz) || 1;
  return [nx / len, ny / len, nz / len];
}

/** Dominant projection axis for a cut face's UVs: 1 (above/below) when tilted vertically, else 0 (side). */
export function cutProjectionAxis(shape: VoxelShape): number {
  return shapeFaces(shape)[1] !== 0 ? 1 : 0;
}

/**
 * How open a corner of cell `(x, y, z)` is toward `out`, matching `svc-mesh/src/binary.rs::cut_level`:
 * counts how many of the cells around that corner on the `out` side are empty (0..3).
 */
export function cutLevel(
  grid: VoxelGrid,
  x: number,
  y: number,
  z: number,
  corner: number,
  out: readonly [number, number, number],
): number {
  const to = (bit: number, axis: number) => ((bit >> axis) & 1) * 2 - 1;
  const base = [x, y, z];
  let closed = 0;
  for (let cell = 0; cell < 8; cell += 1) {
    const before = out[0] * to(cell, 0) + out[1] * to(cell, 1) + out[2] * to(cell, 2);
    if (before <= 0) continue;
    const px = base[0] + (to(corner, 0) + to(cell, 0)) / 2;
    const py = base[1] + (to(corner, 1) + to(cell, 1)) / 2;
    const pz = base[2] + (to(corner, 2) + to(cell, 2)) / 2;
    if (grid.get(px, py, pz) > 0) closed += 1;
  }
  return 3 - Math.min(3, closed);
}
