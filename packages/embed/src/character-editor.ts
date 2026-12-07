import { defineAllEditorElements } from '@asset-studio/editors';

defineAllEditorElements();

export * from '@asset-studio/editors';
export {
  initMpfbPacksFromUrl,
  registerMpfbPack,
  PRESETS,
  PARAMS,
  POSE_PRESETS,
  presetParams,
} from '@asset-studio/parahuman';
export { CameraSyncGroup, CAMERA_PRESETS } from '@asset-studio/viewer-core';
