/** Changes to models and props, each giving new texts that differ from the old ones only where the change is. */
import { printJson, removeJson, setJson, setJsonList } from './json-text.js';
import { localId, type KitDocument, type KitFile, type Placed, type PropSpec } from './model.js';
import { meshId, modelOfProp } from './props.js';
import { BODY, DEFAULT_CUBE, entryOf, isObject, legendEntry, writeLayers, type BoxSpec, type ClipSpec, type LampSpec, type LegendEntry, type ModelBody, type PartSpec, type PictureSpec, type PlacedShape, type VoxelModelSpec } from './voxel-model.js';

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

/** What new fields of a model stand before. */
const BEFORE: Partial<Record<keyof VoxelModelSpec, string>> = { cube: 'size', name: 'surfaces', stands: 'legend' };

/** A model drawn anew with what is placed among its cubes, after a change that moves all of it. */
export function putBody(document: KitDocument, model: Placed<VoxelModelSpec>, body: ModelBody): KitFile[] {
  const { spec } = model;
  let files = putCubes(document, model, body);
  const put = <K extends keyof VoxelModelSpec>(field: K, value: VoxelModelSpec[K] | undefined): void => {
    if (JSON.stringify(value) !== JSON.stringify(spec[field])) files = putField({ ...document, files }, model, field, value);
  };
  if (body.cube !== (spec.cube ?? DEFAULT_CUBE)) put('cube', body.cube);
  if ((body.stands ?? 'floor') !== (spec.stands ?? 'floor')) put('stands', body.stands === 'floor' ? undefined : body.stands);
  if (spec.parts) put('parts', body.parts);
  if (spec.lamps) put('lamps', body.lamps);
  return files;
}

/** One field of a model, taken away where the value is undefined. */
export function putField<K extends keyof VoxelModelSpec>(document: KitDocument, model: Placed<VoxelModelSpec>, field: K, value: VoxelModelSpec[K] | undefined): KitFile[] {
  return edited(document, model.file, (text) =>
    value === undefined ? removeJson(text, [...model.path, field]) : setJson(text, [...model.path, field], value, { before: BEFORE[field] }),
  );
}

/**
 * The file more models may go in: one the game never reads, as it has nothing but models, and prop sets made of them.
 * A file with nothing but prop sets may be the game's own if they are of boxes, so it is one only without any. -1 for none.
 */
export function modelFile(document: KitDocument): number {
  return document.files.findIndex((file, at) => {
    if (file.readonly) return false;
    const read = JSON.parse(file.text.replace(/^\uFEFF/, '')) as unknown;
    const types = (Array.isArray(read) ? read : [read]).map((one: { type?: unknown } | null) => one?.type);
    if (!types.every((type) => type === 'voxel_model' || type === 'prop_set')) return false;
    return types.includes('voxel_model') || !types.length || (at === 0 && !document.shapes.length);
  });
}

/** Another id for a model, also where props of any file that may be written are made of it. */
export function renameModel(document: KitDocument, model: Placed<VoxelModelSpec>, id: string): KitFile[] {
  const files = putField(document, model, 'id', id);
  const was = model.spec.id;
  return files.map((file) => {
    if (file.readonly) return file;
    const root = JSON.parse(file.text.replace(/^\uFEFF/, '')) as unknown;
    let { text } = file;
    (Array.isArray(root) ? root : [root]).forEach((definition: unknown, index) => {
      if (!isObject(definition) || definition.type !== 'prop_set' || !isObject(definition.props)) return;
      for (const [name, prop] of Object.entries(definition.props)) {
        const made = isObject(prop) ? (['object', 'mesh'] as const).find((field) => typeof prop[field] === 'string') : undefined;
        if (!made || modelOfProp(document, prop as PropSpec) !== model) continue;
        const asset = (prop as PropSpec)[made]!;
        const old = localId(asset);
        const now = asset.slice(0, asset.length - old.length) + (made === 'mesh' && old === meshId(was) ? meshId(id) : id);
        text = setJson(text, [...(Array.isArray(root) ? [index] : []), 'props', name, made], now);
      }
    });
    return withText(file, text);
  });
}

/** What a mark stands for, or null to take it out of the legend. */
export function putMark(document: KitDocument, model: Placed<VoxelModelSpec>, mark: string, entry: LegendEntry | null): KitFile[] {
  const at = [...model.path, 'legend', mark];
  return edited(document, model.file, (text) => (entry ? setJson(text, at, entryOf(entry), { flat: true }) : removeJson(text, at)));
}

/** A mark of another part. Where the old one has no cubes then, what the model says of it is said of the new one. */
export function putPart(document: KitDocument, model: Placed<VoxelModelSpec>, mark: string, part: string): KitFile[] {
  const { legend, parts, clips } = model.spec;
  const entry = legendEntry(legend[mark]);
  const was = entry.part ?? BODY;
  let files = putMark(document, model, mark, { ...entry, part });
  const others = Object.entries(legend).some(([other, one]) => other !== mark && (legendEntry(one).part ?? BODY) === was);
  if (was === part || was === BODY || part === BODY || others || (isObject(parts) && parts[part])) return files;
  const named = (name: string) => (name === was ? part : name);
  const put = <K extends 'parts' | 'clips'>(field: K, value: VoxelModelSpec[K]): void => {
    if (JSON.stringify(value) !== JSON.stringify(model.spec[field])) files = putField({ ...document, files }, model, field, value);
  };
  // What a file has wrong stays as it is.
  if (isObject(parts)) put('parts', Object.fromEntries(Object.entries(parts).map(([name, one]) => [named(name), one?.parent ? { ...one, parent: named(one.parent) } : one])));
  if (isObject(clips)) {
    const moved = (clip: ClipSpec): ClipSpec => (!Array.isArray(clip?.motions) ? clip : { ...clip, motions: clip.motions.map((motion) => (motion?.part ? { ...motion, part: named(motion.part) } : motion)) });
    put('clips', Object.fromEntries(Object.entries(clips).map(([name, clip]) => [name, moved(clip)])));
  }
  return files;
}

/** An entry of the model's `parts`, `clips`, `lamps` or `pictures`, or undefined to take it away, with the field once it is empty. */
export function putNamed(document: KitDocument, model: Placed<VoxelModelSpec>, field: 'parts' | 'clips' | 'lamps' | 'pictures', name: string, value: PartSpec | ClipSpec | LampSpec | PictureSpec | undefined): KitFile[] {
  const given = model.spec[field];
  const there = isObject(given) ? given : null;
  return edited(document, model.file, (text) => {
    if (value !== undefined) return there ? setJson(text, [...model.path, field, name], value, { flat: field !== 'clips' }) : setJson(text, [...model.path, field], { [name]: value });
    return removeJson(text, [...model.path, field, ...(Object.keys(there ?? {}).every((one) => one === name) ? [] : [name])]);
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
  if (beside.ofSet) return edited(document, beside.file, (text) => setJson(text, [...beside.path.slice(0, -2), name], { shapes: boxes }));
  return edited(document, beside.file, (text) => setJson(text, [...beside.path.slice(0, -1), name], boxes));
}

export function removeShape(document: KitDocument, shape: PlacedShape): KitFile[] {
  return edited(document, shape.file, (text) => removeJson(text, shape.ofSet ? shape.path.slice(0, -1) : shape.path));
}

/** What the legend has at a mark; null where it is free. */
export function markOf(model: VoxelModelSpec, mark: string): LegendEntry | null {
  return model.legend[mark] === undefined ? null : legendEntry(model.legend[mark]);
}

/** The way from the folder of one file to another, for paths that share a start. */
export function relativePath(from: string, to: string): string {
  const [a, b] = [from.split('/').slice(0, -1), to.split('/')];
  let same = 0;
  while (same < a.length && same < b.length - 1 && a[same] === b[same]) same += 1;
  return [...a.slice(same).map(() => '..'), ...b.slice(same)].join('/');
}
