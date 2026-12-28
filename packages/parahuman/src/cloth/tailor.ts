import { between, drawIn, followSkin, giveWay, keepOver, PER, raiseArms, roomToRaise, swingArms, tuckUnder, type Skinned } from './follow';
import { BufferAttribute, BufferGeometry, Matrix4, SkinnedMesh, Vector3, type Mesh } from 'three';
import type { HumanMaterials } from '../palette';
import type { ShoeOnFoot } from '../kernel/pattern-garments';
import { trousersAtBoots, wearsWaistcoat, type HumanParams } from '../params';
import { PointGrid, SurfaceGrid } from './geometry';
import { even, gatherSleeve } from './gather';
import { clearGuard, ease, GUARD_PLACES, growPatch, holdCloth, raiseShell, tuckIn, type GuardBody, type GuardPatch, type GuardPlace, type GuardShell } from './guards';
import { cutCollar, cutPieces, isTailoredPiece, type PieceMesh, type PieceStyle } from './pieces';
import { contactSurface, mergeSurfaces } from './tailoring';
import { clearCloth, LayersBeneath, lineCloth, seatThick, type Lining } from './thickness';

type Meshes = Record<string, Mesh>;

const TOP = /^garment\.(tunic|robe|shirt|longsleeve|tee|tank|jerkin)$/;

export const isCutCollar = (neckline: string | undefined): neckline is 'standing' | 'turndown' => neckline === 'standing' || neckline === 'turndown';

/** Whether a garment wears a cut collar, which holds its neck edge while the rest of the cloth settles. */
export const holdsNeck = (garment: string, params: HumanParams): boolean =>
  garment === 'top' ? isCutCollar(params['outfit.neckline'])
    : (garment === 'waistcoat' && wearsWaistcoat(params)) || ((garment === 'coat' || garment === 'waistcoat') && (params['outfit.lapels'] ?? 'soft') !== 'soft');

/** What the pieces of a garment look like. A waistcoat worn under the outerwear has a style of its own. */
export function pieceStyle(params: HumanParams, garment = 'coat'): PieceStyle {
  if (garment === 'waistcoat' && wearsWaistcoat(params)) return {
    lapels: params['outfit.waistcoatLapels'] ?? 'none',
    facing: 'self',
    cuffs: 'plain',
    pockets: params['outfit.pockets'] ?? 'none',
    buttons: params['outfit.waistcoatButtons'] ?? 'horn',
    breast: params['outfit.waistcoat'] === 'double' ? 'double' : 'single',
    closed: true,
  };
  return {
    lapels: params['outfit.lapels'] ?? 'soft',
    facing: params['outfit.facing'] ?? 'self',
    cuffs: params['outfit.cuffs'] ?? 'plain',
    pockets: params['outfit.pockets'] ?? 'none',
    buttons: params['outfit.buttons'] ?? 'none',
    breast: params['outfit.breast'] ?? 'single',
  };
}

const wanted = (s: PieceStyle): boolean => ['notched', 'peak', 'shawl'].includes(s.lapels) || s.cuffs === 'turned' || s.pockets === 'flaps' || s.buttons !== 'none' || Boolean(s.closed);

const SKIN = [['skinIndex', 'skinWeight'], ['JOINTS_1', 'WEIGHTS_1']];

/**
 * Give new vertices the skin weights of the vertices they came from, `per` parents each. Bone numbers
 * cannot be averaged, so add the parents up by bone and keep the strongest.
 */
export function mixSkin(source: BufferGeometry, parents: ArrayLike<number>, shares: ArrayLike<number> | null, per: number, target: BufferGeometry, start: number): void {
  const sets = SKIN.filter(([ids]) => source.attributes[ids]);
  if (!sets.length) return;
  for (let m = 0; m < parents.length; m += per) {
    const sum = new Map<number, number>();
    for (let p = 0; p < per; p++) for (const [ids, weights] of sets) for (let j = 0; j < 4; j++) {
      const w = source.attributes[weights].getComponent(parents[m + p], j) * (shares ? shares[m + p] : 1);
      const bone = source.attributes[ids].getComponent(parents[m + p], j);
      if (w) sum.set(bone, (sum.get(bone) ?? 0) + w);
    }
    const top = [...sum].sort((x, y) => y[1] - x[1]).slice(0, sets.length * 4);
    const total = top.reduce((s, [, w]) => s + w, 0) || 1;
    for (let k = 0; k < sets.length * 4; k++) {
      const [bone, w] = top[k] ?? [0, 0];
      target.attributes[sets[k >> 2][0]].setComponent(start + m / per, k & 3, bone);
      target.attributes[sets[k >> 2][1]].setComponent(start + m / per, k & 3, w / total);
    }
  }
}

function pieceGeometry(piece: PieceMesh, garment: BufferGeometry): BufferGeometry {
  const geo = new BufferGeometry(), n = piece.positions.length / 3;
  geo.setAttribute('position', new BufferAttribute(piece.positions, 3));
  geo.setAttribute('uv', new BufferAttribute(piece.uv, 2));
  for (const name of SKIN.flat()) {
    const from = garment.attributes[name];
    if (from) geo.setAttribute(name, new BufferAttribute(new (from.array.constructor as Float32ArrayConstructor)(n * 4), 4));
  }
  mixSkin(garment, piece.under, piece.shares, 3, geo, 0);
  geo.setIndex(new BufferAttribute(piece.index, 1));
  // The painter runs trims along this edge only.
  geo.userData.rim = piece.rim;
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
  geo.computeBoundingBox();
  return geo;
}

const BOTTOM = /^garment\.(trousers|breeches|jeans|shorts|skirt|kilt|loincloth)$/, OUTER = /^garment\.(cloak|poncho|tabard|apron)$/;
/** Garments that carry pieces or have thickness, innermost first, so that a coat collar finds the shirt collar in place. */
const LAYERS = [BOTTOM, TOP, /^garment\.waistcoat$/, /^garment\.coat$/, OUTER];
const carriers = (meshes: Readonly<Meshes>): string[] => LAYERS.flatMap((worn) => Object.keys(meshes).filter((id) => worn.test(id)));

/** How thick the cloth of a garment is, in metres. Zero leaves it a sheet. */
export function clothThickness(garment: string, params: HumanParams): number {
  const outer = /^garment\.coat$/.test(garment) || OUTER.test(garment) || (garment === 'garment.waistcoat' && !wearsWaistcoat(params));
  return ((outer ? params['outfit.outerThickness'] : params['outfit.clothThickness']) ?? 0) / 1000;
}

/** Everything a garment is worn over, where it is near. */
function beneath(name: string, meshes: Readonly<Meshes>, shape: (mesh: Mesh) => BufferGeometry): LayersBeneath {
  const layer = LAYERS.findIndex((worn) => worn.test(name)), layers: { points: Float32Array; tris: Uint32Array }[] = [];
  const reach = shape(meshes[name]).boundingBox ?? shape(meshes[name]).computeBoundingBox() ?? shape(meshes[name]).boundingBox!;
  for (const [id, mesh] of Object.entries(meshes)) {
    const worn = id.split('.').slice(0, 2).join('.'), at = LAYERS.findIndex((l) => l.test(worn));
    // The inside of a garment is no surface to lie on, and buttons are too small to matter.
    if (!(id === 'body.skin' || (at >= 0 && at < layer)) || /\.(lining|buttons)$/.test(id)) continue;
    const g = shape(mesh), p = g.attributes.position.array, t = g.index?.array, tris: number[] = [];
    if (!t) continue;
    for (let f = 0; f < t.length; f += 3) {
      const near = [0, 1, 2].every((c) => {
        const v = [0, 1, 2].map((k) => p[t[f + k] * 3 + c]), lo = reach.min.getComponent(c), hi = reach.max.getComponent(c);
        return Math.max(...v) > lo - 0.03 && Math.min(...v) < hi + 0.03;
      });
      if (near) tris.push(t[f], t[f + 1], t[f + 2]);
    }
    if (tris.length) layers.push({ points: Float32Array.from(p), tris: Uint32Array.from(tris) });
  }
  return new LayersBeneath(layers);
}

function liningGeometry(lining: Lining, garment: BufferGeometry): BufferGeometry {
  const n = lining.under.length, shares = new Float32Array(n * 3), under = new Uint32Array(n * 3);
  for (let i = 0; i < n; i++) {
    under.fill(lining.under[i], i * 3, i * 3 + 3);
    shares[i * 3] = 1;
  }
  const geo = pieceGeometry({ part: 'pieces', positions: lining.positions, uv: lining.uv, index: lining.index, under, shares, rim: new Uint8Array(n) }, garment);
  // Which garment vertex each point belongs to, for artwork that moves the texture coordinates.
  // Not listed, so that exporters leave it out.
  geo.userData = Object.defineProperty({}, 'under', { value: lining.under });
  return geo;
}

/** Garments as they hung before they were bound to the skin, given thickness or held down under guards. */
const loose = new WeakMap<BufferGeometry, BufferGeometry>();
export const looseSheet = (geo: BufferGeometry): BufferGeometry => loose.get(geo) ?? geo;

/** Clothes that take the movement of the skin under them. Skirts and cloaks hang from the trunk instead. */
const FOLLOWS = new RegExp(`${TOP.source}|^garment\\.(waistcoat|coat|trousers|breeches|jeans|shorts)$`);

/** How far each point of a garment belongs to a sleeve, 0 to 1. Not an attribute, so that exporters leave it out. */
export const sleeves = new WeakMap<BufferGeometry, Float32Array>();

/** The faces of a skin that has some left out. */
const whole = new WeakMap<BufferGeometry, Uint32Array>();

function skinned(geo: BufferGeometry): Skinned {
  const n = geo.attributes.position.count, bones = new Uint16Array(n * PER), weights = new Float32Array(n * PER);
  SKIN.forEach(([ids, shares], set) => {
    if (geo.attributes[ids]) for (let v = 0; v < n; v++) for (let j = 0; j < 4; j++) {
      bones[v * PER + set * 4 + j] = geo.attributes[ids].getComponent(v, j);
      weights[v * PER + set * 4 + j] = geo.attributes[shares].getComponent(v, j);
    }
  });
  return { points: geo.attributes.position.array as Float32Array, tris: whole.get(geo) ?? Uint32Array.from(geo.index!.array), bones, weights };
}

function bind(geo: BufferGeometry, { points, bones, weights }: Skinned): void {
  (geo.attributes.position.array as Float32Array).set(points);
  SKIN.forEach(([ids, shares], set) => {
    for (let v = 0; v < points.length / 3; v++) for (let j = 0; j < 4; j++) {
      geo.attributes[ids].setComponent(v, j, bones[v * PER + set * 4 + j]);
      geo.attributes[shares].setComponent(v, j, weights[v * PER + set * 4 + j]);
    }
    geo.attributes[ids].needsUpdate = geo.attributes[shares].needsUpdate = true;
  });
  geo.attributes.position.needsUpdate = true;
  geo.computeVertexNormals();
}

/** How far arms are raised to see what comes through, in degrees from the pose the figure is built in. */
const RAISED = [50, 110] as const;

/** Where the left and the right one of a bone turn in the build pose. */
const joints = ({ skeleton }: SkinnedMesh, name: string): (readonly [number, number, number] | null)[] => ['l', 'r'].map((side) => {
  const b = skeleton.bones.findIndex((bone) => bone.name === `${name}_${side}`);
  return b < 0 ? null : new Vector3().setFromMatrixPosition(new Matrix4().copy(skeleton.boneInverses[b]).invert()).toArray();
});

/** What a waistcoat, coat or cloak hides goes under it, as they are now with their collars on. The arms move as far as they usually do. */
function tuckLayers(meshes: Readonly<Meshes>, shape: (mesh: Mesh) => BufferGeometry): void {
  const skin = meshes['body.skin'] as SkinnedMesh, names = skin.skeleton.bones.map((b) => b.name), arms = joints(skin, 'upperarm'), collars = joints(skin, 'clavicle'), worn = LAYERS.slice(1).map((l) => Object.keys(meshes).filter((id) => l.test(id)));
  const poses = [null, ...(arms.every((j) => j) ? [...[80, -40].map((d) => swingArms(names, arms, d)), ...RAISED.map((d) => raiseArms(names, arms, collars, d))] : [])];
  const body = skinned(skin.geometry);
  // Only the innermost layer has the skin right under it.
  let ground: { grid: SurfaceGrid; tris: ReturnType<typeof between> } | undefined;
  const sheet = (id: string): Skinned | null => { const g = shape(meshes[id]); return g.index && g.attributes.skinIndex && g.attributes.JOINTS_1 ? skinned(g) : null; };
  for (let at = worn.length - 1; at > 0; at--) for (const outer of worn[at]) for (const id of worn.slice(0, at).flat()) {
    const lined = meshes[`${outer}.lining`], over = sheet(lined ? `${outer}.lining` : outer), cloth = sheet(id);
    if (!over || !cloth) continue;
    // The faces of a lining look inwards.
    if (lined) over.tris = over.tris.slice().reverse();
    const points = tuckUnder(cloth, over, poses, arms[0] ? arms[0][1] - 0.2 : undefined, worn[0].includes(id) ? ground ??= { grid: new SurfaceGrid(body.points, body.tris, 0.03), tris: between(body.points, body.tris, arms[0] ? arms[0][1] - 0.2 : -Infinity, arms[0] ? arms[0][1] + 0.1 : Infinity) } : undefined), geo = shape(meshes[id]);
    if (points === cloth.points) continue;
    const at = geo.attributes.position.array as Float32Array, inside = meshes[`${id}.lining`] && shape(meshes[`${id}.lining`]), under = inside?.userData.under as Uint32Array | undefined;
    // Thick cloth moves with its lining, or it would come open at the hems.
    if (inside && under) {
      const p = inside.attributes.position.array as Float32Array;
      for (let v = 0; v < under.length; v++) for (let c = 0; c < 3; c++) p[v * 3 + c] += points[under[v] * 3 + c] - at[under[v] * 3 + c];
      inside.attributes.position.needsUpdate = true;
      inside.computeVertexNormals();
    }
    at.set(points);
    geo.attributes.position.needsUpdate = true;
    geo.computeVertexNormals();
  }
}

/** Bind garments to the skin they lie over in the pose with these bone matrices, or in the pose the figure is built in. */
export function bindToSkin(garments: Iterable<readonly [string, BufferGeometry]>, body: SkinnedMesh, mats: ArrayLike<number> | null): void {
  const names = body.skeleton.bones.map((b) => b.name), skin = skinned(body.geometry);
  const joint = body.skeleton.bones.findIndex((b) => b.name === 'upperarm_l'), at = new Vector3();
  if (joint >= 0) at.setFromMatrixPosition(new Matrix4().copy(body.skeleton.boneInverses[joint]).invert());
  if (joint >= 0 && mats) at.applyMatrix4(new Matrix4().fromArray(mats as number[], joint * 16));
  const shoulder = joint >= 0 ? at.y : undefined, arms = joints(body, 'upperarm'), collars = joints(body, 'clavicle');
  const layer = (name: string): number => LAYERS.findIndex((l) => l.test(name)), worn: { at: number; cloth: Skinned; geo: BufferGeometry }[] = [];
  for (const [name, geo] of [...garments].sort(([a], [b]) => layer(a) - layer(b))) {
    if (!geo.index || !geo.attributes.skinIndex || !geo.attributes.JOINTS_1) continue;
    const own = skinned(geo), at = layer(name);
    own.sleeve = sleeves.get(geo) ?? (name === 'garment.waistcoat' ? new Float32Array(own.points.length / 3) : undefined);
    if (!FOLLOWS.test(name)) {
      worn.push({ at, cloth: own, geo });
      continue;
    }
    // A waistcoat has no sleeve to follow, so its armhole must not be dragged along by one.
    const moved = followSkin(own, skin, names, mats, worn.filter((w) => w.at < at).map((w) => w.cloth), name === 'garment.waistcoat' ? 5 : 1, shoulder);
    worn.push({ at, cloth: { ...moved, points: moved.points.slice() }, geo });
    bind(geo, moved);
  }
  // The coat was bound over the shirt as it hung. Now that the coat hides them, the shirt and waistcoat can be drawn in.
  const coat = worn.find((w) => w.at === layer('garment.coat')), swings: Skinned[] = [];
  if (coat) for (const { at, cloth, geo } of worn) {
    const lid = at === layer('garment.shirt') ? 0.004 : at === layer('garment.waistcoat') ? 0.009 : 0;
    if (!lid) continue;
    const drawn = { ...cloth, points: drawIn(cloth, coat.cloth, skin, names, mats, lid, worn.filter((w) => w.at < layer('garment.shirt')).map((w) => w.cloth)) };
    bind(geo, drawn);
    cloth.points = drawn.points;
    // Only the shirt has sleeves that swing with the arms.
    if (at !== layer('garment.shirt') || !arms.every((j) => j)) continue;
    swings.push(drawn);
  }
  // Now each layer can be put over the ones it hides.
  for (const w of worn) {
    const under = worn.filter((u) => u.at < w.at && u.at >= layer('garment.shirt')).map((u) => u.cloth);
    if (!under.length) continue;
    w.cloth = keepOver(w.cloth, under, mats);
    if (w === coat) for (const shirt of swings) {
      for (const [degrees, side] of [[80, 1], [-45, -1]] as const) w.cloth = giveWay(w.cloth, shirt, names, swingArms(names, arms, degrees), side, mats);
      // Raised arms take the shoulders of the coat along, but not its sides.
      for (const degrees of RAISED) w.cloth = giveWay(w.cloth, shirt, names, raiseArms(names, arms, collars, degrees), { above: (shoulder ?? 0) - 0.05 }, mats);
      if (arms[0]) w.cloth = roomToRaise(w.cloth, [skin, ...under], RAISED.map((degrees) => raiseArms(names, arms, collars, degrees)), arms[0][1] - 0.05);
    }
    bind(w.geo, w.cloth);
  }
}

/** The guards a figure wears, and how high the cloth of each garment lies on their patches. */
interface Guards {
  skin: Skinned;
  near: SurfaceGrid;
  worn: { patch: GuardPatch; outside: SurfaceGrid; lids: Map<string, number> }[];
}
const guarded = new WeakMap<Mesh, Guards>();

const GUARD_PARAM = { bracers: 'outfit.bracers', shoulders: 'outfit.shoulderGuards', knees: 'outfit.kneeGuards', shins: 'outfit.shinGuards' } as const;
/** Older plates that sit where a guard goes. */
const REPLACED: Record<GuardPlace, RegExp> = { bracers: /^armor\.bracer\./, shoulders: /^armor\.pauldron\./, knees: /^$/, shins: /^armor\.greave\./ };
const LEGWEAR = /^garment\.(trousers|breeches|jeans|shorts)$/;
/** Held down under a guard. Everything else that comes near one passes over it. */
const heldUnder = (garment: string, place: GuardPlace): boolean =>
  place === 'knees' || place === 'shins' ? LEGWEAR.test(garment) : TOP.test(garment) || garment === 'garment.coat' || (place === 'shoulders' && garment === 'garment.waistcoat');
const LIMB: Record<GuardPlace, RegExp> = { bracers: /lowerarm|upperarm|hand|elbow|forearm|bicep/, shoulders: /./, knees: /thigh|calf|knee|foot/, shins: /thigh|calf|knee|foot/ };

function guardBody(skin: SkinnedMesh, heightM: number): GuardBody | null {
  const g = skin.geometry, p = g.attributes.position.array, sets = SKIN.filter(([ids]) => g.attributes[ids]), n = g.attributes.position.count;
  if (!g.index || !sets.length) return null;
  const names = skin.skeleton.bones.map((b) => b.name), numbers = new Map<string, number>(), first: number[] = [], id = new Uint32Array(n);
  for (let v = 0; v < n; v++) {
    const key = [0, 1, 2].map((c) => Math.round(p[v * 3 + c] * 2e4)).join();
    let i = numbers.get(key);
    if (i === undefined) numbers.set(key, (i = first.push(v) - 1));
    id[v] = i;
  }
  const per = sets.length * 4, bones = new Uint16Array(first.length * per), shares = new Float32Array(first.length * per);
  first.forEach((v, i) => sets.forEach(([ids, weights], s) => {
    for (let j = 0; j < 4; j++) {
      bones[i * per + s * 4 + j] = g.attributes[ids].getComponent(v, j);
      shares[i * per + s * 4 + j] = g.attributes[weights].getComponent(v, j);
    }
  }));
  const tris: number[] = [];
  for (let t = 0; t < g.index.count; t += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => id[g.index!.getX(t + k)]);
    if (a !== b && b !== c && c !== a) tris.push(a, b, c);
  }
  return {
    points: Float32Array.from(first.flatMap((v) => [p[v * 3], p[v * 3 + 1], p[v * 3 + 2]])), tris: Uint32Array.from(tris), bones, shares, per, names, heightM,
    joint: (bone) => {
      const i = names.indexOf(bone);
      return i < 0 ? null : new Vector3().setFromMatrixPosition(new Matrix4().copy(skin.skeleton.boneInverses[i]).invert()).toArray();
    },
  };
}

/** Lay both sides of a pair out side by side or one above the other, whichever gives them more of the texture. */
function layOut(shells: GuardShell[]): void {
  const M = 0.015, boxes = shells.map(({ flat, lining }) => {
    const box = [Infinity, Infinity, -Infinity, -Infinity];
    for (const uv of [flat, lining.uv]) for (let i = 0; i < uv.length; i++) {
      box[i % 2] = Math.min(box[i % 2], uv[i]);
      box[2 + (i % 2)] = Math.max(box[2 + (i % 2)], uv[i]);
    }
    return box;
  });
  const w = Math.max(...boxes.map((b) => b[2] - b[0])), h = Math.max(...boxes.map((b) => b[3] - b[1])), n = shells.length;
  const beside = Math.min((1 / n - 2 * M) / w, (1 - 2 * M) / h), above = Math.min((1 - 2 * M) / w, (1 / n - 2 * M) / h), size = Math.max(beside, above);
  shells.forEach(({ flat, lining }, k) => {
    const from = beside >= above ? [k / n + M, M] : [M, k / n + M];
    for (const uv of [flat, lining.uv]) for (let i = 0; i < uv.length; i++) uv[i] = from[i % 2] + (uv[i] - boxes[k][i % 2]) * size;
  });
}

function shellGeometry(shells: GuardShell[], skin: BufferGeometry): BufferGeometry {
  const geo = new BufferGeometry(), sets = SKIN.filter(([ids]) => skin.attributes[ids]), n = shells.reduce((sum, s) => sum + s.positions.length / 3, 0);
  const positions = new Float32Array(n * 3), normals = new Float32Array(n * 3), uv = new Float32Array(n * 2), index: number[] = [];
  for (const name of sets.flat()) geo.setAttribute(name, new BufferAttribute(new (skin.attributes[name].array.constructor as Float32ArrayConstructor)(n * 4), 4, skin.attributes[name].normalized));
  let start = 0;
  for (const s of shells) {
    positions.set(s.positions, start * 3);
    normals.set(s.normals, start * 3);
    uv.set(s.flat, start * 2);
    for (const v of s.index) index.push(v + start);
    const count = s.positions.length / 3, B = s.bones.length;
    for (let v = 0; v < count; v++) {
      const top = s.bones.map((bone, b) => [bone, s.shares[v * B + b]]).sort((a, b) => b[1] - a[1]).slice(0, sets.length * 4);
      const total = top.reduce((sum, [, w]) => sum + w, 0) || 1;
      for (let k = 0; k < sets.length * 4; k++) {
        geo.attributes[sets[k >> 2][0]].setComponent(start + v, k & 3, top[k]?.[0] ?? 0);
        geo.attributes[sets[k >> 2][1]].setComponent(start + v, k & 3, (top[k]?.[1] ?? 0) / total);
      }
    }
    start += count;
  }
  geo.setAttribute('position', new BufferAttribute(positions, 3));
  geo.setAttribute('uv', new BufferAttribute(uv, 2));
  geo.setIndex(new BufferAttribute(Uint32Array.from(index), 1));
  geo.setAttribute('normal', new BufferAttribute(normals, 3));
  geo.computeBoundingSphere();
  geo.computeBoundingBox();
  return geo;
}

/** Grow the guards a figure wears and add them to it. They stand on the body, so they are made before the clothes are finished. */
function addGuards(meshes: Meshes, params: HumanParams, materials: HumanMaterials): void {
  const skin = meshes['body.skin'] as SkinnedMesh | undefined, places = GUARD_PLACES.filter((p) => (params[GUARD_PARAM[p]] ?? 'none') !== 'none');
  const body = places.length && skin?.isSkinnedMesh ? guardBody(skin, params['frame.height']) : null;
  if (!skin || !body) return;
  const under = skinned(skin.geometry), guards: Guards = { skin: under, near: new SurfaceGrid(under.points, under.tris, 0.03), worn: [] }, thickness = (params['outfit.guardThickness'] ?? 14) / 1000, fine = body.points.length < 6000 ? 0.013 : body.points.length < 20000 ? 0.0085 : 0.006;
  const surface = (mesh: Mesh): { points: Float32Array; tris: Uint32Array } => ({ points: mesh.geometry.attributes.position.array as Float32Array, tris: Uint32Array.from(mesh.geometry.index!.array) });
  for (const place of places) {
    for (const id of Object.keys(meshes)) if (REPLACED[place].test(id)) {
      meshes[id].removeFromParent();
      meshes[id].geometry.dispose();
      delete meshes[id];
    }
    const lids = new Map<string, number>();
    let ground = 0.0006;
    for (const id of carriers(meshes)) if (heldUnder(id, place)) lids.set(id, (ground += (lids.size ? 0.0022 : 0.0028) + clothThickness(id, params)));
    // Boots and plates are too hard to be held down, so guards pass over them.
    const hard = Object.keys(meshes).filter((id) => meshes[id].geometry.index && (/^armor\.[a-z]+(\.[LR])?$/.test(id) || (/^garment\.(boots|sneakers)$/.test(id) && place === 'shins'))).map((id) => surface(meshes[id]));
    const shells: GuardShell[] = [];
    for (const side of ['l', 'r'] as const) {
      const patch = growPatch(body, place, side, params['outfit.guardStiffness'] ?? 0.7, fine);
      const shell = patch && raiseShell(patch, params[GUARD_PARAM[place]] === 'plated' ? 'plated' : 'smooth', thickness, ground + 0.0015, hard);
      if (!patch || !shell) continue;
      shells.push(shell);
      guards.worn.push({ patch, lids, outside: new SurfaceGrid(shell.positions, shell.index, 0.03) });
    }
    if (!shells.length) continue;
    layOut(shells);
    const outside = shellGeometry(shells, skin.geometry), under: number[] = [], positions: number[] = [], uv: number[] = [], index: number[] = [];
    let start = 0;
    for (const { positions: p, lining } of shells) {
      for (const v of lining.index) index.push(v + under.length);
      for (const v of lining.under) under.push(v + start);
      for (const x of lining.positions) positions.push(x);
      for (const x of lining.uv) uv.push(x);
      start += p.length / 3;
    }
    const inside = liningGeometry({ positions: Float32Array.from(positions), uv: Float32Array.from(uv), index: Uint32Array.from(index), under: Uint32Array.from(under) }, outside);
    for (const [id, geo] of [[`armor.guards.${place}`, outside], [`armor.guards.${place}.lining`, inside]] as const) {
      const mesh = new SkinnedMesh(geo, materials.guard);
      mesh.name = id;
      mesh.userData.part = 'armor';
      mesh.bind(skin.skeleton, skin.bindMatrix);
      mesh.frustumCulled = false;
      skin.parent?.add(mesh);
      meshes[id] = mesh;
    }
  }
  if (guards.worn.length) guarded.set(skin, guards);
}

const gain = (sum: Map<number, number>, bone: number, w: number): void => { if (w > 1e-5) sum.set(bone, (sum.get(bone) ?? 0) + w); };

/** Give a point the strongest of these bone shares. */
function setSkin(geo: BufferGeometry, v: number, sum: ReadonlyMap<number, number>): void {
  const sets = SKIN.filter(([ids]) => geo.attributes[ids]), top = [...sum].sort((a, b) => b[1] - a[1]).slice(0, sets.length * 4), total = top.reduce((s, [, w]) => s + w, 0) || 1;
  for (let k = 0; k < sets.length * 4; k++) {
    geo.attributes[sets[k >> 2][0]].setComponent(v, k & 3, top[k]?.[0] ?? 0);
    geo.attributes[sets[k >> 2][1]].setComponent(v, k & 3, (top[k]?.[1] ?? 0) / total);
  }
}

/** Mix the bone shares of a held point with those of the skin it is pressed to and of the guard above it. */
function moveWith(geo: BufferGeometry, v: number, patch: GuardPatch, i: number, share: number, stiff: number, { skin, near }: Guards): void {
  const sets = SKIN.filter(([ids]) => geo.attributes[ids]), sum = new Map<number, number>(), B = patch.bones.length, p = geo.attributes.position.array, n = patch.normals;
  const add = (bone: number, w: number): void => gain(sum, bone, w);
  const hit = near.query(p[v * 3], p[v * 3 + 1], p[v * 3 + 2], [n[i * 3], n[i * 3 + 1], n[i * 3 + 2]]), held = hit ? stiff : 1;
  for (const [ids, weights] of sets) for (let j = 0; j < 4; j++) add(geo.attributes[ids].getComponent(v, j), geo.attributes[weights].getComponent(v, j) * (1 - share));
  if (hit) for (let c = 0; c < 3; c++) for (let j = hit.corners[c] * PER; j < (hit.corners[c] + 1) * PER; j++) add(skin.bones[j], skin.weights[j] * hit.shares[c] * share * (1 - held));
  patch.bones.forEach((bone, b) => add(bone, patch.shares[i * B + b] * share * held));
  setSkin(geo, v, sum);
  for (const name of sets.flat()) geo.attributes[name].needsUpdate = true;
}

/** Let cloth move as one with the cloth around it, as far as `much` allows at each point. */
function evenSkin(geo: BufferGeometry, much: Float32Array, id: Uint32Array, reach: number): void {
  const own = skinned(geo), slot = new Map<number, number>();
  for (let j = 0; j < own.weights.length; j++) if (own.weights[j] > 0 && !slot.has(own.bones[j])) slot.set(own.bones[j], slot.size);
  const B = slot.size, bones = [...slot.keys()], mix = new Float32Array(much.length * B);
  for (let j = 0; j < own.weights.length; j++) if (own.weights[j] > 0) mix[Math.floor(j / PER) * B + slot.get(own.bones[j])!] += own.weights[j];
  even(mix, B, id, own.tris, much, reach, own.points);
  for (let v = 0; v < much.length; v++) if (much[v] > 0) {
    const top = bones.map((bone, b): [number, number] => [bone, mix[v * B + b]]).sort((a, b) => b[1] - a[1]).slice(0, PER), total = top.reduce((s, [, w]) => s + w, 0) || 1;
    for (let j = 0; j < PER; j++) {
      const [ids, shares] = SKIN[j >> 2];
      geo.attributes[ids].setComponent(v, j & 3, top[j]?.[1] ? top[j][0] : 0);
      geo.attributes[shares].setComponent(v, j & 3, (top[j]?.[1] ?? 0) / total);
    }
  }
  for (const name of SKIN.flat()) geo.attributes[name].needsUpdate = true;
}

/** Which points of the skin move mostly with one limb. */
function limbSkin({ points, bones, weights }: Skinned, names: readonly string[], limb: RegExp): number[] {
  const on = names.map((n) => limb.test(n)), out: number[] = [];
  for (let v = 0; v < points.length / 3; v++) {
    let sum = 0;
    for (let j = v * PER; j < (v + 1) * PER; j++) if (on[bones[j]]) sum += weights[j];
    if (sum > 0.5) out.push(v);
  }
  return out;
}

/** Hold a garment down under the guards worn over it, and let it pass over the others. */
function fitToGuards(name: string, geo: BufferGeometry, garment: SkinnedMesh, guards: Guards, thick = 0): void {
  const cloth = geo.attributes.position.array as Float32Array, tris = Uint32Array.from(geo.index!.array), names = garment.skeleton?.bones.map((b) => b.name) ?? [];
  for (const { patch, lids, outside } of guards.worn) {
    const lid = lids.get(name);
    if (lid === undefined) {
      clearGuard(cloth, tris, outside, 0.003 + thick);
      continue;
    }
    const limb = names.map((n) => LIMB[patch.place].test(n) && n.endsWith(`_${patch.side}`)), all = patch.place === 'shoulders', B = patch.bones.length, share = new Float32Array(names.length);
    const { arm } = patch.outline, marks = arm && sleeves.get(geo), uv = geo.attributes.uv?.array;
    const under = Math.max(...lids.values()) > lid, onArm = arm ? limbSkin(guards.skin, names, new RegExp(`^(h_)?(upperarm|bicep|armtop|elbow|lowerarm|forearm|hand)\\w*_${patch.side}$`)) : [], armSkin = Float32Array.from(onArm.flatMap((v) => [0, 1, 2].map((k) => guards.skin.points[v * 3 + k])));
    const gathered = marks && uv ? gatherSleeve(cloth, { uv, tris, marks, side: patch.side, under }, arm, armSkin, lid) : null;
    holdCloth(cloth, patch, lid, (v, i) => {
      // A shoulder has no limb of its own. The chest beside it does not move as it does.
      if (all) patch.bones.forEach((bone, b) => { share[bone] = patch.shares[i * B + b]; });
      let sum = 0;
      for (const [ids, weights] of SKIN) if (geo.attributes[ids]) for (let j = 0; j < 4; j++) {
        const bone = geo.attributes[ids].getComponent(v, j), w = geo.attributes[weights].getComponent(v, j);
        sum += all ? Math.min(w, share[bone]) : limb[bone] ? w : 0;
      }
      return sum;
    }, (v, i, share, stiff) => moveWith(geo, v, patch, i, share, stiff, guards), gathered?.held);
    // Cloth that bends over a longer stretch sinks deeper into the crook of the elbow. A sleeve under another one has to.
    if (gathered) evenSkin(geo, gathered.puff, gathered.id, under ? 0.05 : 0.02);
  }
}

/** Give a garment its thickness, cut its pieces, then close and line its edges. */
function finish(name: string, meshes: Readonly<Meshes>, params: HumanParams, shape: (mesh: Mesh) => BufferGeometry): Map<string, BufferGeometry> {
  const thick = clothThickness(name, params), geo = meshes[name].geometry, guards = guarded.get(meshes['body.skin']);
  if (!geo.index || !geo.attributes.uv) return cut(name, meshes, params, shape);
  if (guards && !(thick > 0)) {
    if (!loose.has(geo)) loose.set(geo, geo.clone());
    fitToGuards(name, geo, meshes[name] as SkinnedMesh, guards);
    geo.attributes.position.needsUpdate = true;
    geo.computeVertexNormals();
  }
  const feet = LEGWEAR.test(name) && shod.has(meshes['body.skin']);
  if (feet && !(thick > 0)) {
    if (!loose.has(geo)) loose.set(geo, geo.clone());
    fitToShoes(geo, meshes['body.skin']);
    geo.attributes.position.needsUpdate = true;
    geo.computeVertexNormals();
  }
  if (!(thick > 0)) return cut(name, meshes, params, shape);
  const grid = beneath(name, meshes, shape), closure = geo.userData.closure as [number, number][] | undefined;
  const sheet = { positions: geo.attributes.position.array as Float32Array, uv: geo.attributes.uv.array as Float32Array, index: Uint32Array.from(geo.index.array) };
  const laidOn = (pieces: Map<string, BufferGeometry>): PointGrid | undefined => {
    const points = [...pieces].filter(([id]) => !id.endsWith('.buttons')).flatMap(([, g]) => Array.from(g.attributes.position.array));
    return points.length ? new PointGrid(Float32Array.from(points)) : undefined;
  };
  // Cut once to see which edges the lapels and collar fold over. Those stay where they are.
  const settled = sheet.positions.slice();
  if (!loose.has(geo)) loose.set(geo, geo.clone());
  const folds = laidOn(cut(name, meshes, params, shape));
  sheet.positions.set(settled);
  seatThick(sheet, thick, grid, closure, folds);
  if (guards) fitToGuards(name, geo, meshes[name] as SkinnedMesh, guards, thick);
  if (feet) fitToShoes(geo, meshes['body.skin'], thick);
  const out = cut(name, meshes, params, shape), laid = laidOn(out);
  if (laid) clearCloth(sheet, grid, closure, laid);
  const lining = lineCloth(sheet, thick, grid, closure, laid);
  geo.attributes.position.needsUpdate = true;
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  if (lining) out.set(`${name}.lining`, liningGeometry(lining, geo));
  return out;
}

/** The height at which the chin starts to jut out over the throat, read off the profile. */
function chinFrom(skin: BufferGeometry, neck: Vector3, heightM: number): number {
  const p = skin.attributes.position.array, t = skin.index!.array, cuts: [number, number, number, number][] = [], top = neck.y + 0.08 * heightM;
  for (let f = 0; f < t.length; f += 3) {
    const at: number[] = [];
    for (let k = 0; k < 3; k++) {
      const a = t[f + k] * 3, b = t[f + ((k + 1) % 3)] * 3;
      if (p[a] > 0 === p[b] > 0) continue;
      const m = p[a] / (p[a] - p[b]);
      at.push(p[a + 1] + (p[b + 1] - p[a + 1]) * m, p[a + 2] + (p[b + 2] - p[a + 2]) * m);
    }
    if (at.length === 4 && Math.min(at[1], at[3]) > neck.z + 0.01) cuts.push(at as [number, number, number, number]);
  }
  let throat = Infinity;
  for (let y = neck.y - 0.03 * heightM; y < top; y += 0.001 * heightM) {
    const front = cuts.reduce((m, [y0, z0, y1, z1]) => ((y0 > y) === (y1 > y) ? m : Math.min(m, z0 + ((z1 - z0) * (y - y0)) / (y1 - y0))), Infinity);
    if (front === Infinity) continue;
    throat = Math.min(throat, front);
    if (front > throat + 0.02 * heightM) return y;
  }
  return top;
}

/** Cut the pieces for a garment as it hangs now. The garment is pressed under its collar on the way. */
function cut(name: string, meshes: Readonly<Meshes>, params: HumanParams, shape: (mesh: Mesh) => BufferGeometry): Map<string, BufferGeometry> {
  const out = new Map<string, BufferGeometry>(), style = { ...pieceStyle(params, name.split('.')[1]), thickness: clothThickness(name, params), ...((params['outfit.bracers'] ?? 'none') !== 'none' ? { cuffs: 'plain' as const } : {}) }, garment = meshes[name], geo = garment.geometry;
  const bones = (garment as SkinnedMesh).skeleton, top = TOP.test(name), neckline = params['outfit.neckline'];
  if (!(top ? isCutCollar(neckline) : wanted(style)) || !bones || !geo.index || !geo.attributes.uv) return out;
  const rest = (bone: string): Vector3 | null => {
    const i = bones.bones.findIndex((b) => b.name === bone);
    return i < 0 ? null : new Vector3().setFromMatrixPosition(new Matrix4().copy(bones.boneInverses[i]).invert());
  };
  const neck = rest('neck_01'), pelvis = rest('pelvis');
  if (!neck || !pelvis) return out;
  const heightM = params['frame.height'], inner: number[] = [], over: ReturnType<typeof contactSurface>[] = [], laid: typeof over = [];
  // The chin juts out over a collar and is no reason to widen it.
  const chin = Math.min(neck.y + 0.03 * heightM, chinFrom(shape(meshes['body.skin']), neck, heightM) - 0.002 * heightM);
  for (const [id, mesh] of Object.entries(meshes)) {
    const under = id.replace(/\.pieces$/, ''), worn = !top && under !== name && (TOP.test(under) || under === 'garment.waistcoat');
    if (id !== 'body.skin' && !worn) continue;
    const g = shape(mesh), p = g.attributes.position.array as Float32Array, t = g.index?.array;
    if (!t) continue;
    if (worn && under === id) over.push(contactSurface(p, Uint32Array.from(t)));
    if (name === 'garment.coat' && id === 'garment.waistcoat.pieces') laid.push(contactSurface(p, Uint32Array.from(t)));
    for (let f = 0; f < t.length; f += 3) {
      const y = [0, 1, 2].map((k) => p[t[f + k] * 3 + 1]);
      if (Math.max(...y) < neck.y - 0.06 * heightM || (id === 'body.skin' && Math.max(...y) > chin)) continue;
      for (let k = 0; k < 3; k++) for (let d = 0; d < 3; d++) inner.push(p[t[f + k] * 3 + d]);
    }
  }

  const flat = { positions: geo.attributes.position.array, uv: geo.attributes.uv.array, index: geo.index.array };
  const body = {
    heightM, inner, neck: [0, neck.y, neck.z] as [number, number, number], waistY: pelvis.y + 0.1 * heightM, hipY: pelvis.y - 0.02 * heightM,
    buttonSide: params['body.gender'] > 0.5 ? -1 as const : 1 as const, ...(over.length ? { over: mergeSurfaces(over) } : {}), ...(laid.length ? { laid: laid[0] } : {}),
  };
  const { pieces, cloth } = top && isCutCollar(neckline) ? cutCollar(flat, neckline, style.buttons !== 'none', body) : cutPieces(flat, style, body, name === 'garment.coat');
  if (!pieces.length) return out;
  geo.attributes.position.array.set(cloth);
  geo.attributes.position.needsUpdate = true;
  geo.computeVertexNormals();
  for (const p of pieces) out.set(`${name}.${p.part}`, pieceGeometry(p, geo));
  return out;
}

/** The shoes made on a last, by the geometry of their leather. */
export const shoes = new WeakMap<BufferGeometry, ShoeOnFoot>();
/** The shoes a figure wears, and what trousers do at their tops. */
const shod = new WeakMap<Mesh, { legs: 'over' | 'tucked'; worn: { form: ShoeOnFoot['forms'][number]; outside: SurfaceGrid; bones: number[] }[] }>();

/** Leave out skin that no one can see. A shoe has a shape of its own, which the foot would come through, and between
 * the legs, where the thighs all but touch, there is no room for cloth to pass. */
function hideSkin(skin: BufferGeometry, hides: ((x: number, y: number, z: number) => boolean)[]): void {
  if (!hides.length) return;
  const p = skin.attributes.position.array, t = skin.index!.array, hidden = Uint8Array.from({ length: p.length / 3 }, (_, v) => Number(hides.some((h) => h(p[v * 3], p[v * 3 + 1], p[v * 3 + 2])))), keep: number[] = [];
  for (let i = 0; i < t.length; i += 3) if (!(hidden[t[i]] && hidden[t[i + 1]] && hidden[t[i + 2]])) keep.push(t[i], t[i + 1], t[i + 2]);
  whole.set(skin, Uint32Array.from(t));
  skin.setIndex(new BufferAttribute(Uint32Array.from(keep), 1));
}

/** The skin between the legs. It follows from the body alone, so another cut or finer cloth leaves the skin as it is. */
function betweenLegs({ skeleton }: SkinnedMesh, height: number): (x: number, y: number) => boolean {
  const i = skeleton.bones.findIndex((b) => b.name === 'thigh_l');
  if (i < 0) return () => false;
  const hip = new Vector3().setFromMatrixPosition(new Matrix4().copy(skeleton.boneInverses[i]).invert()).y;
  return (x, y) => Math.abs(x) < 0.03 * height && y > hip - 0.13 * height && y < hip + 0.01 * height;
}

/** Hang trousers over the shoes or tuck them in, and let them move with the shoes there. */
function fitToShoes(geo: BufferGeometry, skin: Mesh, thick = 0): void {
  const feet = shod.get(skin), cloth = geo.attributes.position.array as Float32Array;
  if (!feet) return;
  const tris = Uint32Array.from(geo.index!.array);
  for (const { form, outside, bones } of feet.worn) {
    if (feet.legs === 'tucked') tuckIn(cloth, tris, outside, form, 0.0072 + thick);
    else clearGuard(cloth, tris, outside, 0.0062 + thick);
    for (let v = 0; v < cloth.length / 3; v++) {
      const y = cloth[v * 3 + 1];
      if (cloth[v * 3] > 0 !== form.side > 0 || y > form.top + 0.03) continue;
      const hit = outside.query(cloth[v * 3], y, cloth[v * 3 + 2]), share = hit ? ease(0.045, 0.012, Math.abs(hit.distance)) * ease(form.top + 0.03, form.top, y) : 0;
      if (!hit || share <= 0) continue;
      const sum = new Map<number, number>();
      for (const [ids, weights] of SKIN) if (geo.attributes[ids]) for (let j = 0; j < 4; j++) gain(sum, geo.attributes[ids].getComponent(v, j), geo.attributes[weights].getComponent(v, j) * (1 - share));
      hit.corners.forEach((corner, c) => bones.forEach((bone, b) => gain(sum, bone, form.shares[corner * bones.length + b] * hit.shares[c] * share)));
      setSkin(geo, v, sum);
    }
  }
  for (const name of SKIN.flat()) if (geo.attributes[name]) geo.attributes[name].needsUpdate = true;
}

/** Hang guards, collars, lapels, cuffs, flaps and buttons on a freshly built figure, and put its feet in their shoes. */
export function addTailoredPieces(meshes: Meshes, params: HumanParams, materials: HumanMaterials): void {
  addGuards(meshes, params, materials);
  const skin = meshes['body.skin'] as SkinnedMesh, shoe = meshes['garment.boots'] && shoes.get(meshes['garment.boots'].geometry), legs = trousersAtBoots(params);
  if (shoe && legs) {
    const names = skin.skeleton.bones.map((b) => b.name);
    shod.set(skin, { legs, worn: shoe.forms.map((form) => ({ form, outside: new SurfaceGrid(form.points, form.tris, 0.02, legs === 'tucked' ? 0.12 : 0.045), bones: form.names.map((n) => Math.max(0, names.indexOf(n))) })) });
  }
  const cut = carriers(meshes).map((name) => [name, meshes[name].geometry] as const);
  // A settle starts from the garments as they were cut.
  for (const [, geo] of cut) {
    const sheet = geo.clone(), sides = sleeves.get(geo);
    if (sides) sleeves.set(sheet, sides);
    loose.set(geo, sheet);
  }
  bindToSkin(cut, meshes['body.skin'] as SkinnedMesh, null);
  for (const name of carriers(meshes)) {
    const garment = meshes[name] as SkinnedMesh, own = name === 'garment.waistcoat' && wearsWaistcoat(params);
    const facing = params['outfit.facing'] === 'accent' ? materials.accent : materials.velvet, button = own ? materials.waistcoatButton : materials.button;
    for (const [id, geo] of finish(name, meshes, params, (m) => m.geometry)) {
      const part = id.split('.')[2];
      const mesh = new SkinnedMesh(geo, part === 'buttons' ? button : part === 'facing' ? facing : garment.material);
      mesh.name = id;
      mesh.userData.part = garment.userData.part;
      mesh.bind(garment.skeleton, garment.bindMatrix);
      mesh.frustumCulled = false;
      garment.parent?.add(mesh);
      meshes[id] = mesh;
    }
  }
  tuckLayers(meshes, (m) => m.geometry);
  const legwear = Object.keys(meshes).some((name) => LEGWEAR.test(name));
  hideSkin(skin.geometry, [...(shoe ? [shoe.hides] : []), ...(legwear ? [betweenLegs(skin, params['frame.height'])] : [])]);
}

/** Cut the pieces again after their garments took a new shape. Returns the geometry each piece now needs. */
export function recutPieces(meshes: Readonly<Meshes>, params: HumanParams): Map<Mesh, BufferGeometry> {
  const out = new Map<Mesh, BufferGeometry>();
  for (const name of carriers(meshes)) {
    if (!guarded.has(meshes['body.skin']) && !(LEGWEAR.test(name) && shod.has(meshes['body.skin'])) && !Object.keys(meshes).some((id) => isTailoredPiece(id) && id.startsWith(`${name}.`))) continue;
    for (const [id, geo] of finish(name, meshes, params, (m) => out.get(m) ?? m.geometry)) if (meshes[id]) out.set(meshes[id], geo);
  }
  tuckLayers(meshes, (m) => out.get(m) ?? m.geometry);
  return out;
}
