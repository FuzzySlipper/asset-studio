/** Props of a `prop_set` as they stand in rooms: what each is made of, and where one may go. */
import { chance } from './relief.js';
import type { Size3 } from './grid.js';
import { isLocal, localId, type Anchor, type KitDocument, type Placed, type PropSetSpec, type PropSpec, type SurfaceSetSpec } from './model.js';
import { FACINGS, canStep, stepFrom, type Facing, type RoomPlan, type RoomScene } from './rooms.js';
import { modelScene, type SceneThing } from './scenes.js';
import { fits } from './themes.js';
import { setNamed } from './subject.js';
import { readBoxes, readModel, type ModelBody, type VoxelModelSpec } from './voxel-model.js';

export const ANCHORS: readonly Anchor[] = ['floor', 'wall', 'corner', 'alcove', 'ceiling'];

export type PropMade = 'shapes' | 'object' | 'mesh';

export function madeOf(prop: PropSpec): PropMade | null {
  return prop.shapes ? 'shapes' : prop.object !== undefined ? 'object' : prop.mesh !== undefined ? 'mesh' : null;
}

/** The id that a model has as an asset of a mesh. Cubes keep their own, as they are the model itself. */
export const meshId = (model: string): string => `${model}_model`;

/** The model that an asset is made of, where it is here: one of its name. An asset of another module is never made here. */
export function modelOfProp(document: KitDocument, prop: PropSpec): Placed<VoxelModelSpec> | null {
  const asset = prop.object ?? prop.mesh;
  if (typeof asset !== 'string' || !isLocal(document, asset)) return null;
  const id = localId(asset);
  const named = (name: string) => document.allModels.find((model) => model.spec.id === name) ?? null;
  return prop.mesh === undefined ? named(id) : id.endsWith('_model') ? (named(id.slice(0, -6)) ?? named(id)) : named(id);
}

/** The cubes of a prop with what they are of, or null where they are not here. */
export function bodyOfProp(document: KitDocument, set: PropSetSpec, id: string, cellMetres = 1): { body: ModelBody; set: SurfaceSetSpec | null; file?: string } | null {
  const prop = set.props[id];
  if (!prop) return null;
  if (prop.shapes) return { body: readBoxes(id, prop.shapes, 16, cellMetres), set: setNamed(document, set.surfaces ?? null) };
  const model = modelOfProp(document, prop);
  if (!model) return null;
  const body = readModel(model.spec);
  const remap = prop.object === undefined ? undefined : prop.materials;
  const scaled = prop.mesh !== undefined && prop.scale && prop.scale > 0 ? prop.scale : 1;
  return {
    body: { ...body, cube: body.cube * scaled, marks: remap ? body.marks.map((mark) => ({ ...mark, surface: remap[mark.surface] ?? mark.surface })) : body.marks },
    set: setNamed(document, model.spec.surfaces),
    file: document.files[model.file].path,
  };
}

export interface Stand {
  /** The cell to the north-west of those it covers. */
  at: readonly [number, number];
  /** Which way its back is. */
  side: Facing;
}

/** Cells from west to east and from north to south that a prop covers, with its back to a side. */
export function footprintOf(prop: PropSpec, side: Facing): [number, number] {
  const [wide, deep] = [0, 1].map((axis) => Math.max(1, Math.ceil(prop.footprint?.[axis] ?? 1)));
  return side === 'north' || side === 'south' ? [wide, deep] : [deep, wide];
}

const cellsOf = ({ at: [x, y] }: Stand, [wide, deep]: readonly [number, number]): [number, number][] =>
  Array.from({ length: wide * deep }, (_, one) => [x + (one % wide), y + Math.floor(one / wide)]);

/** Whether a prop may stand somewhere: on free cells of one room, with walls where its anchor asks for them. */
export function stands(plan: RoomPlan, prop: PropSpec, stand: Stand): boolean {
  const size = footprintOf(prop, stand.side);
  const cells = cellsOf(stand, size);
  const zone = (x: number, y: number) => plan.rows[y]?.[x] ?? '#';
  const open = (x: number, y: number) => zone(x, y) !== '#' && zone(x, y) !== plan.solid;
  if (!cells.every(([x, y]) => open(x, y) && zone(x, y) === zone(...stand.at))) return false;
  const [x0, y0] = stand.at;
  const inside = ([x, y]: [number, number]) => x >= x0 && x < x0 + size[0] && y >= y0 && y < y0 + size[1];
  // Whether a side of it is all wall.
  const walled = (side: Facing) => {
    const beyond = cells.filter(([x, y]) => !inside(stepFrom(x, y, side)));
    return beyond.every(([x, y]) => !canStep(plan, x, y, side) && !plan.doors.some((door) => isAt(door, x, y, side)));
  };
  if (cells.some(([x, y]) => FACINGS.some((side) => inside(stepFrom(x, y, side)) && !canStep(plan, x, y, side)))) return false;
  const turn = FACINGS.indexOf(stand.side);
  const [right, left] = [FACINGS[(turn + 1) % 4], FACINGS[(turn + 3) % 4]];
  const doorway = cells.some(([x, y]) => FACINGS.some((side) => plan.doors.some((door) => isAt(door, x, y, side))));
  if (doorway) return false;
  switch (prop.anchor ?? 'floor') {
    case 'wall':
      return walled(stand.side);
    case 'corner':
      return walled(stand.side) && (walled(right) || walled(left));
    case 'alcove':
      return walled(stand.side) && walled(right) && walled(left);
    default:
      return true;
  }
}

function isAt(door: { at: readonly [number, number]; side: Facing }, x: number, y: number, side: Facing): boolean {
  const [nx, ny] = stepFrom(x, y, side);
  const opposite = FACINGS[(FACINGS.indexOf(side) + 2) % 4];
  return (door.at[0] === x && door.at[1] === y && door.side === side) || (door.at[0] === nx && door.at[1] === ny && door.side === opposite);
}

/** Where one prop is shown: the place of the plan that is nearest to the one meant for its anchor. */
export function standFor(plan: RoomPlan, prop: PropSpec): Stand | null {
  const anchor = prop.anchor ?? 'floor';
  const meant = plan.stands[anchor === 'corner' || anchor === 'alcove' ? 'corner' : anchor === 'wall' ? 'wall' : 'floor'];
  const all = places(plan, prop);
  const away = ({ at: [x, y], side }: Stand) => Math.hypot(x - meant.at[0], y - meant.at[1]) + (side === meant.side ? 0 : 0.5);
  return all.sort((a, b) => away(a) - away(b))[0] ?? null;
}

function places(plan: RoomPlan, prop: PropSpec): Stand[] {
  const all: Stand[] = [];
  plan.rows.forEach((row, y) => [...row].forEach((_, x) => FACINGS.forEach((side) => stands(plan, prop, { at: [x, y], side }) && all.push({ at: [x, y], side }))));
  return all;
}

export interface Furnished {
  id: string;
  stand: Stand;
}

/** Furnishes the rooms with what fits some tags, by weight, spacing and clearance; a sketch of what a generator does, not the game's own. */
export function furnish(plan: RoomPlan, set: PropSetSpec, tags: readonly string[], seed: number, first?: Furnished): Furnished[] {
  const chosen = Object.entries(set.props).filter(([, prop]) => fits(prop, tags) && madeOf(prop));
  const placed: Furnished[] = first ? [first] : [];
  const open = [...plan.rows.join('')].filter((zone) => zone !== '#' && zone !== plan.solid).length;
  const most = Math.max(2, Math.round(open / 6));
  const total = chosen.reduce((sum, [, prop]) => sum + Math.max(0, prop.weight ?? 1), 0);
  if (!total) return placed;
  for (let turn = 0; turn < most * 4 && placed.length < most; turn += 1) {
    let left = chance(turn, seed, 1, 101) * total;
    const [id, prop] = chosen.find(([, one]) => (left -= Math.max(0, one.weight ?? 1)) < 0) ?? chosen[chosen.length - 1];
    const free = places(plan, prop).filter((stand) => placed.every((other) => apart(plan, set, { id, stand }, other)));
    if (free.length) placed.push({ id, stand: free[Math.floor(chance(turn, seed, 2, 103) * free.length)] });
  }
  return placed;
}

function apart(plan: RoomPlan, set: PropSetSpec, one: Furnished, other: Furnished): boolean {
  const [a, b] = [one, other].map(({ id, stand }) => ({ prop: set.props[id] ?? {}, at: stand.at, size: footprintOf(set.props[id] ?? {}, stand.side) }));
  // Between their nearest cells: 0 for one beside the other.
  const between = Math.max(...[0, 1].map((axis) => Math.max(a.at[axis] - (b.at[axis] + b.size[axis]), b.at[axis] - (a.at[axis] + a.size[axis]))));
  const least = Math.max(0, a.prop.clearance ?? 0, b.prop.clearance ?? 0, one.id === other.id ? (a.prop.spacing ?? 0) : 0);
  const [x, y] = plan.start.at;
  const onStart = x >= a.at[0] && x < a.at[0] + a.size[0] && y >= a.at[1] && y < a.at[1] + a.size[1];
  return between >= least && !onStart;
}

/** Where the origin of a prop is in a scene, in cubes from its corner, and how far it is turned. */
export function placeOfProp(scene: RoomScene, prop: PropSpec, body: ModelBody, stand: Stand, ceiling: number, thickness: number): { at: Size3; turnDeg: number } {
  const { resolution: r, corner } = scene;
  const [wide, deep] = footprintOf(prop, stand.side);
  const at: Size3 = [corner[0] + (stand.at[0] + wide / 2) * r, corner[1], corner[2] + (stand.at[1] + deep / 2) * r];
  const onWall = body.stands === 'wall';
  const anchor = prop.anchor ?? 'floor';
  const turnDeg = anchor === 'floor' && prop.yaw !== 'wall' ? 0 : FACINGS.indexOf(stand.side) * 90;
  if (onWall) {
    // Its origin is on the wall behind it.
    const [out, half] = [thickness, (axis: number) => (axis ? deep : wide) * (r / 2)];
    const back: Record<Facing, [number, number]> = { north: [0, -half(1) + out], south: [0, half(1) - out], west: [-half(0) + out, 0], east: [half(0) - out, 0] };
    at[0] += back[stand.side][0];
    at[2] += back[stand.side][1];
    at[1] += Math.min(ceiling * 0.55, 1.5 / scene.cubeMetres);
    return { at, turnDeg: FACINGS.indexOf(stand.side) * 90 };
  }
  if (body.stands === 'ceiling') at[1] += ceiling;
  const [x, y, z] = prop.shapes ? [0, 0, 0] : (prop.offset ?? [0, 0, 0]).map((metres) => (Number(metres) || 0) / scene.cubeMetres);
  return { at: [at[0] + x, at[1] + z, at[2] + y], turnDeg };
}

/** The scene of a prop, to stand in rooms. */
export function thingOf(document: KitDocument, set: PropSetSpec, id: string, worn: boolean, cellMetres: number): { scene: SceneThing['scene']; set: SurfaceSetSpec | null; body: ModelBody } | null {
  const made = bodyOfProp(document, set, id, cellMetres);
  if (!made || !made.body.grid.cells.some(Boolean)) return null;
  const mesh = set.props[id].mesh !== undefined;
  return { scene: modelScene(made.body, made.set, { worn: worn && !mesh, uncut: mesh, file: made.file }), set: made.set, body: made.body };
}
