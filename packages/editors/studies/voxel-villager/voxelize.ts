import { fitWaist, hemHeight } from './tailored';
import { binding } from './motion';
import * as T from 'three';
import {
  unit,
  Part,
  partOf,
  posedSurface,
  sampleMesh,
  type SurfaceCell,
} from '@asset-studio/parahuman/relief';
export { unit, Part, partOf };

export function posedGeometry(mesh: T.Mesh, tailored: boolean) {
  const geometry = posedSurface(mesh);
  if (tailored && (mesh.name === 'garment.tunic' || mesh.name === 'garment.skirt')) {
    fitWaist(geometry.attributes.position as T.BufferAttribute, mesh.name === 'garment.skirt');
    geometry.computeVertexNormals();
  }
  return geometry;
}

export interface Cell extends SurfaceCell {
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
  const sizes = adaptive ? (minCell === 1 ? [4, 2, 1] : [4, 2]) : [4];
  root.traverseVisible((object) => {
    if (!(object instanceof T.Mesh)) return;
    const g = posedGeometry(object, tailored);
    const tunic = object.name === 'garment.tunic';
    const bind = binding(object, skeleton);
    const part = partOf(object.name);
    sampleMesh(cells, object, g, {
      sizes,
      fineFrom: 1.34,
      sizeAt: (p) => (adaptive ? Math.max(minCell, sizeAt(p)) : 4),
      accept(prior, { x, y, z }, distance) {
        // The opaque skirt covers the upper legs throughout this walk.
        if (part === Part.Skin && y * unit > 0.386 && y * unit < 0.77 && Math.abs(x) * unit < 0.23)
          return false;
        if (tailored && tunic && y * unit < hemHeight(x * unit, z * unit)) return false;
        if (prior?.part === Part.Leather && part === Part.Cloth) return false;
        const coverSkin = prior?.part === Part.Skin && part === Part.Cloth;
        const coverSkirt = tailored && tunic && prior?.part === Part.Cloth && !prior.tunic;
        return !prior || coverSkin || coverSkirt || prior.distance >= distance;
      },
      emit(cell, i, weights) {
        const { x, y, z } = cell.center;
        return { ...cell, tunic, weights: bind(y * unit, i, weights, x * unit, z * unit) };
      },
    });
    g.dispose();
  });
  return [...cells.values()];
}
