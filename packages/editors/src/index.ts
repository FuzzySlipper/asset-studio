export * from './parahuman-editor.js';
export * from './mannequin-editor.js';

import { defineParahumanEditorElement } from './parahuman-editor.js';
import { defineMannequinEditorElement } from './mannequin-editor.js';

export function defineAllEditorElements(): void {
  defineParahumanEditorElement();
  defineMannequinEditorElement();
}
