import type { ClothConstraintsSpec } from '../kernel/cloth-constraints';

export type ClothFabric = 'tailored' | 'linen' | 'cotton' | 'wool' | 'leather' | 'silk';

/** `loose` cuts the cloth larger than the drape so it folds. `fitted` keeps the pattern's own shape. */
export type ClothFit = 'loose' | 'fitted';

export interface ClothPart {
  name: string;
  garmentName: string;
  vertStart: number;
  vertCount: number;
  triStart: number;
  triCount: number;
  clothConstraints?: ClothConstraintsSpec;
}

/** One posed character: skin, garments and hardware in a single mesh, metres, Y up, facing +Z,
 * with the pelvis over the origin. */
export interface ClothScene {
  positions: Float32Array;
  indices: Uint32Array;
  parts: ClothPart[];
  /** Complete skin, for scenes whose own skin has been cut away under the clothes. */
  body?: { positions: Float32Array; indices: Uint32Array };
}

export interface ClothSettleOptions {
  fit?: ClothFit;
  fabric?: ClothFabric;
  /** Scales the spare cloth of a loose fit. 1 is the tuned amount. */
  looseness?: number;
  steps?: number;
  iterations?: number;
  damping?: number;
  strainDamping?: number;
  /** Springs that hold a fitted bodice to its cut, N/m. */
  bodiceSpring?: number;
  /** Fraction of the garment height over which those springs fade out. */
  bodiceFeather?: number;
  layerClearanceMm?: number;
  preserveFolds?: boolean;
  foldStiffness?: number;
  tackStiffness?: number;
}

export interface ClothPartReport {
  name: string;
  garmentName: string;
  layerOrder: number;
  verts: number;
  simVerts: number;
  tris: number;
  collapsedTriangles: number;
  weldedSeams: number;
  blockedFoldWelds: number;
  foldHinges: number;
  tacks: number;
  bodiceSprings: number;
  pinned: number;
  /** How many times the garment mesh was split in four before the solve. */
  subdivisions: number;
}

export interface ClothSettleReport {
  device: string;
  solver: string;
  fit: ClothFit;
  fabric: ClothFabric;
  looseness: number;
  steps: number;
  iterations: number;
  clothVerts: number;
  clothTris: number;
  meanEdgeMm: number;
  weldedSeams: number;
  blockedFoldWelds: number;
  foldHinges: number;
  tackConstraints: number;
  bodiceSprings: number;
  layerPenetrationsBefore: number;
  layerPenetrationsAfter: number;
  layerMaxPenMmBefore: number;
  layerMaxPenMmAfter: number;
  edgeP99After: number;
  bodyMaxDepthMm: number;
  droppedContacts: number;
  capsUpdated: number;
  simSeconds: number;
  parts: ClothPartReport[];
}

export interface SettledGarment {
  /** Settled positions: the garment's own vertices first, then those added by each split. */
  positions: Float32Array;
  subdivisions: number;
}

export interface ClothSettleResult {
  garments: Record<string, SettledGarment>;
  report: ClothSettleReport;
}
