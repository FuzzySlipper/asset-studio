import { BufferGeometry, Float32BufferAttribute, Mesh, type MeshStandardMaterial } from 'three';
import type { Anatomy } from '../anatomy';

export interface WigSurface {
  schema: 'parahuman-wig/1';
  /** Bind-space axes around head.center, in head half-width, height and half-depth units. */
  positions: number[];
  indices: number[];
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
  return w as WigSurface;
}

export function buildWig(anatomy: Anatomy, wig: WigSurface, material: MeshStandardMaterial) {
  const { head, headBoneY } = anatomy,
    originX = head.boneOrigin?.x ?? 0,
    originY = head.boneOrigin?.y ?? headBoneY,
    originZ = head.boneOrigin?.z ?? 0,
    positions = new Float32Array(wig.positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    positions[i] = head.center.x - originX + wig.positions[i] * head.halfWidth;
    positions[i + 1] = head.center.y - originY + wig.positions[i + 1] * head.height;
    positions[i + 2] = head.center.z - originZ + wig.positions[i + 2] * head.halfDepth;
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(positions, 3));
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
