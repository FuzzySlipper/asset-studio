/** Changes to themes, tilesets and prop sets, each giving new texts that differ from the old ones only where the change is. */
import { edited } from './edits.js';
import { printJson, removeJson, renameJsonKey, setJson, setJsonList } from './json-text.js';
import { writtenIn, writtenOf, type KitDocument, type KitFile, type Placed, type PropSetSpec, type PropSpec, type StyleSpec, type ThemeSpec, type TilesetSpec, type VoxelKitSpec } from './model.js';

const isBlank = (value: unknown): boolean =>
  value === undefined || value === '' || (Array.isArray(value) && !value.length) || (typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every((one) => one === undefined || one === ''));

/** Changes the fields of an object that are not as they were. Blank ones go. */
function putFields(text: string, path: readonly (string | number)[], was: Record<string, unknown>, now: Record<string, unknown>): string {
  return Object.entries(now).reduce((so, [field, value]) => {
    if (JSON.stringify(value) === JSON.stringify(was[field])) return so;
    if (isBlank(value)) return removeJson(so, [...path, field]);
    return setJson(so, [...path, field], JSON.parse(JSON.stringify(value)), { flat: isShort(value) });
  }, text);
}

const isShort = (value: unknown): boolean => JSON.stringify(value).length < 100;

/** Some fields of a theme, or all of a new one. */
export function putTheme(document: KitDocument, of: Placed<VoxelKitSpec>, id: string, change: Partial<ThemeSpec>): KitFile[] {
  const kit = writtenIn(of, 'themes', id);
  const { themes } = writtenOf(kit);
  return edited(document, kit.file, (text) => {
    if (!themes) return setJson(text, [...kit.path, 'themes'], { [id]: { roles: {}, ...change } });
    if (!themes[id]) return setJson(text, [...kit.path, 'themes', id], { roles: {}, ...change });
    const { roles, ...others } = change;
    const at = [...kit.path, 'themes', id];
    const so = putFields(text, at, themes[id] as unknown as Record<string, unknown>, others);
    // Roles have to be there, also when none is left.
    return roles ? setJson(so, [...at, 'roles'], roles) : so;
  });
}

export function removeTheme(document: KitDocument, of: Placed<VoxelKitSpec>, id: string): KitFile[] {
  const kit = writtenIn(of, 'themes', id);
  const last = Object.keys(writtenOf(kit).themes ?? {}).every((one) => one === id);
  return edited(document, kit.file, (text) => removeJson(text, last ? [...kit.path, 'themes'] : [...kit.path, 'themes', id]));
}

export function renameTheme(document: KitDocument, of: Placed<VoxelKitSpec>, id: string, name: string): KitFile[] {
  const kit = writtenIn(of, 'themes', id);
  return edited(document, kit.file, (text) => renameJsonKey(text, [...kit.path, 'themes', id], name));
}

/** A style under a name that the kit has not yet. */
export function addStyle(document: KitDocument, kit: Placed<VoxelKitSpec>, id: string, style: StyleSpec): KitFile[] {
  return edited(document, kit.file, (text) =>
    writtenOf(kit).styles ? setJson(text, [...kit.path, 'styles', id], style) : setJson(text, [...kit.path, 'styles'], { [id]: style }),
  );
}

export function putTileset(document: KitDocument, tileset: Placed<TilesetSpec>, change: Partial<TilesetSpec>): KitFile[] {
  return edited(document, tileset.file, (text) => {
    const written = writtenOf(tileset) as Record<string, unknown>;
    // What of `surfaces` or `door` it has from another stays there.
    const own = Object.fromEntries(
      Object.entries(change).map(([field, value]) => {
        if (!tileset.parents?.length || (field !== 'surfaces' && field !== 'door')) return [field, value];
        const [was, now] = [(tileset.spec[field] ?? {}) as Record<string, unknown>, (value ?? {}) as Record<string, unknown>];
        const changed = Object.fromEntries(Object.entries(now).filter(([name, one]) => one !== was[name]));
        return [field, { ...(written[field] as object | undefined), ...changed }];
      }),
    );
    return putFields(text, tileset.path, written, own);
  });
}

/** Another definition at the end of the file that is worked on, or after the one it is like. */
export function addDefinition(document: KitDocument, spec: { type: string; id: string }, after?: Placed<unknown>): KitFile[] {
  return edited(document, 0, (text) => {
    const root = JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;
    if (!Array.isArray(root)) return `${printJson([root, spec], '')}\n`;
    if (!root.length) return `${printJson([spec], '')}\n`;
    const items = root.slice();
    items.splice(after ? Number(after.path[0]) + 1 : items.length, 0, spec);
    return setJsonList(text, [], items);
  });
}

export function removeDefinition(document: KitDocument, one: Placed<unknown>): KitFile[] {
  return edited(document, one.file, (text) => {
    const root = JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;
    return Array.isArray(root) ? setJsonList(text, [], root.filter((_, index) => index !== one.path[0])) : '[]\n';
  });
}

export function putProp(document: KitDocument, of: Placed<PropSetSpec>, id: string, change: Partial<PropSpec>): KitFile[] {
  const set = writtenIn(of, 'props', id);
  const { props } = writtenOf(set);
  return edited(document, set.file, (text) => {
    if (!props) return setJson(text, [...set.path, 'props'], { [id]: change });
    if (!props[id]) return setJson(text, [...set.path, 'props', id], change, { flat: isShort(change) });
    return putFields(text, [...set.path, 'props', id], props[id] as unknown as Record<string, unknown>, change);
  });
}

export function removeProp(document: KitDocument, of: Placed<PropSetSpec>, id: string): KitFile[] {
  const set = writtenIn(of, 'props', id);
  return edited(document, set.file, (text) => removeJson(text, [...set.path, 'props', id]));
}

export function renameProp(document: KitDocument, of: Placed<PropSetSpec>, id: string, name: string): KitFile[] {
  const set = writtenIn(of, 'props', id);
  return edited(document, set.file, (text) => renameJsonKey(text, [...set.path, 'props', id], name));
}

/** The name or the surfaces of a prop set. */
export function putPropSet(document: KitDocument, set: Placed<PropSetSpec>, change: Partial<Pick<PropSetSpec, 'name' | 'surfaces'>>): KitFile[] {
  return edited(document, set.file, (text) => putFields(text, set.path, writtenOf(set) as Record<string, unknown>, change));
}
