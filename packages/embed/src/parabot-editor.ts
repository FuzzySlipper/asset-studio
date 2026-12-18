import { defineParabotEditorElement } from '@asset-studio/editors';

defineParabotEditorElement();

export {
  AsParabotEditorElement,
  defineParabotEditorElement,
  mountParabotEditor,
  type ParabotEditorHandle,
  type ParabotEditorOptions,
} from '@asset-studio/editors';

export {
  assembleParabot,
  buildBuiltinClipsForParabot,
  createDefaultRecipe,
  exportParabotGLB,
  getFamilySpec,
  listFamilies,
  listJointStyles,
  listPalettePresets,
  loadBundledStarterKits,
  loadKitFromUrl,
  PartCatalog,
  randomizeRecipe,
  validateParabotGlb,
  validateParabotModel,
} from '@asset-studio/parabot';

export { CameraSyncGroup, CAMERA_PRESETS } from '@asset-studio/viewer-core';
