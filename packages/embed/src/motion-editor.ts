import { defineMotionEditorElement } from '@asset-studio/editors';

defineMotionEditorElement();

export {
  mountMotionEditor,
  AsMotionEditorElement,
  defineMotionEditorElement,
  type MotionEditorHandle,
  type MotionEditorOptions,
  type MotionEditorState,
  type MotionEditorTab,
} from '@asset-studio/editors';
export * from '@asset-studio/motion';
export { CameraSyncGroup, CAMERA_PRESETS } from '@asset-studio/viewer-core';
