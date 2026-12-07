import { Mesh, type Group } from 'three';
import type { HumanMaterials, Palette } from './palette';

export type HumanQuality = 'low' | 'medium' | 'high';
export type SurfaceMode = 'blockout' | 'styled' | 'mannequin' | 'stick';

export interface FaceBuild {
  group: Group;
  meshes: Record<string, Mesh>;
  eyes?: { left: Mesh; right: Mesh };
}

export interface BodySeam {
  name: string;
  meshA: string;
  meshB: string;
  gapMm?: number;
}

export interface Surfaces {
  body: Group;
  headDetails: Group;
  face: FaceBuild;
  meshes: Record<string, Mesh>;
  materials: HumanMaterials;
  palette: Palette;
  seams: BodySeam[];
}

export function disposeSurfaces(s: Pick<Surfaces, 'body' | 'headDetails' | 'materials'>): void {
  for (const group of [s.body, s.headDetails]) {
    group.removeFromParent();
    group.traverse((object) => {
      if (object instanceof Mesh) {
        object.geometry.dispose();
      }
    });
    group.clear();
  }
  for (const material of Object.values(s.materials)) {
    if (material && typeof (material as { dispose?: () => void }).dispose === 'function') {
      const m = material as { map?: { dispose?: () => void }; dispose: () => void };
      m.map?.dispose?.();
      m.dispose();
    }
  }
}
