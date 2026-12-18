export {
  attachGrownPiecesToSpeciesPack,
  type AttachedGrownPiecesResult,
  type GrownPieceKind,
  type GrownPieceSpec,
} from './grown-pieces.js';

export {
  buildVertexNeighbors,
  computeSurfaceCombField,
  distPolyline,
  featureDistance,
  organicNoise3,
  poissonFeatures,
  smoothField,
  type PoissonFeature,
  type PoissonFeatureSet,
  type PoissonFeaturesOptions,
  type Vec3 as CoatVec3,
} from './coat-kit.js';

export {
  coatPatternConfigFromParams,
  createCoatPatternEvaluator,
  evaluateCritterPatternMasks,
  type CoatMarkingOverlays,
  type CoatMaskSample,
  type CoatPatternConfig,
  type CoatPatternEvaluator,
  type CoatPatternSurfaceInput,
  type EvaluatedCritterPatternMasks,
} from './patterns.js';

export {
  bakeCritterPatternRgba,
  createCritterPatternPreviewTexture,
  type BakedCritterPatternResult,
  type BakeCritterPatternInput,
  type PatternBakeMode,
} from './pattern-bake.js';
