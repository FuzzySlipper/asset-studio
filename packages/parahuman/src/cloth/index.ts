export { settleCloth, CLOTH_FABRICS, CLOTH_GARMENTS } from './settle';
export { openClothDevice } from './solver';
export type {
  ClothFabric,
  ClothFit,
  ClothPart,
  ClothPartReport,
  ClothScene,
  ClothSettleOptions,
  ClothSettleReport,
  ClothSettleResult,
  SettledGarment,
} from './types';
export { coverBody } from './tailoring';
export { SurfaceGrid, weldSurface, splitTriangles, subdivide, subdividePoints, vertexNormals, weldedNormals } from './geometry';
export type { HairStrips } from '../kernel/scalp-hair';
export { settleStrips, type HairSettleOptions, type HairSettleResult } from './hair';
