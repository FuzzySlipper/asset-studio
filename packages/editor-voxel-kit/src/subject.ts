/** What of some files a program is asked to export or show: a model by its id, or a prop by its name. */
import { localId, type KitDocument, type Placed, type SurfaceSetSpec } from './model.js';
import { readBoxes, readModel, type ModelBody, type PlacedShape, type VoxelModelSpec } from './voxel-model.js';

export type Subject = { key: string; body: ModelBody; set: SurfaceSetSpec | null } & ({ model: Placed<VoxelModelSpec>; shape: null } | { model: null; shape: PlacedShape });

/** The set a model or a prop names; the only one there is where it names none. */
export function setNamed(document: KitDocument, surfaces: string | null): SurfaceSetSpec | null {
  if (surfaces === null) return document.sets[0]?.spec ?? null;
  return document.sets.find((set) => set.spec.id === localId(surfaces))?.spec ?? null;
}

export function subjectKeys(document: KitDocument): string[] {
  return [...document.models.map((model) => model.spec.id), ...document.shapes.map((shape) => shape.key)];
}

/** `cube` is metres across a cube, in place of what the file says. */
export function findSubject(document: KitDocument, key?: string, cube?: number): Subject {
  const model = key ? document.models.find((one) => one.spec.id === key) : document.models[0];
  if (model) return { key: model.spec.id, body: readModel(model.spec, cube), set: setNamed(document, model.spec.surfaces), model, shape: null };
  // The name alone will do; areas often have the same prop.
  const shape = key ? (document.shapes.find((one) => one.key === key) ?? document.shapes.find((one) => one.name === key)) : document.shapes[0];
  if (!shape) {
    const there = subjectKeys(document);
    throw new Error(key ? `no model or prop "${key}"; there are ${there.join(', ') || 'none'}` : 'the file has no voxel_model and no prop_shapes');
  }
  const body = readBoxes(shape.name, shape.boxes, shape.resolution, shape.cellMetres);
  return { key: shape.key, body: cube ? { ...body, cube } : body, set: setNamed(document, shape.surfaces), model: null, shape };
}
