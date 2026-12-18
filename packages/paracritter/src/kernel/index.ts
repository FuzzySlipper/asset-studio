export * from './types.js';
export {
  CORE_CANONICAL_LANDMARKS,
  synthesizeCanonicalLandmarks,
  resolveCritterAnchors,
  type CoreCanonicalLandmarkId,
  type SynthesizeLandmarksInput,
  type SynthesizedLandmarksResult,
} from './landmarks.js';
export {
  registerSpeciesKernel,
  unregisterSpeciesKernel,
  hasSpeciesKernel,
  getSpeciesKernel,
  listSpeciesKernels,
  listRealSpeciesKernels,
  isRealSpeciesKernel,
  getSupportedParamsForSpecies,
  type SpeciesKernel,
  type SpeciesKernelCapabilities,
  type EvaluateCritterMorphOptions,
} from './species-kernel.js';
export { createSpeciesKernel } from './create-species-kernel.js';
