import { fitWaist, hemHeight } from './tailored';
import { binding } from './motion';
import * as T from 'three';
import { getSkinnedVertex8 } from '@asset-studio/parahuman';

export const unit = 0.00375;
export const enum Part {
  Cloth,
  Skin,
  Hair,
  Leather,
  Eye,
  Mouth,
}

export function partOf(name: string) {
  if (name === 'body.skin') return Part.Skin;
  if (name.includes('hair')) return Part.Hair;
  if (name.startsWith('wardrobe.')) return Part.Leather;
  if (name.startsWith('mouth.')) return Part.Mouth;
  if (/^(sclera|iris|pupil)\./.test(name)) return Part.Eye;
  return Part.Cloth;
}

// Apply expressions before the Parahuman rig's two sets of skin weights.
export function posedGeometry(mesh: T.Mesh, tailored: boolean) {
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
  if (tailored && (mesh.name === 'garment.tunic' || mesh.name === 'garment.skirt'))
    fitWaist(position as T.BufferAttribute, mesh.name === 'garment.skirt');
  geometry.computeVertexNormals();
  return geometry;
}

function sampler(material: T.MeshStandardMaterial) {
  const tint = material.color.clone().convertLinearToSRGB();
  const rgb = new T.Vector3(tint.r, tint.g, tint.b);
  const map = material.map;
  if (!map) return () => rgb.clone();
  const canvas = document.createElement('canvas');
  const image = map.image as HTMLCanvasElement | HTMLImageElement | ImageBitmap;
  const w = (canvas.width = image.width),
    h = (canvas.height = image.height);
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(image, 0, 0);
  const { data } = ctx.getImageData(0, 0, w, h);
  map.updateMatrix();
  return (uv: T.Vector2) => {
    map.transformUv(uv);
    const x = T.MathUtils.clamp(Math.floor(uv.x * w), 0, w - 1);
    const y = T.MathUtils.clamp(Math.floor(uv.y * h), 0, h - 1);
    const p = (x + w * y) * 4;
    return new T.Vector3(data[p], data[p + 1], data[p + 2]).multiply(rgb).multiplyScalar(1 / 255);
  };
}

export interface Cell {
  center: T.Vector3;
  size: number;
  part: Part;
  color: T.Vector3;
  normal: T.Vector3;
  distance: number;
  weights: number[];
  tunic: boolean;
}

// Author the regions on the coarse lattice so two resolutions meet on a cell boundary.
function sizeAt(p: T.Vector3) {
  const x = Math.abs(Math.floor(p.x / 4) + 0.5) * 4 * unit;
  const y = (Math.floor(p.y / 4) + 0.5) * 4 * unit;
  const z = (Math.floor(p.z / 4) + 0.5) * 4 * unit;
  if (y > 1.36 && y < 1.58 && x < 0.108 && z > -0.069) return 1;
  if (
    y > 1.32 ||
    (z > 0.052 && x < 0.08 && y > 1.01) ||
    (y > 0.96 && y < 1.06) ||
    (x > 0.237 && y > 0.68 && y < 1.13)
  )
    return 2;
  return 4;
}

export function sampleSurfaces(
  root: T.Object3D,
  adaptive: boolean,
  skeleton: T.Skeleton,
  tailored = false,
  minCell: 1 | 2 = 1,
) {
  const cells = new Map<number, Cell>();
  const tri = new T.Triangle(),
    box = new T.Box3();
  const corners = [tri.a, tri.b, tri.c];
  const sizes = adaptive ? (minCell === 1 ? [4, 2, 1] : [4, 2]) : [4];
  const p = new T.Vector3(),
    closest = new T.Vector3(),
    weights = new T.Vector3();
  root.traverseVisible((object) => {
    if (!(object instanceof T.Mesh)) return;
    const g = posedGeometry(object, tailored);
    const tunic = object.name === 'garment.tunic';
    const { position, normal, uv } = g.attributes;
    const read = sampler(object.material);
    const bind = binding(object, skeleton);
    const part = partOf(object.name);
    const count = g.index?.count ?? position.count;
    const vertex = (i: number) => (g.index ? g.index.getX(i) : i);
    const ns = [new T.Vector3(), new T.Vector3(), new T.Vector3()];
    const uvs = [new T.Vector2(), new T.Vector2(), new T.Vector2()];
    for (let i = 0; i < count; i += 3) {
      for (let j = 0; j < 3; j++) {
        const index = vertex(i + j);

        corners[j].fromBufferAttribute(position, index).multiplyScalar(1 / unit);
        ns[j].fromBufferAttribute(normal, index);
        if (uv) uvs[j].set(uv.getX(index), uv.getY(index));
      }
      box.setFromPoints(corners);
      for (const size of sizes) {
        if (size === 1 && box.max.y * unit < 1.34) continue;
        // Cover the surface with a thin shell. Keep the closest sample when
        // neighboring triangles cross the same cell, including UV seams.
        const radius = 0.55 * size;
        const first = (v: number) => Math.ceil((v - radius) / size - 0.5) * size + size / 2;
        for (let x = first(box.min.x); x <= box.max.x + radius; x += size)
          for (let y = first(box.min.y); y <= box.max.y + radius; y += size)
            for (let z = first(box.min.z); z <= box.max.z + radius; z += size) {
              p.set(x, y, z);
              if (adaptive && Math.max(minCell, sizeAt(p)) !== size) continue;
              // The opaque skirt covers the upper legs throughout this walk.
              if (part === Part.Skin && y * unit > 0.386 && y * unit < 0.77 && Math.abs(x) * unit < 0.23) continue;
              tri.closestPointToPoint(p, closest);
              const distance = closest.distanceToSquared(p);
              if (distance > radius * radius) continue;

              if (tailored && tunic && y * unit < hemHeight(x * unit, z * unit)) continue;
              const key = (x * 1024 + y) * 1024 + z;
              const prior = cells.get(key);
              // The fitted outfit can share cells with the skin or belt.
              if (prior?.part === Part.Leather && part === Part.Cloth) continue;
              const coverSkin = prior?.part === Part.Skin && part === Part.Cloth;
              const coverSkirt = tailored && tunic && prior?.part === Part.Cloth && !prior.tunic;
              if (prior && !coverSkin && !coverSkirt && prior.distance < distance) continue;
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
              cells.set(key, {
                center: p.clone(),
                size,
                part,
                tunic,
                color: read(texel),
                normal: n,
                distance,
                weights: bind(y * unit, i, weights, x * unit, z * unit),
              });
            }
      }
    }
    g.dispose();
  });
  return [...cells.values()];
}
