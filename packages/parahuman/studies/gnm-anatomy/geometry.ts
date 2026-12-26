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

export function editable(region: number) {
  return region === 0 || region === 2 || region === 3 || region === 4 || region === 7 || region === 8;
}

// Several independent edits can squeeze a small triangle inside a crease
// through its opposite edge. Project only the affected vertices onto a
// positive signed area constraint along the original triangle normal.
export function preserveFolds(body: Body, p: Float32Array, passes = 6) {
  const { skinTri: faces, basePositions: ref, regions } = body;
  const u = new Vector3(),
    v = new Vector3(),
    normal = new Vector3(),
    origin = new Vector3();
  const da = new Vector3(),
    db = new Vector3(),
    dc = new Vector3();
  for (let pass = 0; pass < passes; pass++) {
    let changed = false;
    for (let t = 0; t < faces.length; t += 3) {
      const a = faces[t],
        b = faces[t + 1],
        c = faces[t + 2];
      if (!editable(regions[a]) && !editable(regions[b]) && !editable(regions[c])) continue;
      origin.fromArray(ref, a * 3);
      u.fromArray(ref, 3 * b).sub(origin);
      v.fromArray(ref, 3 * c).sub(origin);
      normal.crossVectors(u, v);
      const area = normal.lengthSq();
      origin.fromArray(p, 3 * a);
      u.fromArray(p, 3 * b).sub(origin);
      v.fromArray(p, 3 * c).sub(origin);
      const projected = normal.dot(da.crossVectors(u, v));
      if (projected >= 0.16 * area) continue;
      db.crossVectors(v, normal);
      dc.crossVectors(normal, u);
      da.addVectors(db, dc).negate();
      if (!editable(regions[a])) da.setScalar(0);
      if (!editable(regions[b])) db.setScalar(0);
      if (!editable(regions[c])) dc.setScalar(0);
      const w = da.lengthSq() + db.lengthSq() + dc.lengthSq();
      if (!w) continue;
      const correction = (0.2 * area - projected) / w;
      origin.addScaledVector(da, correction).toArray(p, 3 * a);
      origin
        .fromArray(p, b * 3)
        .addScaledVector(db, correction)
        .toArray(p, 3 * b);
      origin
        .fromArray(p, c * 3)
        .addScaledVector(dc, correction)
        .toArray(p, 3 * c);
      changed = true;
    }
    if (!changed) break;
  }
}
