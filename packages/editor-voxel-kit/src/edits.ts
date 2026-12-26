/** Changes to the files of a kit, each giving new texts that differ from the old ones only where the change is. */
import { nodeAt, parseJsonText, removeJson, renameJsonKey, setJson, type JsonPath } from './json-text.js';
import { writtenIn, writtenOf, type KitDocument, type KitFile, type LayerSpec, type Placed, type ReliefSpec, type SurfaceSetSpec, type VoxelKitSpec } from './model.js';

export function edited(document: KitDocument, file: number, edit: (text: string) => string): KitFile[] {
  return document.files.map((one, index) => {
    if (index !== file) return one;
    const text = edit(one.text);
    return text === one.text ? one : { ...one, text };
  });
}

/** Sets rows of text one by one where as many are there, so that only the lines that changed are touched. */
function setRows(text: string, path: JsonPath, rows: readonly string[]): string {
  if (nodeAt(parseJsonText(text), path)?.items?.length !== rows.length) return setJson(text, path, rows);
  return rows.reduce((so, row, index) => setJson(so, [...path, index], row), text);
}

/** Whether a name can be an id: small letters, digits and underscores, a letter first. */
export function isId(name: string): boolean {
  return /^[a-z][a-z0-9_]*$/.test(name);
}

/** A name like `base` that nothing in `taken` has. */
export function freeName(base: string, taken: Record<string, unknown> | undefined): string {
  if (!taken || !(base in taken)) return base;
  const stem = base.replace(/_\d+$/, '');
  for (let number = 2; ; number += 1) if (!(`${stem}_${number}` in taken)) return `${stem}_${number}`;
}

/** Writes a relief, new or changed. Fields the lab does not know stay. */
export function putRelief(document: KitDocument, of: Placed<SurfaceSetSpec>, id: string, relief: ReliefSpec): KitFile[] {
  const set = writtenIn(of, 'reliefs', id);
  return edited(document, set.file, (text) => {
    const at = [...set.path, 'reliefs'];
    const { reliefs } = writtenOf(set);
    const was = reliefs?.[id];
    const spec = { picture: relief.picture, ...(relief.border ? { border: relief.border } : {}), ...(relief.wear ? { wear: relief.wear } : {}) };
    if (!reliefs) return setJson(text, at, { [id]: spec }, { before: 'surfaces' });
    if (!was) return setJson(text, [...at, id], spec);
    let so = setRows(text, [...at, id, 'picture'], relief.picture);
    for (const field of ['border', 'wear'] as const) {
      const value = relief[field] ?? 0;
      if (value !== (was[field] ?? 0)) so = value ? setJson(so, [...at, id, field], value) : removeJson(so, [...at, id, field]);
    }
    return so;
  });
}

/** Takes a relief away, and from the surfaces that had it. */
export function removeRelief(document: KitDocument, of: Placed<SurfaceSetSpec>, id: string): KitFile[] {
  const set = writtenIn(of, 'reliefs', id);
  return edited(document, set.file, (text) => {
    const last = Object.keys(writtenOf(set).reliefs ?? {}).every((name) => name === id);
    const without = removeJson(text, last ? [...set.path, 'reliefs'] : [...set.path, 'reliefs', id]);
    return wearing(set, id).reduce((so, surface) => removeJson(so, [...set.path, 'surfaces', surface, 'relief']), without);
  });
}

export function renameRelief(document: KitDocument, of: Placed<SurfaceSetSpec>, id: string, name: string): KitFile[] {
  const set = writtenIn(of, 'reliefs', id);
  if (of.spec.reliefs?.[name]) throw new Error(`the set already has a relief "${name}"`);
  return edited(document, set.file, (text) =>
    wearing(set, id).reduce(
      (so, surface) => setJson(so, [...set.path, 'surfaces', surface, 'relief'], name),
      renameJsonKey(text, [...set.path, 'reliefs', id], name),
    ),
  );
}

function wearing(set: Placed<SurfaceSetSpec>, relief: string): string[] {
  const surfaces = writtenOf(set).surfaces ?? {};
  return Object.keys(surfaces).filter((name) => surfaces[name].relief === relief);
}

/**
 * Gives a surface a relief by name, or none. With `worn`, what the surface wears to takes the same: the Engine carries a
 * patch on only between materials of equal relief, so a worn cube without it would break the plate it is on.
 */
export function assignRelief(document: KitDocument, set: Placed<SurfaceSetSpec>, surface: string, relief: string | null, worn = true): KitFile[] {
  const to = set.spec.surfaces[surface]?.worn;
  const names = worn && to && to !== surface && set.spec.surfaces[to] ? [surface, to] : [surface];
  return names.reduce((files, name) => {
    const { file, path } = writtenIn(set, 'surfaces', name);
    const at = [...path, 'surfaces', name, 'relief'];
    return edited({ ...document, files }, file, (text) => (relief === null ? removeJson(text, at) : setJson(text, at, relief)));
  }, document.files);
}

export function putPieceRows(document: KitDocument, of: Placed<VoxelKitSpec>, piece: string, rows: readonly string[]): KitFile[] {
  const kit = writtenIn(of, 'pieces', piece);
  return edited(document, kit.file, (text) => setRows(text, [...kit.path, 'pieces', piece, 'rows'], rows));
}

/** What a mark of a piece's legend stands for, new or changed. */
export function putLegend(document: KitDocument, of: Placed<VoxelKitSpec>, piece: string, mark: string, layers: readonly LayerSpec[]): KitFile[] {
  const kit = writtenIn(of, 'pieces', piece);
  return edited(document, kit.file, (text) => setJson(text, [...kit.path, 'pieces', piece, 'legend', mark], layers, { flat: true }));
}

export function removeLegend(document: KitDocument, of: Placed<VoxelKitSpec>, piece: string, mark: string): KitFile[] {
  const kit = writtenIn(of, 'pieces', piece);
  return edited(document, kit.file, (text) => removeJson(text, [...kit.path, 'pieces', piece, 'legend', mark]));
}
