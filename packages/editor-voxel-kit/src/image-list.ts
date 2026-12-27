/** The images there are to choose from, as the fields of a tab suggest them. */
import { fill, h } from './dom.js';
import type { LabContext } from './lab.js';
import { relativePath } from './model-edits.js';

export function imageList(lab: LabContext, file: () => number): { id: string; element: HTMLDataListElement; fill: () => void } {
  const element = h('datalist', { id: `as-vk-images-${Math.random().toString(36).slice(2)}` });
  return {
    id: element.id,
    element,
    fill: () => {
      void lab.images().then((paths) => {
        const from = lab.document.files[file()]?.path;
        if (from !== undefined) fill(element, paths.map((path) => h('option', { value: relativePath(from, path) })));
      });
    },
  };
}
