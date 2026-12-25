/** Changes to models and props, each giving new texts that differ from the old ones only where the change is. */
import { printJson, removeJson, setJson, setJsonList } from './json-text.js';
import type { KitDocument, KitFile, Placed } from './model.js';
import { legendEntry, writeLayers, type BoxSpec, type ClipSpec, type ModelBody, type PartSpec, type PlacedShape, type VoxelModelSpec } from './voxel-model.js';

function edited(document: KitDocument, file: number, edit: (text: string) => string): KitFile[] {
  return document.files.map((one, index) => (index === file ? withText(one, edit(one.text)) : one));
}

const withText = (file: KitFile, text: string): KitFile => (text === file.text ? file : { ...file, text });

/** Draws a model anew: its layers, and its size where that is another. */
export function putCubes(document: KitDocument, model: Placed<VoxelModelSpec>, body: ModelBody): KitFile[] {
  return edited(document, model.file, (text) => {
    const { path, spec } = model;
    const [width, height, depth] = body.grid.size;
    const [x, y, z] = body.corner;
    let so = setJson(text, [...path, 'size'], [width, depth, height], { flat: true });
    const plain = x === -Math.floor(width / 2) && z === -Math.floor(depth / 2) && y === 0;
    if (!plain || spec.min) so = plain ? removeJson(so, [...path, 'min']) : setJson(so, [...path, 'min'], [x, z, y], { flat: true, before: 'legend' });
    return setJsonList(so, [...path, 'layers'], writeLayers(body.grid, body.marks));
  });
}

/** One field of a model, taken away where the value is undefined. */
export function putField<K extends keyof VoxelModelSpec>(document: KitDocument, model: Placed<VoxelModelSpec>, field: K, value: VoxelModelSpec[K] | undefined): KitFile[] {
  return edited(document, model.file, (text) =>
    value === undefined ? removeJson(text, [...model.path, field]) : setJson(text, [...model.path, field], value, { before: field === 'cube' ? 'size' : field === 'name' ? 'surfaces' : undefined }),
  );
}

/** What a mark stands for, or null to take it out of the legend. */
export function putMark(document: KitDocument, model: Placed<VoxelModelSpec>, mark: string, entry: { surface: string; part?: string } | null): KitFile[] {
  const at = [...model.path, 'legend', mark];
  return edited(document, model.file, (text) => (entry ? setJson(text, at, entry.part ? { surface: entry.surface, part: entry.part } : entry.surface, { flat: true }) : removeJson(text, at)));
}

/** An entry of the model's `parts` or `clips`, or undefined to take it away, with the field once it is empty. */
export function putNamed(document: KitDocument, model: Placed<VoxelModelSpec>, field: 'parts' | 'clips', name: string, value: PartSpec | ClipSpec | undefined): KitFile[] {
  const there = model.spec[field] ?? {};
  return edited(document, model.file, (text) => {
    if (value !== undefined) return model.spec[field] ? setJson(text, [...model.path, field, name], value, { flat: field === 'parts' }) : setJson(text, [...model.path, field], { [name]: value });
    return removeJson(text, [...model.path, field, ...(Object.keys(there).every((one) => one === name) ? [] : [name])]);
  });
}

/** Another model at the end of a file, or after the one it is like. */
export function addModel(document: KitDocument, file: number, spec: VoxelModelSpec, after?: Placed<VoxelModelSpec>): KitFile[] {
  return edited(document, file, (text) => {
    const root = JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;
    // One definition alone becomes the first of a list.
    if (!Array.isArray(root)) return `${printJson([root, spec], '')}\n`;
    if (!root.length) return `${printJson([spec], '')}\n`;
    const items = root.slice();
    items.splice(after ? Number(after.path[0]) + 1 : items.length, 0, spec);
    return setJsonList(text, [], items);
  });
}

export function removeModel(document: KitDocument, model: Placed<VoxelModelSpec>): KitFile[] {
  return edited(document, model.file, (text) => {
    const root = JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;
    return Array.isArray(root) ? setJsonList(text, [], root.filter((_, index) => index !== model.path[0])) : '[]\n';
  });
}

/** The boxes of a prop. Those that stay the same keep their text. */
export function putBoxes(document: KitDocument, shape: PlacedShape, boxes: readonly BoxSpec[]): KitFile[] {
  return edited(document, shape.file, (text) => setJsonList(text, shape.path, boxes));
}

/** Another prop beside one, under a name nothing there has yet. */
export function addShape(document: KitDocument, beside: PlacedShape, name: string, boxes: readonly BoxSpec[]): KitFile[] {
  return edited(document, beside.file, (text) => setJson(text, [...beside.path.slice(0, -1), name], boxes));
}

export function removeShape(document: KitDocument, shape: PlacedShape): KitFile[] {
  return edited(document, shape.file, (text) => removeJson(text, shape.path));
}

/** What the legend has at a mark; null where it is free. */
export function markOf(model: VoxelModelSpec, mark: string): { surface: string; part?: string } | null {
  return model.legend[mark] === undefined ? null : legendEntry(model.legend[mark]);
}

/** The way from the folder of one file to another, for paths that share a start. */
export function relativePath(from: string, to: string): string {
  const [a, b] = [from.split('/').slice(0, -1), to.split('/')];
  let same = 0;
  while (same < a.length && same < b.length - 1 && a[same] === b[same]) same += 1;
  return [...a.slice(same).map(() => '..'), ...b.slice(same)].join('/');
}
