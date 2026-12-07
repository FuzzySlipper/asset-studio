import {
  BufferGeometry,
  Color,
  Float32BufferAttribute,
  Uint16BufferAttribute,
  Vector3,
} from 'three';
import type { BoneId } from '../rig/bones';

export interface WeightEntry {
  bone: BoneId;
  weight: number;
}

export type WeightFn = (x: number, y: number, z: number, ring: number, angle: number) => WeightEntry[];

const TAU = Math.PI * 2;
export const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));
export const mix = (a: number, b: number, t: number): number => a + (b - a) * t;
export const smoothstep = (edge0: number, edge1: number, x: number): number => {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
};
/** Uniform Catmull–Rom interpolation from b to c with neighboring samples a and d. */
export const catmullRom = (a: number, b: number, c: number, d: number, t: number): number =>
  b + 0.5 * t * ((c - a) + t * (2 * a - 5 * b + 4 * c - d + t * (3 * b - a - 3 * c + d)));
export const gaussian = (x: number, width: number): number => Math.exp(-(x * x) / (2 * width * width));

/** Deterministic 0..1 hash, used for surface tint and micro-variation. */
export function hash01(x: number, y: number, z: number, seed = 0): number {
  let h = Math.imul(x * 374761393 + y * 668265263 + z * 2147483647 + seed * 971, 1274126177);
  h = (h ^ (h >>> 13)) * 1274126177;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export function normalizeWeights(entries: WeightEntry[], max = 4): WeightEntry[] {
  const merged = new Map<BoneId, number>();
  for (const entry of entries) {
    if (!Number.isFinite(entry.weight) || entry.weight <= 0) continue;
    merged.set(entry.bone, (merged.get(entry.bone) ?? 0) + entry.weight);
  }
  const sorted = [...merged.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([bone, weight]) => ({ bone, weight }));
  const total = sorted.reduce((sum, entry) => sum + entry.weight, 0);
  if (total <= 0) return [];
  return sorted.map((entry) => ({ bone: entry.bone, weight: entry.weight / total }));
}

export function blendWeights(a: BoneId, b: BoneId, t: number): WeightEntry[] {
  const k = clamp01(t);
  return k <= 0
    ? [{ bone: a, weight: 1 }]
    : k >= 1
      ? [{ bone: b, weight: 1 }]
      : [{ bone: a, weight: 1 - k }, { bone: b, weight: k }];
}

export interface SkinSection { t: number; ring: number[] }

/**
 * Small vertex accumulator shared by every part builder. It keeps positions,
 * UVs, a multiplicative tint, and four-bone skin data in one place.
 */
export class MeshBuilder {
  shadingNormals?: number[];
  thumbSections?: SkinSection[];
  fistOffsets?: number[];
  nailGroup?: { start: number; count: number };
  surfaceSamples?: Record<string, number>;
  surfacePatches?: Record<string, number[]>;
  tubeGrid?: { rings: number; sides: number };
  readonly positions: number[] = [];
  readonly uvs: number[] = [];
  readonly indices: number[] = [];
  readonly colors: number[] = [];
  readonly skinIndices: number[] = [];
  readonly skinWeights: number[] = [];
  private readonly boneIndex: ReadonlyMap<BoneId, number>;

  constructor(boneIndex: ReadonlyMap<BoneId, number>) {
    this.boneIndex = boneIndex;
  }

  get vertexCount(): number {
    return this.positions.length / 3;
  }

  vertex(
    x: number, y: number, z: number,
    u: number, v: number,
    color: [number, number, number] | Color,
    weights: WeightEntry[],
  ): number {
    const index = this.vertexCount;
    this.positions.push(x, y, z);
    this.uvs.push(u, v);
    if (color instanceof Color) this.colors.push(color.r, color.g, color.b);
    else this.colors.push(color[0], color[1], color[2]);
    const normalized = normalizeWeights(weights);
    for (let slot = 0; slot < 4; slot += 1) {
      const entry = normalized[slot];
      const bone = entry ? this.boneIndex.get(entry.bone) : undefined;
      if (entry && bone === undefined) throw new Error(`missing bone index for ${entry.bone}`);
      this.skinIndices.push(entry ? bone! : 0);
      this.skinWeights.push(entry ? entry.weight : 0);
    }
    return index;
  }

  triangle(a: number, b: number, c: number): void {
    this.indices.push(a, b, c);
  }

  quad(a: number, b: number, c: number, d: number): void {
    this.indices.push(a, b, c, a, c, d);
  }

  positionAt(index: number): Vector3 {
    return new Vector3().fromArray(this.positions, index * 3);
  }

  /** Same bind vertex on two separately selectable surfaces. */
  copyVertex(source: MeshBuilder, index: number): number {
    const target = this.vertexCount;
    if (this.fistOffsets) this.fistOffsets.push(0, 0, 0);
    this.positions.push(...source.positions.slice(index * 3, index * 3 + 3));
    this.colors.push(...source.colors.slice(index * 3, index * 3 + 3));
    this.uvs.push(...source.uvs.slice(index * 2, index * 2 + 2));
    this.skinIndices.push(...source.skinIndices.slice(index * 4, index * 4 + 4));
    this.skinWeights.push(...source.skinWeights.slice(index * 4, index * 4 + 4));
    return target;
  }

  /** Cutting an armhole leaves grid samples inside the opening. Compact once
   * after stitching and translate the recorded rim indices through this map. */
  removeUnusedVertices(): number[] {
    const used = new Set(this.indices);
    const remap: number[] = [];
    const attributes = [
      [this.positions, 3], [this.colors, 3], [this.uvs, 2], [this.skinIndices, 4], [this.skinWeights, 4],
    ] as const;
    let next = 0;
    for (let i = 0; i < this.vertexCount; i++) {
      if (!used.has(i)) continue;
      remap[i] = next;
      if (next !== i) for (const [data, stride] of attributes) data.copyWithin(next * stride, i * stride, (i + 1) * stride);
      next++;
    }
    for (const [data, stride] of attributes) data.length = next * stride;
    for (let i = 0; i < this.indices.length; i++) this.indices[i] = remap[this.indices[i]];
    return remap;
  }

  addGeometry(other: MeshBuilder, transform?: { position?: Vector3; rotationY?: number; scale?: number }): void {
    const offset = this.vertexCount;
    const p = transform?.position;
    const s = transform?.scale ?? 1;
    const cos = Math.cos(transform?.rotationY ?? 0);
    const sin = Math.sin(transform?.rotationY ?? 0);
    for (let i = 0; i < other.vertexCount; i += 1) {
      let x = other.positions[i * 3] * s;
      let y = other.positions[i * 3 + 1] * s;
      let z = other.positions[i * 3 + 2] * s;
      if (transform?.rotationY) {
        const rx = x * cos + z * sin;
        const rz = -x * sin + z * cos;
        x = rx; z = rz;
      }
      this.positions.push(x + (p?.x ?? 0), y + (p?.y ?? 0), z + (p?.z ?? 0));
      this.uvs.push(other.uvs[i * 2], other.uvs[i * 2 + 1]);
      this.colors.push(other.colors[i * 3], other.colors[i * 3 + 1], other.colors[i * 3 + 2]);
      this.skinIndices.push(other.skinIndices[i * 4], other.skinIndices[i * 4 + 1], other.skinIndices[i * 4 + 2], other.skinIndices[i * 4 + 3]);
      this.skinWeights.push(other.skinWeights[i * 4], other.skinWeights[i * 4 + 1], other.skinWeights[i * 4 + 2], other.skinWeights[i * 4 + 3]);
    }
    for (const index of other.indices) this.indices.push(index + offset);
  }

  toGeometry(): BufferGeometry {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute(this.positions, 3));
    geometry.setAttribute('uv', new Float32BufferAttribute(this.uvs, 2));
    geometry.setAttribute('color', new Float32BufferAttribute(this.colors, 3));
    geometry.setAttribute('skinIndex', new Uint16BufferAttribute(this.skinIndices, 4));
    geometry.setAttribute('skinWeight', new Float32BufferAttribute(this.skinWeights, 4));
    geometry.setIndex(this.indices);
    if (this.nailGroup) {
      const { start, count } = this.nailGroup, end = start + count;
      geometry.addGroup(0, start, 0);
      geometry.addGroup(start, count, 1);
      if (this.indices.length > end) geometry.addGroup(end, this.indices.length - end, 0);
    }
    if (this.tubeGrid) geometry.userData.tubeGrid = this.tubeGrid;
    if (this.surfaceSamples) geometry.userData.surfaceSamples = this.surfaceSamples;
    if (this.surfacePatches) geometry.userData.surfacePatches = this.surfacePatches;
    if (this.thumbSections) geometry.userData.thumbSections = this.thumbSections;
    if (this.shadingNormals) geometry.setAttribute('normal', new Float32BufferAttribute(this.shadingNormals, 3));
    else geometry.computeVertexNormals();
    if (this.fistOffsets) {
      const delta = new Float32BufferAttribute(this.fistOffsets, 3);
      // The fitted endpoint supplies actual posed normals after skinning.
      const normals = new Float32BufferAttribute(new Float32Array(this.positions.length), 3);
      delta.name = normals.name = 'Fist';
      geometry.morphTargetsRelative = true;
      geometry.morphAttributes.position = [delta]; geometry.morphAttributes.normal = [normals];
    }
    geometry.computeBoundingSphere();
    geometry.computeBoundingBox();
    return geometry;
  }
}

export interface VerticalRing {
  outline?: (angle: number) => { x: number; y?: number; z: number };
  y: number;
  halfWidth: number;
  frontDepth: number;
  backDepth: number;
  centerZ: number;
  centerX?: number;
  exponent: number;
  /** Optional mass drivers copied from the anatomy ring. */
  pec?: number;
  glute?: number;
  belly?: number;
  lat?: number;
  trap?: number;
  /** Optional lateral/front displacement, applied before triangulation. */
  displace?: (angle: number, ring: VerticalRing, ringIndex: number) => { x: number; y?: number; z: number };
}

export interface VerticalLoftOptions {
  sides: number;
  omitQuad?: (ring: number, side: number) => boolean;
  capTop?: boolean;
  capBottom?: boolean;
  capTopY?: number;
  capBottomY?: number;
  colorAt?: (angle: number, ring: VerticalRing, ringIndex: number, x: number, y: number, z: number) => [number, number, number];
  uvScale?: [number, number];
  weightAt: WeightFn;
}

export function superellipse(
  angle: number,
  halfWidth: number,
  frontDepth: number,
  backDepth: number,
  exponent: number,
): { x: number; z: number } {
  const sin = Math.sin(angle);
  const cos = Math.cos(angle);
  const power = 2 / exponent;
  const x = halfWidth * Math.sign(sin) * Math.abs(sin) ** power;
  const depth = cos >= 0 ? frontDepth : backDepth;
  const z = depth * Math.sign(cos) * Math.abs(cos) ** power;
  return { x, z };
}

/** Vertical loft: horizontal rings stacked along Y, used by torso, neck and head. */
export function buildVerticalLoftWithBones(
  rings: VerticalRing[],
  options: VerticalLoftOptions,
  boneIndex: ReadonlyMap<BoneId, number>,
): MeshBuilder {
  if (rings.length < 2) throw new Error('vertical loft needs at least two rings');
  const sides = options.sides;
  const builder = new MeshBuilder(boneIndex);
  const uvScale = options.uvScale ?? [1, 1];
  const grid: number[][] = [];

  for (let r = 0; r < rings.length; r += 1) {
    const ring = rings[r];
    const row: number[] = [];
    for (let i = 0; i < sides; i += 1) {
      const angle = (i / sides) * TAU;
      const base: { x: number; y?: number; z: number } = ring.outline?.(angle) ?? superellipse(angle, ring.halfWidth, ring.frontDepth, ring.backDepth, ring.exponent);
      const disp = ring.displace?.(angle, ring, r) ?? { x: 0, z: 0 };
      const x = (ring.centerX ?? 0) + base.x + disp.x;
      const y = ring.y + (base.y ?? 0) + (disp.y ?? 0);
      const z = ring.centerZ + base.z + disp.z;
      const color = options.colorAt?.(angle, ring, r, x, y, z) ?? [1, 1, 1];
      const weights = options.weightAt(x, y, z, r, angle);
      row.push(builder.vertex(x, y, z, (i / sides) * uvScale[0], (r / (rings.length - 1)) * uvScale[1], color, weights));
    }
    grid.push(row);
  }

  for (let r = 0; r < rings.length - 1; r += 1) {
    for (let i = 0; i < sides; i += 1) {
      if (options.omitQuad?.(r, i)) continue;
      const next = (i + 1) % sides;
      builder.quad(grid[r][i], grid[r][next], grid[r + 1][next], grid[r + 1][i]);
    }
  }

  const cap = (ringIndex: number, y: number, top: boolean): void => {
    const ring = rings[ringIndex];
    const x = ring.centerX ?? 0;
    const centerWeights = options.weightAt(x, y, ring.centerZ, ringIndex, 0);
    const center = builder.vertex(x, y, ring.centerZ, 0.5, top ? 1 : 0, [0.94, 0.94, 0.94], centerWeights);
    for (let i = 0; i < sides; i += 1) {
      const next = (i + 1) % sides;
      if (top) builder.triangle(center, grid[ringIndex][i], grid[ringIndex][next]);
      else builder.triangle(center, grid[ringIndex][next], grid[ringIndex][i]);
    }
  };
  if (options.capBottom) cap(0, options.capBottomY ?? rings[0].y, false);
  if (options.capTop) cap(rings.length - 1, options.capTopY ?? rings[rings.length - 1].y, true);

  return builder;
}

export interface TubeStation {
  tangent?: Vector3;
  radial?: (angle: number) => number;
  radiusScale?: (angle: number) => number;
  center: Vector3;
  radiusX: number;
  radiusZ: number;
  exponent?: number;
  /** Scale the +Z (front) or -Z (back) half independently. */
  frontScale?: number;
  backScale?: number;
  /** Offset the section centre along the local front axis. */
  frontOffset?: number;
  angleOffset?: number;
}

export interface TubeOptions {
  sides: number;
  capStart?: boolean;
  capEnd?: boolean;
  colorAt?: (angle: number, station: TubeStation, index: number, x: number, y: number, z: number) => [number, number, number];
  uvScale?: [number, number];
  weightAt: WeightFn;
  /** Reference axis for the ring's local X; projected perpendicular to the tangent. */
  upAxis?: Vector3;
}

/**
 * Polyline tube with parallel-ish frames. Sections are placed perpendicular to
 * the path tangent, which keeps elbows and knees from pinching.
 */
export function buildTubeWithBones(
  stations: TubeStation[],
  options: TubeOptions,
  boneIndex: ReadonlyMap<BoneId, number>,
): MeshBuilder {
  if (stations.length < 2) throw new Error('tube needs at least two stations');
  const builder = new MeshBuilder(boneIndex);
  const sides = options.sides;
  const uvScale = options.uvScale ?? [1, 1];
  const upAxis = options.upAxis ?? new Vector3(1, 0, 0);
  const frames: { u: Vector3; v: Vector3; tangent: Vector3 }[] = [];
  builder.tubeGrid = { rings: stations.length, sides };
  const grid: number[][] = [];

  for (let i = 0; i < stations.length; i += 1) {
    const prev = stations[Math.max(0, i - 1)].center;
    const next = stations[Math.min(stations.length - 1, i + 1)].center;
    const tangent = stations[i].tangent ?? next.clone().sub(prev).normalize();
    let u = upAxis.clone().addScaledVector(tangent, -upAxis.dot(tangent));
    if (u.lengthSq() < 1e-6) {
      u = new Vector3(0, 0, 1).addScaledVector(tangent, -tangent.z);
    }
    u.normalize();
    const v = new Vector3().crossVectors(tangent, u).normalize();
    frames.push({ u, v, tangent });
  }

  for (let s = 0; s < stations.length; s += 1) {
    const station = stations[s];
    const frame = frames[s];
    const exponent = station.exponent ?? 2;
    const power = 2 / exponent;
    const row: number[] = [];
    for (let i = 0; i < sides; i += 1) {
      const angle = (i / sides) * TAU + (station.angleOffset ?? 0);
      const sin = Math.sin(angle);
      const cos = Math.cos(angle);
      const radial = station.radial?.(angle);
      const gain = station.radiusScale?.(angle) ?? 1;
      const xLocal = gain * (radial ?? station.radiusX) * Math.sign(sin) * Math.abs(sin) ** power;
      const zLocal = gain * (radial ?? (cos >= 0 ? station.radiusZ * (station.frontScale ?? 1) : station.radiusZ * (station.backScale ?? 1)))
        * Math.sign(cos) * Math.abs(cos) ** power;
      const frontOffset = station.frontOffset ?? 0;
      const x = station.center.x + frame.u.x * xLocal + frame.v.x * (zLocal + frontOffset);
      const y = station.center.y + frame.u.y * xLocal + frame.v.y * (zLocal + frontOffset);
      const z = station.center.z + frame.u.z * xLocal + frame.v.z * (zLocal + frontOffset);
      const color = options.colorAt?.(angle, station, s, x, y, z) ?? [1, 1, 1];
      const weights = options.weightAt(x, y, z, s, angle);
      row.push(builder.vertex(x, y, z, (i / sides) * uvScale[0], (s / (stations.length - 1)) * uvScale[1], color, weights));
    }
    grid.push(row);
  }

  for (let s = 0; s < stations.length - 1; s += 1) {
    for (let i = 0; i < sides; i += 1) {
      const next = (i + 1) % sides;
      builder.quad(grid[s][i], grid[s + 1][i], grid[s + 1][next], grid[s][next]);
    }
  }

  const cap = (stationIndex: number, end: boolean): void => {
    const station = stations[stationIndex];
    const center = station.center.clone();
    const weights = options.weightAt(center.x, center.y, center.z, stationIndex, 0);
    const index = builder.vertex(center.x, center.y, center.z, 0.5, end ? 1 : 0, [0.94, 0.94, 0.94], weights);
    for (let i = 0; i < sides; i += 1) {
      const next = (i + 1) % sides;
      if (end) builder.triangle(index, grid[stationIndex][next], grid[stationIndex][i]);
      else builder.triangle(index, grid[stationIndex][i], grid[stationIndex][next]);
    }
  };
  if (options.capStart) cap(0, false);
  if (options.capEnd) cap(stations.length - 1, true);

  return builder;
}

/** A ring of points around a vertical axis, used for cap rims and small details. */
export function ringPoints(
  center: Vector3,
  radiusX: number,
  radiusZ: number,
  sides: number,
  y = 0,
): Vector3[] {
  return Array.from({ length: sides }, (_, i) => {
    const angle = (i / sides) * TAU;
    return new Vector3(center.x + Math.sin(angle) * radiusX, center.y + y, center.z + Math.cos(angle) * radiusZ);
  });
}
