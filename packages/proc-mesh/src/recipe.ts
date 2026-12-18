import {
  BoxGeometry,
  BufferGeometry,
  CylinderGeometry,
  Group,
  Mesh,
  MeshStandardMaterial,
  SphereGeometry,
} from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { buildSectionLoft, type LoftStation } from './loft.js';
import { buildProfileLathe, buildTaperedTube } from './tube.js';
import {
  buildBevelBox,
  buildCarapaceShell,
  buildExtrudePlate,
} from './hard-surface.js';

export interface ProcMeshPartTransform {
  position?: [number, number, number];
  /** Euler rotation in degrees `[x, y, z]`. */
  rotationDeg?: [number, number, number];
  scale?: [number, number, number];
}

export interface ProcMeshMaterialSpec {
  color?: string;
  roughness?: number;
  metalness?: number;
  emissive?: string;
}

export type ProcMeshPartSpec = ProcMeshPartTransform & {
  id: string;
  material?: ProcMeshMaterialSpec;
  /** Optional semantic material zone tag (e.g. `armor_primary`, `optics_emissive`) preserved on `mesh.userData.materialZone`. */
  materialZone?: string;
} & (
    | {
        kind: 'loft';
        stations: Array<Omit<LoftStation, 'displace'>>;
        sides?: number;
        capTop?: boolean;
        capBottom?: boolean;
        fairPasses?: number;
      }
    | {
        kind: 'tube';
        points: Array<[number, number, number]>;
        radii: number | number[];
        tubularSegments?: number;
        radialSegments?: number;
      }
    | {
        kind: 'lathe';
        profile: Array<[number, number]>;
        sides?: number;
      }
    | {
        kind: 'box';
        size: [number, number, number];
      }
    | {
        kind: 'sphere';
        radius: number;
        widthSegments?: number;
        heightSegments?: number;
      }
    | {
        kind: 'cylinder';
        radiusTop: number;
        radiusBottom: number;
        height: number;
        radialSegments?: number;
      }
    | {
        kind: 'bevel-box';
        size: [number, number, number];
        bevel?: number;
        segments?: number;
      }
    | {
        kind: 'extrude-plate';
        contour: Array<[number, number]>;
        thickness: number;
        bevel?: number;
      }
    | {
        kind: 'carapace-shell';
        length: number;
        width: number;
        domeHeight: number;
        thickness?: number;
        taperFront?: number;
        taperBack?: number;
        ridgeHeight?: number;
        segmentsU?: number;
        segmentsV?: number;
      }
  );

/**
 * Declarative non-humanoid procedural mesh recipe (`schema: 'proc-mesh/1'`).
 * Intended for props, weapons, furniture, architectural pieces, and creature blockouts.
 * (For humanoid characters, use `@asset-studio/parahuman` instead.)
 */
export interface ProcMeshRecipe {
  schema: 'proc-mesh/1';
  name: string;
  parts: ProcMeshPartSpec[];
}

export interface BuiltProcMesh {
  group: Group;
  vertexCount: number;
  triangleCount: number;
  partNames: string[];
  dispose(): void;
}

const DEG = Math.PI / 180;

function buildPartGeometry(part: ProcMeshPartSpec): BufferGeometry {
  switch (part.kind) {
    case 'loft':
      return buildSectionLoft(part.stations, {
        sides: part.sides,
        capTop: part.capTop,
        capBottom: part.capBottom,
        fairPasses: part.fairPasses,
      });
    case 'tube':
      return buildTaperedTube({
        points: part.points,
        radii: part.radii,
        tubularSegments: part.tubularSegments,
        radialSegments: part.radialSegments,
      });
    case 'lathe':
      return buildProfileLathe({ profile: part.profile, sides: part.sides });
    case 'box':
      return new BoxGeometry(part.size[0], part.size[1], part.size[2]);
    case 'sphere':
      return new SphereGeometry(part.radius, part.widthSegments ?? 16, part.heightSegments ?? 12);
    case 'cylinder':
      return new CylinderGeometry(part.radiusTop, part.radiusBottom, part.height, part.radialSegments ?? 16);
    case 'bevel-box':
      return buildBevelBox({ size: part.size, bevel: part.bevel, segments: part.segments });
    case 'extrude-plate':
      return buildExtrudePlate({ contour: part.contour, thickness: part.thickness, bevel: part.bevel });
    case 'carapace-shell':
      return buildCarapaceShell({
        length: part.length,
        width: part.width,
        domeHeight: part.domeHeight,
        thickness: part.thickness,
        taperFront: part.taperFront,
        taperBack: part.taperBack,
        ridgeHeight: part.ridgeHeight,
        segmentsU: part.segmentsU,
        segmentsV: part.segmentsV,
      });
  }
}

export function buildProcMesh(recipe: ProcMeshRecipe): BuiltProcMesh {
  if (recipe.schema !== 'proc-mesh/1') {
    throw new Error(`Unsupported proc-mesh schema: ${String((recipe as unknown as Record<string, unknown>).schema)}`);
  }
  const group = new Group();
  group.name = recipe.name || 'proc_mesh';
  let vertexCount = 0;
  let triangleCount = 0;
  const partNames: string[] = [];

  for (const part of recipe.parts) {
    const geo = buildPartGeometry(part);
    const hasVertexColors = Boolean(geo.getAttribute('color'));
    const mat = new MeshStandardMaterial({
      color: part.material?.color ?? '#c8ccd4',
      roughness: part.material?.roughness ?? 0.72,
      metalness: part.material?.metalness ?? 0.1,
      emissive: part.material?.emissive ?? '#000000',
      vertexColors: hasVertexColors,
    });
    const mesh = new Mesh(geo, mat);
    mesh.name = part.id;
    if (part.materialZone) {
      mesh.userData.materialZone = part.materialZone;
    }
    if (part.position) mesh.position.set(part.position[0], part.position[1], part.position[2]);
    if (part.rotationDeg) {
      mesh.rotation.set(part.rotationDeg[0] * DEG, part.rotationDeg[1] * DEG, part.rotationDeg[2] * DEG);
    }
    if (part.scale) mesh.scale.set(part.scale[0], part.scale[1], part.scale[2]);
    group.add(mesh);

    const pos = geo.getAttribute('position');
    vertexCount += pos.count;
    triangleCount += geo.index ? Math.floor(geo.index.count / 3) : Math.floor(pos.count / 3);
    partNames.push(part.id);
  }

  return {
    group,
    vertexCount,
    triangleCount,
    partNames,
    dispose() {
      group.traverse((obj) => {
        if (obj instanceof Mesh) {
          obj.geometry.dispose();
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          for (const m of mats) m.dispose();
        }
      });
      group.clear();
    },
  };
}

export function exportProcMeshGLB(built: BuiltProcMesh): Promise<ArrayBuffer> {
  const exporter = new GLTFExporter();
  return new Promise((resolve, reject) => {
    exporter.parse(
      built.group,
      (res) => {
        if (res instanceof ArrayBuffer) resolve(res);
        else reject(new Error('Expected binary GLB output from GLTFExporter'));
      },
      (err) => reject(err),
      { binary: true },
    );
  });
}
