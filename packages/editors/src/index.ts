export * from './parahuman-editor.js';
export * from './parabot-editor.js';
export * from './paracritter-editor.js';
export * from './mannequin-editor.js';
export * from './prefab-editor.js';
export * from './attachment-editor.js';
export * from './fx-editor.js';
export * from './motion-editor.js';
export * from './motion-arms-session.js';
export * from './motion-cloth-lab.js';
export * from './motion-fps-lab.js';
export * from './motion-workspace.js';
export * from './parahuman-recipe-loader.js';

import { defineParahumanEditorElement } from './parahuman-editor.js';
import { defineParabotEditorElement } from './parabot-editor.js';
import { defineParacritterEditorElement } from './paracritter-editor.js';
import { defineMannequinEditorElement } from './mannequin-editor.js';
import { definePrefabEditorElement } from './prefab-editor.js';
import { defineAttachmentEditorElement } from './attachment-editor.js';
import { defineFxEditorElement } from './fx-editor.js';
import { defineMotionEditorElement } from './motion-editor.js';

export function defineAllEditorElements(): void {
  defineParahumanEditorElement();
  defineParabotEditorElement();
  defineParacritterEditorElement();
  defineMannequinEditorElement();
  definePrefabEditorElement();
  defineAttachmentEditorElement();
  defineFxEditorElement();
  defineMotionEditorElement();
}
