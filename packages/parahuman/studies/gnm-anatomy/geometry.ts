import { Vector3 } from 'three';
import type { ExternalBodyPack } from '../../src/kernel/external-body-kernel';

export type Body = Pick<ExternalBodyPack, 'basePositions' | 'bones' | 'skinTri' | 'regions'>;
export const vector = (p: ArrayLike<number>, i: number) => new Vector3().fromArray(p, 3 * i);
export const joint = (body: Body, name: string) =>
  new Vector3().fromArray(body.bones.find((b) => b.name === name)!.world, 12);
export const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

// Freudenthal subdivision. Adjacent cells agree on the diagonal of their shared face.
export function addCell(tet: number[], ids: number[]) {
  for (const [a, b] of [
    [1, 3],
    [1, 5],
    [2, 3],
    [2, 6],
    [4, 5],
    [4, 6],
  ]) {
    tet.push(ids[0], ids[a], ids[b], ids[7]);
  }
}

// The open ends of two compared surfaces share their pinned edges, so their
// cap terms cancel. Signed difference in cubic metres.
export function volume(p: Float32Array, triangles: ArrayLike<number>) {
  let sum = 0;
  for (let i = 0; i < triangles.length; i += 3) {
    const a = vector(p, triangles[i]);
    sum += a.dot(vector(p, triangles[i + 1]).cross(vector(p, triangles[i + 2])));
  }
  return sum / 6;
}

export function smoothDelta(delta: Float32Array, triangles: ArrayLike<number>, passes: number) {
  const n = delta.length / 3;
  const count = new Uint32Array(n);
  const sum = new Float32Array(delta.length);
  for (let k = 0; k < passes; k++) {
    sum.fill(0);
    count.fill(0);
    for (let t = 0; t < triangles.length; t += 3) {
      for (let j = 0; j < 3; j++) {
        const a = triangles[t + j],
          b = triangles[t + ((j + 1) % 3)];
        count[a]++;
        for (let c = 0; c < 3; c++) sum[a * 3 + c] += delta[b * 3 + c];
      }
    }
    for (let i = 0; i < delta.length; i++) {
      const m = count[Math.floor(i / 3)];
      if (m) delta[i] = 0.5 * (delta[i] + sum[i] / m);
    }
  }
}
