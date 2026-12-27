/** A prop set as a module of the game has it: its definition with the assets of its props, and what these are made of. */
import { printJson } from './json-text.js';
import { localId, writtenOf, type KitDocument, type PropSetSpec, type PropSpec } from './model.js';
import { madeOf, modelOfProp } from './props.js';
import type { PictureSpec, VoxelModelSpec } from './voxel-model.js';

export interface PropSetFiles {
  id: string;
  /** Models to pack as cubes that break, each to the file of its asset. */
  objects: { asset: string; file: string; model: VoxelModelSpec }[];
  /** Models to bake into a mesh. */
  meshes: { asset: string; file: string; model: VoxelModelSpec }[];
  /** What the pictures of the objects show, each to the file of its asset. A mesh has its own baked in. */
  images: { asset: string; file: string; model: string; name: string; picture: PictureSpec }[];
  /** The text of the module's file: an entry for each asset, then the prop set. */
  text: string;
  /** Assets that props name and that are made elsewhere. */
  elsewhere: string[];
}

/** The images of an object's pictures, by what the game calls them; places that show the same share one. */
function imagesOf(asset: string, model: VoxelModelSpec, taken: Set<string>): Record<string, PropSetFiles['images'][number]> {
  const images: Record<string, PropSetFiles['images'][number]> = {};
  for (const [name, picture] of Object.entries(model.pictures ?? {})) {
    const shows = picture.shows ?? name;
    if (images[shows]) continue;
    const plain = `${asset}_${shows.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
    let id = plain;
    for (let more = 2; taken.has(id); more++) id = `${plain}_${more}`;
    taken.add(id);
    images[shows] = { asset: id, file: `objects/${id}.png`, model: model.id, name, picture };
  }
  return images;
}

/**
 * What a prop set becomes. Only props that the set has itself are in it: one it extends is a definition of its own.
 * `module` goes before the names of what stays behind in the file's module, where the set goes to another.
 */
export function propSetFiles(document: KitDocument, id?: string, module = ''): PropSetFiles {
  const set = id === undefined ? document.propSets[0] : document.propSets.find((one) => one.spec.id === id);
  if (!set) throw new Error(id === undefined ? 'there is no prop set in this file' : `there is no prop set "${id}" in this file`);
  const own = writtenOf(set) as PropSetSpec;
  const away = (name: string) => (module && !/[:/]/.test(name) ? `${module}:${name}` : name);
  const made = { objects: new Map<string, PropSetFiles['objects'][number]>(), meshes: new Map<string, PropSetFiles['meshes'][number]>() };
  const elsewhere = new Set<string>();
  const props: Record<string, PropSpec> = {};
  for (const [name, prop] of Object.entries(own.props ?? {})) {
    props[name] = prop;
    const kind = prop ? madeOf(prop) : null;
    if (kind !== 'object' && kind !== 'mesh') continue;
    const asset = localId(prop[kind]!);
    const model = modelOfProp(document, prop)?.spec;
    if (!model) {
      elsewhere.add(prop[kind]!);
      props[name] = { ...prop, [kind]: away(prop[kind]!) };
      continue;
    }
    // It is made beside the set, whatever module the source had it in.
    props[name] = { ...prop, [kind]: asset };
    if (kind === 'object') made.objects.set(asset, { asset, file: `objects/${asset}.cubeobject`, model });
    else made.meshes.set(asset, { asset, file: `meshes/props/${model.id}.glb`, model });
  }
  const [objects, meshes] = [[...made.objects.values()], [...made.meshes.values()]];
  const both = objects.find(({ asset }) => made.meshes.has(asset));
  if (both) throw new Error(`"${both.asset}" is the asset of an object and of a mesh; name the mesh ${both.asset}_model`);
  const extended = own.extends === undefined ? {} : { extends: Array.isArray(own.extends) ? own.extends.map(away) : away(own.extends) };
  const definition = { ...own, ...extended, ...(own.surfaces === undefined ? {} : { surfaces: away(own.surfaces) }), props };
  const taken = new Set([...objects, ...meshes].map(({ asset }) => asset));
  const shown = new Map(objects.map(({ asset, model }) => [asset, imagesOf(asset, model, taken)]));
  const images = [...shown.values()].flatMap((of) => Object.values(of));
  const picturesOf = (asset: string) => {
    const named = Object.entries(shown.get(asset)!).map(([shows, image]) => [shows, image.asset]);
    return named.length ? { pictures: Object.fromEntries(named) } : {};
  };
  const definitions = [
    ...images.map(({ asset, file }) => ({ type: 'asset', id: asset, media: 'image', file, sampling: 'linear' })),
    ...objects.map(({ asset, file }) => ({ type: 'asset', id: asset, media: 'cube_object', file, ...picturesOf(asset) })),
    ...meshes.map(({ asset, file }) => ({ type: 'asset', id: asset, media: 'mesh', file })),
    definition,
  ];
  return { id: set.spec.id, objects, meshes, images, text: `${printJson(definitions, '')}\n`, elsewhere: [...elsewhere].sort() };
}
