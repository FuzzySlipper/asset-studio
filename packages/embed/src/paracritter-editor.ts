import { defineParacritterEditorElement } from '@asset-studio/editors';

defineParacritterEditorElement();

export {
  AsParacritterEditorElement,
  createParacritterEditorController,
  defineParacritterEditorElement,
  mountParacritterEditor,
  summarizeParacritterAudit,
  type ParacritterAuditMetricsSummary,
  type ParacritterEditorController,
  type ParacritterEditorHandle,
  type ParacritterEditorOptions,
  type ParacritterEditorTab,
  type ParacritterHornStyle,
  type ParacritterProofPair,
} from '@asset-studio/editors';

export {
  adoptCreatureGlb,
  auditCreatureGlb,
  auditLiveCritter,
  CANONICAL_TACK_SLOTS,
  CRITTER_PARAMS,
  createCritter,
  createCritterRecipe,
  createSpeciesKernel,
  evaluateCritterRecipe,
  getSpeciesKernel,
  initSpeciesPackFromUrl,
  initSpeciesPacksFromIndexUrl,
  isRealSpeciesKernel,
  listRealSpeciesKernels,
  listSpeciesKernels,
  packSpeciesPack,
  parseCritterRecipe,
  RECIPE_STREAMS,
  registerSpeciesKernel,
  registerSpeciesPack,
  registerSpeciesPackBundle,
  rerollCritterRecipe,
  serializeCritterRecipe,
  setRecipeOverride,
  setRecipeStreamLock,
  setRecipeTraitLock,
  unpackSpeciesPack,
  unregisterSpeciesKernel,
} from '@asset-studio/paracritter';

export { CameraSyncGroup, CAMERA_PRESETS } from '@asset-studio/viewer-core';
