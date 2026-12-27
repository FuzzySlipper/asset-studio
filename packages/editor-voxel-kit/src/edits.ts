/** Changes to the files of a kit, each giving new texts that differ from the old ones only where the change is. */
import { nodeAt, parseJsonText, removeJson, renameJsonKey, setJson, setJsonList, type JsonPath } from './json-text.js';
import { writtenIn, writtenOf, type KitDocument, type KitFile, type LayerSpec, type PieceSpec, type Placed, type ReliefSpec, type SurfaceSetSpec, type SurfaceSpec, type VoxelKitSpec } from './model.js';
import { VIEW_NAMES, soundReferences, type ReferencesSpec } from './references.js';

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

/** A piece, new or in place of the one of that name. */
export function putPiece(document: KitDocument, of: Placed<VoxelKitSpec>, id: string, piece: PieceSpec): KitFile[] {
  const kit = writtenIn(of, 'pieces', id);
  const written = writtenOf(kit).pieces;
  return edited(document, kit.file, (text) => (written ? setJson(text, [...kit.path, 'pieces', id], piece) : setJson(text, [...kit.path, 'pieces'], { [id]: piece })));
}

/** A surface that shows a picture, with the asset that is the picture, which goes before the definitions of the set's file. */
export function putTexturedSurface(document: KitDocument, of: Placed<SurfaceSetSpec>, name: string, surface: SurfaceSpec, asset: { id: string } & Record<string, unknown>): KitFile[] {
  const set = writtenIn(of, 'surfaces', name);
  const written = writtenOf(set).surfaces;
  if (document.files[set.file].readonly) throw new Error(`the surface set ${of.spec.id} is in another folder, ${document.files[set.file].path}, which is not written from here`);
  return edited(document, set.file, (text) => {
    const so = written ? setJson(text, [...set.path, 'surfaces', name], surface) : setJson(text, [...set.path, 'surfaces'], { [name]: surface });
    const root = JSON.parse(so.replace(/^\uFEFF/, '')) as unknown;
    if (!Array.isArray(root)) throw new Error(`${document.files[set.file].path} holds one definition only, so the texture has no place in it; make it a list`);
    const there = root.findIndex((one) => isEntry(one) && one.type === 'asset' && one.id === asset.id);
    return setJsonList(so, [], there < 0 ? [asset, ...root] : root.map((one, at) => (at === there ? asset : one)));
  });
}

const isEntry = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** What a piece is drawn after. */
export function pieceReferences({ references }: KitDocument, kit: string, piece: string): ReferencesSpec {
  return soundReferences(references?.pieces[`${kit}/${piece}`]);
}

/** Keeps what a piece is drawn after, or forgets it where no view is left. The files are as they were where there is none for it. */
export function putPieceReferences(document: KitDocument, kit: string, piece: string, spec: ReferencesSpec): KitFile[] {
  const { references } = document;
  if (!references) return document.files;
  return edited(document, references.file, (text) => {
    const at = ['pieces', `${kit}/${piece}`];
    if (!VIEW_NAMES.some((name) => spec.views[name])) return removeJson(text, at);
    return setJson('pieces' in (JSON.parse(text) as object) ? text : setJson(text, ['pieces'], {}), at, spec);
  });
}
