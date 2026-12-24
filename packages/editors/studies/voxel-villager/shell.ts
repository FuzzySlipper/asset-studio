import * as T from 'three';
import { Part, unit } from './voxelize';
import { paintedColors } from './paint';
import type { StudyModel } from './bake';
import { Visibility } from './visibility';

// Vertex IDs 8*i .. 8*i+7 identify cell i in the coverage shader. Around
// a joint, neighboring cubes share a corner's motion within each material.
export function shell(rows: number[][], model: StudyModel) {
  const paint = paintedColors(rows, model.landmarks, model.name === 'Waist-length');
  const { walk } = model;
  const count = rows.length;
  const positions = new T.BufferAttribute(new Float32Array(count * 24), 3);
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', positions);
  const shared = new Int32Array(count * 8);
  const weld = new Map<number, number>();
  const keys = new Set<number>();
  const key = (x: number, y: number, z: number, part: number) => ((part * 1024 + x) * 1024 + y) * 1024 + z;
  for (const [x, y, z, , part] of rows) keys.add(key(x, y, z, part));
  const indices: number[] = [];
  const rest = new Float32Array(count * 24);
  for (let i = 0; i < count; i++) {
    const [x, y, z, s, part] = rows[i];
    for (let j = 0; j < 8; j++) {
      const a = x + ((j & 1) - 0.5) * s,
        b = y + (((j >> 1) & 1) - 0.5) * s,
        c = z + ((j >> 2) - 0.5) * s;
      const k = key(a, b, c, part);
      if (!weld.has(k)) weld.set(k, weld.size);
      const v = i * 8 + j;
      shared[v] = weld.get(k)!;
      rest.set([a * unit, b * unit, c * unit], v * 3);
    }
    for (let axis = 0; axis < 3; axis++)
      for (const sign of [-1, 1]) {
        const pos = [x, y, z];
        pos[axis] += sign * s;
        if (keys.has(key(pos[0], pos[1], pos[2], part))) continue;
        const a = i * 8 + (sign > 0 ? 1 << axis : 0);
        const u = 1 << ((axis + 1) % 3),
          v = 1 << ((axis + 2) % 3);
        const b = a + (sign > 0 ? u : v),
          c = a + (sign > 0 ? v : u);
        indices.push(a, b, a + u + v, a, a + u + v, c);
      }
  }
  geometry.setIndex(indices);
  const lookupHeight = Math.ceil(count / 256);
  const data = new Float32Array(256 * lookupHeight * 12);
  const attributes = new T.DataTexture(data, 256 * 3, lookupHeight, T.RGBAFormat, T.FloatType);
  const visibility = new Visibility(rows.map(([x, y, z, size]) => ({ center: new T.Vector3(x, y, z), size })));
  const direct = new Float32Array(256 * lookupHeight);
  const exposure = new T.DataTexture(direct, 256, lookupHeight, T.RedFormat, T.FloatType);
  const lastSun = new T.Vector3();
  const totals = new Float32Array(weld.size * 3),
    scale = new Float32Array(weld.size);
  for (const idx of shared) scale[idx]++;
  for (let i = 0; i < scale.length; i++) scale[i] = 1 / scale[i];
  const feet = [new T.Vector3(), new T.Vector3()];
  const bootCells = rows.flatMap(([x, y, , size, part], i) => (part === Part.Leather && y < 5 ? [i] : []));
  const m = new Float64Array(12);
  const p = new T.Vector3(),
    n = new T.Vector3();
  let frameIndex = -2;
  function pose(frame: number) {
    if (frameIndex === frame) return;
    frameIndex = frame;
    const matrices = walk.frames[frame];
    totals.fill(0);
    let bottom = Infinity;
    for (let i = 0; i < count; i++) {
      const row = rows[i];
      const [x, y, z, s, k, r, g, b, nx, ny, nz, ao] = row;
      m.fill(0);
      if (matrices) {
        let sum = 0;
        for (let j = 12; j < row.length; j += 2) {
          const index = row[j] * 12,
            w = row[j + 1];
          for (let q = 0; q < 12; q++) m[q] += w * matrices[index + q];
          sum += w;
        }
        for (let q = 0; q < 12; q++) m[q] /= sum;
      } else m[0] = m[4] = m[8] = 1;
      for (let j = i * 8; j < i * 8 + 8; j++) {
        const a = rest[j * 3],
          b = rest[j * 3 + 1],
          c = rest[j * 3 + 2],
          offset = 3 * shared[j];
        totals[offset] += a * m[0] + b * m[3] + c * m[6] + m[9];
        totals[offset + 1] += a * m[1] + b * m[4] + c * m[7] + m[10];
        totals[offset + 2] += a * m[2] + b * m[5] + c * m[8] + m[11];
      }
      p.set(
        (x * m[0] + y * m[3] + z * m[6]) * unit + m[9],
        (x * m[1] + y * m[4] + z * m[7]) * unit + m[10],
        (x * m[2] + y * m[5] + z * m[8]) * unit + m[11],
      );
      n.set(
        nx * m[0] + ny * m[3] + nz * m[6],
        nx * m[1] + ny * m[4] + nz * m[7],
        nx * m[2] + ny * m[5] + nz * m[8],
      ).normalize();
      data.set([p.x, p.y, p.z, s * unit, r, g, b, k, n.x, n.y, n.z, ao], 12 * i);
    }
    for (let j = 0; j < scale.length; j++) {
      for (let q = 0; q < 3; q++) totals[j * 3 + q] *= scale[j];
      bottom = Math.min(bottom, totals[j * 3 + 1]);
    }
    for (let j = 0; j < shared.length; j++) {
      const v = shared[j] * 3;
      positions.setXYZ(j, totals[v], totals[v + 1] - bottom, totals[v + 2]);
    }
    for (let j = 0; j < count; j++) {
      data[j * 12 + 1] -= bottom;
      visibility.cells[j].center.fromArray(data, j * 12).multiplyScalar(1 / unit);
    }
    const weight = [0, 0];
    for (const f of feet) f.set(0, 0, 0);
    for (const i of bootCells) {
      const f = rows[i][0] > 0 ? 1 : 0;
      const w = Math.exp(-data[i * 12 + 1] * 24);
      feet[f].addScaledVector(p.fromArray(data, i * 12), w);
      weight[f] += w;
    }
    feet.forEach((f, i) => f.divideScalar(weight[i]));
    positions.needsUpdate = attributes.needsUpdate = true;
    lastSun.set(0, 0, 0);
  }
  function light(dir: T.Vector3) {
    if (lastSun.equals(dir)) return;
    lastSun.copy(dir);
    visibility.project(dir);
    visibility.direct(direct);
    exposure.needsUpdate = true;
  }
  return { geometry, visibility, attributes, exposure, paint, pose, light, feet };
}
