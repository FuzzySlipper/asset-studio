import { BufferGeometry, Float32BufferAttribute, Mesh, type MeshStandardMaterial } from 'three';
import type { Anatomy } from '../anatomy';

export interface WigSurface {
  schema: 'parahuman-wig/1';
  /** Bind-space axes around head.center, in head half-width, height and half-depth units. */
  positions: number[];
  indices: number[];
  /** Optional canonical UVs (2 floats per vertex); spherical UVs are generated when omitted. */
  uvs?: number[];
  /** Optional reference library metadata (id, label, tags, source). */
  meta?: {
    id?: string;
    label?: string;
    tags?: string[];
    source?: string;
  };
}

export function readWigSurface(value: unknown): WigSurface {
  const w = value as Partial<WigSurface> | null;
  if (
    w?.schema !== 'parahuman-wig/1' ||
    !Array.isArray(w.positions) ||
    w.positions.length < 9 ||
    w.positions.length % 3 ||
    !w.positions.every(Number.isFinite) ||
    !Array.isArray(w.indices) ||
    !w.indices.length ||
    w.indices.length % 3 ||
    !w.indices.every((i) => Number.isInteger(i) && i >= 0 && i < w.positions!.length / 3)
  ) {
    throw new Error('Wig vertices or triangle indices cannot form a head-mounted surface.');
  }
  const nv = w.positions.length / 3;
  if (w.uvs !== undefined && (!Array.isArray(w.uvs) || w.uvs.length !== nv * 2 || !w.uvs.every(Number.isFinite))) {
    throw new Error('Wig UVs must provide 2 finite coordinates per vertex.');
  }
  return w as WigSurface;
}

export function buildWig(anatomy: Anatomy, wig: WigSurface, material: MeshStandardMaterial) {
  const { head, headBoneY } = anatomy,
    originX = head.boneOrigin?.x ?? 0,
    originY = head.boneOrigin?.y ?? headBoneY,
    originZ = head.boneOrigin?.z ?? 0,
    nv = wig.positions.length / 3,
    positions = new Float32Array(wig.positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    positions[i] = head.center.x - originX + wig.positions[i] * head.halfWidth;
    positions[i + 1] = head.center.y - originY + wig.positions[i + 1] * head.height;
    positions[i + 2] = head.center.z - originZ + wig.positions[i + 2] * head.halfDepth;
  }
  const uvs = new Float32Array(nv * 2);
  if (wig.uvs && wig.uvs.length === nv * 2) {
    uvs.set(wig.uvs);
  } else {
    // Clean cylindrical/spherical UVs around normalized head center so Stage 3 UV baking works out of the box
    let minY = Infinity, maxY = -Infinity;
    for (let v = 0; v < nv; v++) {
      const y = wig.positions[v * 3 + 1];
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const ySpan = Math.max(1e-4, maxY - minY);
    for (let v = 0; v < nv; v++) {
      const x = wig.positions[v * 3];
      const y = wig.positions[v * 3 + 1];
      const z = wig.positions[v * 3 + 2];
      const az = Math.atan2(x, z);
      uvs[v * 2] = (az + Math.PI) / (Math.PI * 2);
      uvs[v * 2 + 1] = Math.max(0, Math.min(1, (maxY - y) / ySpan));
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(positions, 3));
  g.setAttribute('uv', new Float32BufferAttribute(uvs, 2));
  g.setAttribute('color', new Float32BufferAttribute(new Float32Array(positions.length).fill(1), 3));
  g.setIndex(wig.indices);
  g.computeVertexNormals();
  g.computeBoundingBox();
  g.computeBoundingSphere();
  const mesh = new Mesh(g, material);
  mesh.name = 'wig';
  mesh.userData.part = 'hair';
  mesh.userData.mountBone = 'head';
  return mesh;
}
