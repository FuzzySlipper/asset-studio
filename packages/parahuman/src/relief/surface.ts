import * as T from 'three';
import { getSkinnedVertex8 } from '../kernel/builder';

export const unit = 0.00375;
export enum Part {
  Cloth,
  Skin,
  Hair,
  Leather,
  Eye,
  Mouth,
}

export function partOf(name: string) {
  if (name === 'body.skin') return Part.Skin;
  if (name.includes('hair') || name.includes('beard')) return Part.Hair;
  if (name.startsWith('wardrobe.')) return Part.Leather;
  if (name.startsWith('mouth.')) return Part.Mouth;
  if (/^(sclera|iris|pupil)\./.test(name)) return Part.Eye;
  return Part.Cloth;
}

// Apply expressions before the Parahuman rig's two sets of skin weights.
export function posedSurface(mesh: T.Mesh) {
  const geometry = mesh.geometry.clone();
  const position = geometry.getAttribute('position');
  const p = new T.Vector3();
  for (let i = 0; i < position.count; ++i) {
    T.Mesh.prototype.getVertexPosition.call(mesh, i, p);
    position.setXYZ(i, p.x, p.y, p.z);
  }
  if (mesh instanceof T.SkinnedMesh) {
    const posed = mesh.clone(false);
    posed.geometry = geometry;
    for (let i = 0; i < position.count; ++i) {
      getSkinnedVertex8(posed, i, p);
      position.setXYZ(i, p.x, p.y, p.z);
    }
  }
  geometry.applyMatrix4(mesh.matrixWorld);
  geometry.computeVertexNormals();
  return geometry;
}

function sampler(material: T.MeshStandardMaterial) {
  const tint = material.color.clone().convertLinearToSRGB();
  const rgb = new T.Vector3(tint.r, tint.g, tint.b);
  const map = material.map;
  if (!map) return () => rgb.clone();

  const image = map.image as HTMLCanvasElement | HTMLImageElement | ImageBitmap;
  const { width: w, height: h } = image;
  const data = (() => {
    if (map instanceof T.DataTexture && map.format === T.RGBAFormat && map.type === T.UnsignedByteType)
      return map.image.data as Uint8Array;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(image, 0, 0);
    return ctx.getImageData(0, 0, w, h).data;
  })();
  map.updateMatrix();
  return (uv: T.Vector2) => {
    map.transformUv(uv);
    const x = T.MathUtils.clamp(Math.floor(uv.x * w), 0, w - 1);
    const y = T.MathUtils.clamp(Math.floor(uv.y * h), 0, h - 1);
    const p = (x + w * y) * 4;
    return new T.Vector3(data[p], data[p + 1], data[p + 2]).multiply(rgb).multiplyScalar(1 / 255);
  };
}

export interface SurfaceCell {
  center: T.Vector3;
  size: number;
  part: Part;
  color: T.Vector3;
  normal: T.Vector3;
  distance: number;
}

export interface Sampling<C extends SurfaceCell> {
  sizes: number[];
  fineFrom: number;
  sizeAt: (position: T.Vector3) => number;
  accept: (previous: C | undefined, position: T.Vector3, distance: number) => boolean;
  emit: (cell: SurfaceCell, triangle: number, weights: T.Vector3, previous: C | undefined) => C;
}

// Sample triangle coverage at cell centers. Sizes must agree throughout
// each 4³ brick, including where two pieces of the outfit overlap.
export function sampleMesh<C extends SurfaceCell>(
  cells: Map<number, C>,
  mesh: T.Mesh,
  g: T.BufferGeometry,
  options: Sampling<C>,
) {
  const { sizes, sizeAt, accept, emit } = options;
  const part = partOf(mesh.name);
  const read = sampler(
    (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as T.MeshStandardMaterial,
  );
  const tri = new T.Triangle(),
    box = new T.Box3();
  const corners = [tri.a, tri.b, tri.c];
  const p = new T.Vector3(),
    closest = new T.Vector3(),
    weights = new T.Vector3();
  const { position, normal, uv } = g.attributes;
  const count = g.index?.count ?? position.count;
  const vertex = (i: number) => (g.index ? g.index.getX(i) : i);
  const ns = [new T.Vector3(), new T.Vector3(), new T.Vector3()];
  const uvs = [new T.Vector2(), new T.Vector2(), new T.Vector2()];
  const footwear = mesh.name.startsWith('wardrobe.boots.') && !!uv;
  for (let i = 0; i < count; i += 3) {
    for (let j = 0; j < 3; j++) {
      const index = vertex(i + j);

      corners[j].fromBufferAttribute(position, index).multiplyScalar(1 / unit);
      ns[j].fromBufferAttribute(normal, index);
      if (uv) uvs[j].set(uv.getX(index), uv.getY(index));
    }
    box.setFromPoints(corners);
    for (const size of sizes) {
      if (size === 1 && box.max.y * unit < options.fineFrom) continue;
      // Cover the surface with a thin shell. Keep the closest sample when
      // neighboring triangles cross the same cell, including UV seams.
      const radius = 0.55 * size;
      const first = (v: number) => Math.ceil((v - radius) / size - 0.5) * size + size / 2;
      for (let x = first(box.min.x); x <= box.max.x + radius; x += size)
        for (let y = first(box.min.y); y <= box.max.y + radius; y += size)
          for (let z = first(box.min.z); z <= box.max.z + radius; z += size) {
            p.set(x, y, z);
            if (sizeAt(p) !== size) continue;
            tri.closestPointToPoint(p, closest);
            const distance = closest.distanceToSquared(p);
            if (distance > radius * radius) continue;
            const key = (x * 1024 + y) * 1024 + z;
            const previous = cells.get(key);
            if (!accept(previous, p, distance)) continue;
            if (!tri.getBarycoord(closest, weights)) continue;
            const n = new T.Vector3()
              .addScaledVector(ns[0], weights.x)
              .addScaledVector(ns[1], weights.y)
              .addScaledVector(ns[2], weights.z)
              .normalize();
            const texel = new T.Vector2()
              .addScaledVector(uvs[0], weights.x)
              .addScaledVector(uvs[1], weights.y)
              .addScaledVector(uvs[2], weights.z);
            // A large boot cell can cover dozens of texels on one UV island.
            // Sample inside this triangle so a seam never pulls in the
            // padding or a neighbouring island from the texture atlas.
            const color = read(footwear ? texel.clone() : texel);
            if (footwear) {
              for (let j = 0; j < 3; j++) {
                const t = Math.min(0.45, (0.48 * size) / Math.max(0.001, closest.distanceTo(corners[j])));
                color.add(read(texel.clone().lerp(uvs[j], t)));
              }
              color.multiplyScalar(0.25);
            }
            cells.set(
              key,
              emit({ center: p.clone(), size, part, color, normal: n, distance }, i, weights, previous),
            );
          }
    }
  }
}
